import { Timestamp } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import {
  accountStatus,
  activationState,
  hashToken,
  isTokenFormat,
  maskEmail,
  newActivationToken,
  TOKEN_FORMAT,
} from "../../src/lib/activation.js";
import { ACTIVATION_TTL_MS } from "../../src/lib/config.js";

const NOW = new Date("2026-11-30T02:00:00Z");
const at = (ms: number) => Timestamp.fromMillis(NOW.getTime() + ms);

describe("activation tokens", () => {
  it("are 43-char base64url, random, and hashed to stable sha256 hex", () => {
    const a = newActivationToken();
    const b = newActivationToken();
    expect(a).toMatch(TOKEN_FORMAT);
    expect(a).toHaveLength(43);
    expect(a).not.toBe(b);
    expect(hashToken(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken(a)).toBe(hashToken(a));
    expect(hashToken(a)).not.toBe(hashToken(b));
    expect(hashToken("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("isTokenFormat accepts only 43 base64url characters", () => {
    expect(isTokenFormat("A".repeat(43))).toBe(true);
    expect(isTokenFormat("A".repeat(42))).toBe(false);
    expect(isTokenFormat("A".repeat(44))).toBe(false);
    expect(isTokenFormat(`${"A".repeat(42)}=`)).toBe(false);
    expect(isTokenFormat(`${"A".repeat(42)}+`)).toBe(false);
    expect(isTokenFormat(43)).toBe(false);
  });

  it("the TTL is exactly 24 hours", () => {
    expect(ACTIVATION_TTL_MS).toBe(86_400_000);
  });
});

describe("activationState", () => {
  const hash = "h1";
  const token = { uid: "u1", usedAt: null, revokedAt: null, expiresAt: at(ACTIVATION_TTL_MS) };
  const account = { active: true, activation: { tokenHash: hash, expiresAt: at(ACTIVATION_TTL_MS) } };

  it("accepts a live, unused, matching token on an active account", () => {
    expect(activationState(token, account, hash, NOW)).toBe("ok");
  });

  it("expires at exactly createdAt + 24 h (the boundary is invalid)", () => {
    const created = new Date(NOW.getTime() - ACTIVATION_TTL_MS);
    const exp = Timestamp.fromMillis(created.getTime() + ACTIVATION_TTL_MS);
    const t = { ...token, expiresAt: exp };
    expect(activationState(t, account, hash, new Date(exp.toMillis() - 1))).toBe("ok");
    expect(activationState(t, account, hash, new Date(exp.toMillis()))).toBe("invalid");
    expect(activationState(t, account, hash, new Date(exp.toMillis() + 1))).toBe("invalid");
  });

  it("rejects used, revoked, missing, mismatched or inactive", () => {
    expect(activationState({ ...token, usedAt: Timestamp.fromDate(NOW) }, account, hash, NOW)).toBe("invalid");
    expect(activationState({ ...token, revokedAt: Timestamp.fromDate(NOW) }, account, hash, NOW)).toBe("invalid");
    expect(activationState(null, account, hash, NOW)).toBe("invalid");
    expect(activationState(token, null, hash, NOW)).toBe("invalid");
    expect(activationState(token, account, "other", NOW)).toBe("invalid");
    expect(activationState(token, { ...account, activation: null }, hash, NOW)).toBe("invalid");
    expect(activationState(token, { ...account, active: false }, hash, NOW)).toBe("invalid");
  });
});

describe("accountStatus", () => {
  const live = { tokenHash: "h", expiresAt: at(1000) };
  const expired = { tokenHash: "h", expiresAt: at(-1) };

  it("legacy CLI accounts (no createdVia) are active", () => {
    expect(accountStatus({ active: true }, NOW)).toBe("active");
    expect(accountStatus({ active: true, createdVia: "cli" }, NOW)).toBe("active");
  });

  it("admin-created accounts are pending until activated, then active", () => {
    expect(accountStatus({ active: true, createdVia: "admin", activatedAt: null, activation: live }, NOW)).toBe("pending");
    expect(accountStatus({ active: true, createdVia: "admin", activatedAt: null, activation: expired }, NOW)).toBe(
      "activation-expired",
    );
    expect(accountStatus({ active: true, createdVia: "admin", activatedAt: null, activation: null }, NOW)).toBe(
      "activation-expired",
    );
    expect(
      accountStatus({ active: true, createdVia: "admin", activatedAt: Timestamp.fromDate(NOW), activation: live }, NOW),
    ).toBe("active");
  });

  it("deactivated wins", () => {
    expect(accountStatus({ active: false, createdVia: "admin", activatedAt: null, activation: live }, NOW)).toBe("deactivated");
    expect(accountStatus({ active: false }, NOW)).toBe("deactivated");
  });
});

describe("maskEmail", () => {
  it("keeps the first character and the domain", () => {
    expect(maskEmail("jane.cruz@example.test")).toBe("j***@example.test");
    expect(maskEmail("bad")).toBe("***");
  });
});
