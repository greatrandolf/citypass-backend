/**
 * Verifier PIN sign-in: PIN rules (same as the app's `utils/pin.ts`), scrypt PIN hashes, the
 * device secret, and the lockout counter. The server never stores a raw PIN or device secret.
 */
import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { MAX_PIN_ATTEMPTS } from "./config.js";
import type { DeviceStatus } from "./types.js";

export const PIN_MESSAGES = {
  format: "Enter exactly 6 digits",
  repeated: "Don't use the same digit six times",
  sequence: "Don't use digits in a row like 123456 or 654321",
} as const;

const DIGITS = /^[0-9]{6}$/;

/** The rule a PIN breaks, or null when it is acceptable. Pure. */
export function validatePin(pin: unknown): string | null {
  if (typeof pin !== "string" || !DIGITS.test(pin)) return PIN_MESSAGES.format;
  if (/^(\d)\1{5}$/.test(pin)) return PIN_MESSAGES.repeated;
  const d = [...pin].map(Number);
  const steps = d.slice(1).map((v, i) => v - d[i]);
  if (steps.every((s) => s === 1) || steps.every((s) => s === -1)) return PIN_MESSAGES.sequence;
  return null;
}

/** scrypt cost: N = 2^14, r = 8, p = 1 (≈16 MB), 32-byte key, 16-byte random salt. */
export const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keyLength: 32, saltBytes: 16 } as const;

function scryptAsync(secret: string, salt: Buffer, keyLength: number, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(secret, salt, keyLength, options, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

/** `scrypt$N$r$p$<saltB64>$<hashB64>`. */
export async function hashPin(pin: string): Promise<string> {
  const { N, r, p, keyLength, saltBytes } = SCRYPT_PARAMS;
  const salt = randomBytes(saltBytes);
  const key = await scryptAsync(pin, salt, keyLength, { N, r, p, maxmem: 64 * 1024 * 1024 });
  return ["scrypt", N, r, p, salt.toString("base64"), key.toString("base64")].join("$");
}

/** Constant-time check of `pin` against a `hashPin` string. False for malformed hashes. */
export async function verifyPin(pin: string, encoded: string): Promise<boolean> {
  const parts = encoded.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  if (![N, r, p].every((n) => Number.isInteger(n) && n > 0)) return false;
  const salt = Buffer.from(parts[4], "base64");
  const expected = Buffer.from(parts[5], "base64");
  if (salt.length === 0 || expected.length === 0) return false;
  const key = await scryptAsync(pin, salt, expected.length, { N, r, p, maxmem: 64 * 1024 * 1024 });
  return timingSafeEqual(key, expected);
}

/** 256-bit device secret, base64url (43 chars). Returned to the phone once. */
export function newDeviceSecret(): string {
  return randomBytes(32).toString("base64url");
}

/** 128-bit random device ID, hex (32 chars). */
export function newDeviceId(): string {
  return randomBytes(16).toString("hex");
}

export const DEVICE_ID_FORMAT = /^[0-9a-f]{32}$/;
export const DEVICE_SECRET_FORMAT = /^[A-Za-z0-9_-]{43}$/;

export function hashDeviceSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

/** Compares sha256(secret) with the stored hex hash in constant time. */
export function secretMatches(secret: string, storedHash: string): boolean {
  const actual = Buffer.from(hashDeviceSecret(secret), "hex");
  const expected = Buffer.from(storedHash, "hex");
  return expected.length === actual.length && timingSafeEqual(actual, expected);
}

/** Counter and status after one more wrong PIN: the MAX_PIN_ATTEMPTS-th consecutive failure locks. Pure. */
export function afterFailedAttempt(device: { failedAttempts?: number }): { failedAttempts: number; status: DeviceStatus } {
  const failedAttempts = (device.failedAttempts ?? 0) + 1;
  return { failedAttempts, status: failedAttempts >= MAX_PIN_ATTEMPTS ? "locked" : "active" };
}

export function attemptsLeft(failedAttempts: number): number {
  return Math.max(0, MAX_PIN_ATTEMPTS - failedAttempts);
}
