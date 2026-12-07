import { describe, expect, it } from "vitest";
import { MAX_PIN_ATTEMPTS } from "../../src/lib/config.js";
import {
  afterFailedAttempt,
  attemptsLeft,
  DEVICE_ID_FORMAT,
  DEVICE_SECRET_FORMAT,
  hashDeviceSecret,
  hashPin,
  newDeviceId,
  newDeviceSecret,
  PIN_MESSAGES,
  secretMatches,
  validatePin,
  verifyPin,
} from "../../src/lib/pin.js";

describe("validatePin", () => {
  it("accepts 6 non-trivial digits", () => {
    expect(validatePin("480215")).toBeNull();
    expect(validatePin("135790")).toBeNull();
  });

  it.each(["12345", "1234567", "12a456", "", " 48021", "４８０２１５"])("rejects %j (format)", (pin) => {
    expect(validatePin(pin)).toBe(PIN_MESSAGES.format);
  });

  it.each(["000000", "111111", "999999"])("rejects %s (repeated)", (pin) => {
    expect(validatePin(pin)).toBe(PIN_MESSAGES.repeated);
  });

  it.each(["123456", "654321", "012345", "456789", "987654", "543210"])("rejects %s (sequence)", (pin) => {
    expect(validatePin(pin)).toBe(PIN_MESSAGES.sequence);
  });

  it("rejects non-strings", () => {
    expect(validatePin(480215)).toBe(PIN_MESSAGES.format);
    expect(validatePin(null)).toBe(PIN_MESSAGES.format);
  });
});

describe("hashPin / verifyPin", () => {
  it("round-trips with scrypt and a random salt", async () => {
    const a = await hashPin("480215");
    const b = await hashPin("480215");
    expect(a).toMatch(/^scrypt\$16384\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
    expect(a).not.toBe(b);
    // 16-byte salt, 32-byte key.
    const [, , , , salt, key] = a.split("$");
    expect(Buffer.from(salt, "base64")).toHaveLength(16);
    expect(Buffer.from(key, "base64")).toHaveLength(32);
    expect(await verifyPin("480215", a)).toBe(true);
    expect(await verifyPin("480216", a)).toBe(false);
  });

  it("returns false for malformed hashes", async () => {
    expect(await verifyPin("480215", "bcrypt$x")).toBe(false);
    expect(await verifyPin("480215", "scrypt$0$8$1$AA==$AA==")).toBe(false);
    expect(await verifyPin("480215", "scrypt$16384$8$1$$")).toBe(false);
  });
});

describe("device secret", () => {
  it("is 256-bit base64url and compared by hash", () => {
    const secret = newDeviceSecret();
    expect(secret).toMatch(DEVICE_SECRET_FORMAT);
    expect(newDeviceId()).toMatch(DEVICE_ID_FORMAT);
    const stored = hashDeviceSecret(secret);
    expect(stored).not.toContain(secret);
    expect(secretMatches(secret, stored)).toBe(true);
    expect(secretMatches(newDeviceSecret(), stored)).toBe(false);
    expect(secretMatches(secret, "abcd")).toBe(false);
  });
});

describe("lockout", () => {
  it(`locks on the ${MAX_PIN_ATTEMPTS}th consecutive failure`, () => {
    let device = { failedAttempts: 0 };
    const left: number[] = [];
    for (let i = 1; i < MAX_PIN_ATTEMPTS; i++) {
      const next = afterFailedAttempt(device);
      expect(next.status).toBe("active");
      left.push(attemptsLeft(next.failedAttempts));
      device = next;
    }
    expect(left).toEqual([4, 3, 2, 1]);
    expect(afterFailedAttempt(device)).toEqual({ failedAttempts: 5, status: "locked" });
  });

  it("starts from 0 when the counter is missing", () => {
    expect(afterFailedAttempt({})).toEqual({ failedAttempts: 1, status: "active" });
  });
});
