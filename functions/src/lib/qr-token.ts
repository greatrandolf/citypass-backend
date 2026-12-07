/**
 * Signed vendor QR tokens (format `CP1.<payload>.<signature>`).
 *
 *   payload   = base64url(JSON {v:1, kid, t:'vendor', id, exp:'YYYY-MM-DD', iat:<unix seconds>})
 *   signature = base64url(Ed25519 signature over the ASCII bytes of "CP1.<payload>")
 *
 * `kid` identifies the signing key: the first 16 base64url chars of SHA-256 over the public key's
 * SPKI DER. Verifiers (the server and the offline scanner) pick the public key by `kid`.
 */
import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { parseIsoDate } from "./dates.js";
import { isVendorId } from "./vendor-id.js";

export const QR_TOKEN_PREFIX = "CP1";
/** Longest token accepted by the verifier; real tokens are ~250 chars. */
export const MAX_TOKEN_LENGTH = 1024;

export type QrPayload = {
  v: 1;
  kid: string;
  t: "vendor";
  id: string;
  exp: string;
  iat: number;
};

export type QrSigningKey = { kid: string; privateKey: KeyObject };
/** Trusted public keys by `kid`. */
export type QrKeyRing = ReadonlyMap<string, KeyObject>;

export type QrVerifyResult = { ok: true; payload: QrPayload } | { ok: false; reason: string };

/**
 * Secrets in `.secret.local` / Secret Manager may hold the PEM with literal `\n` escapes, or be
 * base64-encoded PEM. Normalizes both to a real PEM string.
 */
export function normalizePem(raw: string): string {
  const trimmed = raw.trim().replace(/^"|"$/g, "");
  if (trimmed.includes("-----BEGIN")) return trimmed.replace(/\\n/g, "\n");
  return Buffer.from(trimmed, "base64").toString("utf8").trim();
}

export function keyIdFor(publicKey: KeyObject): string {
  const der = publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("base64url").slice(0, 16);
}

export function loadSigningKey(privatePem: string): QrSigningKey {
  const privateKey = createPrivateKey(normalizePem(privatePem));
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error("QR_SIGNING_PRIVATE_KEY must be an Ed25519 private key (PKCS8 PEM)");
  }
  return { kid: keyIdFor(createPublicKey(privateKey)), privateKey };
}

/** Builds the verifier key ring from the current private key plus optional retired public keys (PEM). */
export function buildKeyRing(current: QrSigningKey | null, retiredPublicPems: readonly string[] = []): QrKeyRing {
  const ring = new Map<string, KeyObject>();
  if (current) ring.set(current.kid, createPublicKey(current.privateKey));
  for (const pem of retiredPublicPems) {
    const key = createPublicKey(normalizePem(pem));
    if (key.asymmetricKeyType !== "ed25519") throw new Error("Retired QR public keys must be Ed25519");
    ring.set(keyIdFor(key), key);
  }
  return ring;
}

/** Splits a concatenation of PEM blocks (e.g. the `QR_RETIRED_PUBLIC_KEYS` env var) into blocks. */
export function splitPemBlocks(raw: string | undefined): string[] {
  if (!raw) return [];
  const text = raw.replace(/\\n/g, "\n");
  return text.match(/-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/g) ?? [];
}

export function signQrToken(
  key: QrSigningKey,
  claims: { id: string; exp: string },
  now: Date = new Date(),
  /** Lowest allowed `iat`; used on regeneration so a new token never equals the one it supersedes. */
  minIat = 0,
): string {
  const payload: QrPayload = {
    v: 1,
    kid: key.kid,
    t: "vendor",
    id: claims.id,
    exp: claims.exp,
    iat: Math.max(Math.floor(now.getTime() / 1000), minIat),
  };
  const signingInput = `${QR_TOKEN_PREFIX}.${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
  const signature = sign(null, Buffer.from(signingInput, "ascii"), key.privateKey).toString("base64url");
  return `${signingInput}.${signature}`;
}

const B64URL = /^[A-Za-z0-9_-]+$/;

function isQrPayload(value: unknown): value is QrPayload {
  if (typeof value !== "object" || value === null) return false;
  const p = value as Record<string, unknown>;
  return (
    p.v === 1 &&
    typeof p.kid === "string" &&
    p.t === "vendor" &&
    isVendorId(p.id) &&
    typeof p.exp === "string" &&
    parseIsoDate(p.exp) !== null &&
    typeof p.iat === "number" &&
    Number.isInteger(p.iat)
  );
}

/** Reads `iat` from a token WITHOUT verifying it (only for choosing the next `iat`). */
export function unverifiedIat(token: string | null | undefined): number | null {
  const part = token?.split(".")[1];
  if (!part) return null;
  try {
    const iat = (JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { iat?: unknown }).iat;
    return typeof iat === "number" && Number.isInteger(iat) ? iat : null;
  } catch {
    return null;
  }
}

/** Checks format and signature only (no Firestore, no expiry). Never throws. */
export function verifyQrToken(token: unknown, ring: QrKeyRing): QrVerifyResult {
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    return { ok: false, reason: "bad-format" };
  }
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== QR_TOKEN_PREFIX || !B64URL.test(parts[1]) || !B64URL.test(parts[2])) {
    return { ok: false, reason: "bad-format" };
  }
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "bad-payload" };
  }
  if (!isQrPayload(payload)) return { ok: false, reason: "bad-payload" };
  const key = ring.get(payload.kid);
  if (!key) return { ok: false, reason: "unknown-key" };
  const signature = Buffer.from(parts[2], "base64url");
  let valid = false;
  try {
    valid = verify(null, Buffer.from(`${parts[0]}.${parts[1]}`, "ascii"), key, signature);
  } catch {
    valid = false;
  }
  return valid ? { ok: true, payload } : { ok: false, reason: "bad-signature" };
}
