import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildKeyRing,
  loadSigningKey,
  normalizePem,
  signQrToken,
  splitPemBlocks,
  verifyQrToken,
  type QrSigningKey,
} from "../../src/lib/qr-token.js";

function newKey(): { key: QrSigningKey; pem: string; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return { key: loadSigningKey(pem), pem, publicPem: publicKey.export({ type: "spki", format: "pem" }).toString() };
}

const a = newKey();
const b = newKey();
const ringA = buildKeyRing(a.key);
const now = new Date("2026-11-25T03:00:00Z");

function decodePayload(token: string): unknown {
  return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
}

describe("QR tokens", () => {
  it("signs CP1.<payload>.<sig> with {v,kid,t,id,exp,iat}", () => {
    const token = signQrToken(a.key, { id: "CEB-VND-2026-0418", exp: "2027-11-24" }, now);
    expect(token).toMatch(/^CP1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(decodePayload(token)).toEqual({
      v: 1,
      kid: a.key.kid,
      t: "vendor",
      id: "CEB-VND-2026-0418",
      exp: "2027-11-24",
      iat: Math.floor(now.getTime() / 1000),
    });
    const result = verifyQrToken(token, ringA);
    expect(result.ok).toBe(true);
    expect(a.key.kid).toHaveLength(16);
  });

  it("rejects a flipped signature byte as tampered", () => {
    const token = signQrToken(a.key, { id: "CEB-VND-2026-0418", exp: "2027-11-24" }, now);
    const [p, pl, sig] = token.split(".");
    const bytes = Buffer.from(sig, "base64url");
    bytes[0] ^= 0x01;
    expect(verifyQrToken(`${p}.${pl}.${bytes.toString("base64url")}`, ringA)).toEqual({
      ok: false,
      reason: "bad-signature",
    });
  });

  it("rejects an edited payload (e.g. extended expiry)", () => {
    const token = signQrToken(a.key, { id: "CEB-VND-2026-0418", exp: "2027-11-24" }, now);
    const [p, pl, sig] = token.split(".");
    const payload = JSON.parse(Buffer.from(pl, "base64url").toString("utf8"));
    payload.exp = "2099-12-31";
    const forged = `${p}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${sig}`;
    expect(verifyQrToken(forged, ringA).ok).toBe(false);
  });

  it("rejects a token signed by a different key", () => {
    const token = signQrToken(b.key, { id: "CEB-VND-2026-0418", exp: "2027-11-24" }, now);
    expect(verifyQrToken(token, ringA)).toEqual({ ok: false, reason: "unknown-key" });
    // Same kid claimed but signed by another key: signature check fails.
    const [p, pl] = token.split(".");
    const payload = JSON.parse(Buffer.from(pl, "base64url").toString("utf8"));
    payload.kid = a.key.kid;
    const input = `${p}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
    const resigned = signQrToken(b.key, { id: "CEB-VND-2026-0418", exp: "2027-11-24" }, now).split(".")[2];
    expect(verifyQrToken(`${input}.${resigned}`, ringA)).toEqual({ ok: false, reason: "bad-signature" });
  });

  it.each([
    [undefined],
    [""],
    ["CP1.abc"],
    ["CP2.abc.def"],
    ["CP1.a+b.def"],
    ["CITYPASS|v1|VENDOR|CEB-VND-2026-0418|2027-11-24"],
    ["x".repeat(2000)],
  ])("rejects malformed token %#", (token) => {
    expect(verifyQrToken(token, ringA).ok).toBe(false);
  });

  it("rejects payloads with bad fields even when signed", () => {
    const token = signQrToken(a.key, { id: "not-an-id", exp: "2027-11-24" }, now);
    expect(verifyQrToken(token, ringA)).toEqual({ ok: false, reason: "bad-payload" });
  });

  it("verifies tokens from retired keys kept in the key ring (rotation)", () => {
    const old = signQrToken(b.key, { id: "CEB-VND-2026-0418", exp: "2027-11-24" }, now);
    const ring = buildKeyRing(a.key, splitPemBlocks(b.publicPem + a.publicPem));
    expect(ring.size).toBe(2);
    expect(verifyQrToken(old, ring).ok).toBe(true);
  });

  it("accepts PEMs with literal \\n escapes or base64-wrapped", () => {
    const escaped = a.pem.replace(/\n/g, "\\n");
    expect(loadSigningKey(escaped).kid).toBe(a.key.kid);
    expect(normalizePem(Buffer.from(a.pem).toString("base64"))).toBe(a.pem.trim());
  });

  it("refuses non-Ed25519 keys", () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    expect(() => loadSigningKey(privateKey.export({ type: "pkcs8", format: "pem" }).toString())).toThrow(/Ed25519/);
  });
});

describe("regeneration iat", () => {
  it("minIat makes a same-second re-sign produce a different token", async () => {
    const { unverifiedIat } = await import("../../src/lib/qr-token.js");
    const first = signQrToken(a.key, { id: "CEB-VND-2026-0418", exp: "2027-11-24" }, now);
    expect(signQrToken(a.key, { id: "CEB-VND-2026-0418", exp: "2027-11-24" }, now)).toBe(first);
    const iat = unverifiedIat(first)!;
    const second = signQrToken(a.key, { id: "CEB-VND-2026-0418", exp: "2027-11-24" }, now, iat + 1);
    expect(second).not.toBe(first);
    expect(unverifiedIat(second)).toBe(iat + 1);
    expect(verifyQrToken(second, ringA).ok).toBe(true);
    expect(unverifiedIat("garbage")).toBeNull();
  });
});
