/** printed-id-match: comparing the Vendor ID printed on the card with the scanned QR. Synthetic data only. */
import { generateKeyPairSync } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import { buildKeyRing, loadSigningKey, signQrToken } from "../../src/lib/qr-token.js";
import type { VendorDoc } from "../../src/lib/types.js";
import { assertCanRecord } from "../../src/scans/record-scan-action.js";
import {
  decidePass,
  normalizePrintedId,
  ownerStatusOf,
  parseVerifyPassRequest,
  PRINTED_ID_MESSAGE,
} from "../../src/vendors/verify-pass.js";

const now = new Date("2026-11-25T03:00:00Z");
const QR_ID = "CEB-VND-2026-0418";
const OTHER_ID = "CEB-VND-2026-0135";

const { privateKey } = generateKeyPairSync("ed25519");
const key = loadSigningKey(privateKey.export({ type: "pkcs8", format: "pem" }).toString());
const ring = buildKeyRing(key);

function vendor(patch: Partial<VendorDoc> = {}, exp = "2027-11-24"): VendorDoc {
  return {
    id: QR_ID,
    fullName: "VENDOR, TEST A",
    fullNameKey: "vendor, test a",
    associationCode: "TVA",
    associationName: "TEST VENDORS ASSOCIATION",
    businessType: "DRY GOODS",
    businessAddress: "TEST STREET",
    contactNumber: "09170000000",
    sex: "F",
    birthDate: "1980-01-31",
    civilStatus: "SINGLE",
    birthPlace: "TEST TOWN",
    residentialAddress: "TEST ROAD",
    registeredBarangay: "TEST BARANGAY",
    expiryDate: exp,
    photoPath: null,
    issuedAt: Timestamp.fromDate(now),
    issuedBy: "u1",
    source: "manual",
    status: "active",
    qrToken: signQrToken(key, { id: QR_ID, exp }, now),
    ...patch,
  };
}

const decide = (token: unknown, doc: VendorDoc | null, printedId?: string | null, at = now) =>
  decidePass(token, ring, async () => doc, at, printedId);

function codeAndMessage(fn: () => unknown): { code?: string; message?: string } {
  try {
    fn();
    return {};
  } catch (error) {
    return { code: (error as { code?: string }).code, message: (error as Error).message };
  }
}

describe("decidePass with a printed ID", () => {
  it("tampered wins even when a printed ID is given (bad signature, bad format)", async () => {
    const v = vendor();
    const flipped = v.qrToken!.slice(0, -2) + (v.qrToken!.endsWith("AA") ? "BB" : "AA");
    expect(await decide(flipped, v, OTHER_ID)).toEqual({ status: "tampered", tokenId: null, vendor: null });
    expect((await decide("NOT.A.CITYPASS", v, QR_ID)).status).toBe("tampered");
    expect((await decide("https://example.test/qr", v)).status).toBe("tampered");
  });

  it("id-mismatch for a registered QR owner, with the owner and ownerStatus valid", async () => {
    const v = vendor();
    expect(await decide(v.qrToken!, v, OTHER_ID)).toEqual({
      status: "id-mismatch",
      tokenId: QR_ID,
      vendor: v,
      ownerStatus: "valid",
    });
  });

  it("ownerStatus is expired or revoked by the same rules (revoked wins)", async () => {
    const expired = vendor({}, "2026-11-24");
    expect((await decide(expired.qrToken!, expired, OTHER_ID)).ownerStatus).toBe("expired");
    const revoked = vendor({ status: "revoked" }, "2020-01-01");
    expect((await decide(revoked.qrToken!, revoked, OTHER_ID)).ownerStatus).toBe("revoked");
  });

  it("id-mismatch even when the QR itself is stale (printed ID differs first)", async () => {
    const v = vendor();
    const older = signQrToken(key, { id: QR_ID, exp: "2027-11-24" }, new Date("2026-01-01T00:00:00Z"));
    expect((await decide(older, v, OTHER_ID)).status).toBe("id-mismatch");
  });

  it("not-registered when the printed ID differs and the QR's vendor has no doc", async () => {
    expect(await decide(vendor().qrToken!, null, OTHER_ID)).toEqual({
      status: "not-registered",
      tokenId: QR_ID,
      vendor: null,
    });
  });

  it("equal printed ID runs the existing chain: valid / expired / revoked / mismatch / not-registered", async () => {
    const v = vendor();
    expect((await decide(v.qrToken!, v, QR_ID)).status).toBe("valid");
    expect((await decide(v.qrToken!, v, QR_ID)).ownerStatus).toBeUndefined();
    const exp = vendor({}, "2026-11-24");
    expect((await decide(exp.qrToken!, exp, QR_ID)).status).toBe("expired");
    const rev = vendor({ status: "revoked" });
    expect((await decide(rev.qrToken!, rev, QR_ID)).status).toBe("revoked");
    const older = signQrToken(key, { id: QR_ID, exp: "2027-11-24" }, new Date("2026-01-01T00:00:00Z"));
    expect((await decide(older, v, QR_ID)).status).toBe("mismatch");
    expect((await decide(v.qrToken!, null, QR_ID)).status).toBe("not-registered");
  });

  it("absent printed ID gives exactly the same decision as before", async () => {
    const v = vendor();
    for (const doc of [v, null, vendor({ status: "revoked" }), vendor({ expiryDate: "2028-01-01" })]) {
      expect(await decide(v.qrToken!, doc, undefined)).toEqual(await decide(v.qrToken!, doc, null));
      expect((await decide(v.qrToken!, doc)).ownerStatus).toBeUndefined();
    }
    expect((await decide(v.qrToken!, v)).status).toBe("valid");
  });
});

describe("parseVerifyPassRequest", () => {
  it("normalizes the printed ID (trim + upper-case) so any letter case matches", async () => {
    const parsed = parseVerifyPassRequest({ token: "t", printedId: "  ceb-vnd-2026-0418 " });
    expect(parsed).toEqual({ token: "t", printedId: QR_ID, printed: null, scanLocation: null });
    const v = vendor();
    expect((await decide(v.qrToken!, v, parsed.printedId)).status).toBe("valid");
    expect(normalizePrintedId("ceb-Vnd-2026-0135")).toBe(OTHER_ID);
  });

  it("absent or null printedId is null (backward compatible)", () => {
    expect(parseVerifyPassRequest({ token: "t" })).toEqual({ token: "t", printedId: null, printed: null, scanLocation: null });
    expect(parseVerifyPassRequest({ token: "t", printedId: null })).toEqual({ token: "t", printedId: null, printed: null, scanLocation: null });
    expect(parseVerifyPassRequest("garbage")).toEqual({ token: undefined, printedId: null, printed: null, scanLocation: null });
  });

  it.each(["", "   ", "x", "CEB-VND-2026-0000", "CEB-VND-26-0418", "CEB-VND-2026-418", 42, {}, true])(
    "rejects printedId %j with invalid-argument",
    (printedId) => {
      expect(codeAndMessage(() => parseVerifyPassRequest({ token: "t", printedId }))).toEqual({
        code: "invalid-argument",
        message: PRINTED_ID_MESSAGE,
      });
    },
  );
});

describe("ownerStatusOf", () => {
  it("valid on the expiry day in Manila, expired the day after; revoked wins", () => {
    const v = vendor({}, "2026-11-25");
    expect(ownerStatusOf(v, now)).toBe("valid");
    expect(ownerStatusOf(v, new Date("2026-11-25T16:00:00Z"))).toBe("expired");
    expect(ownerStatusOf({ ...v, status: "revoked" }, now)).toBe("revoked");
    expect(ownerStatusOf({ ...v, expiryDate: "" }, now)).toBe("expired");
  });
});

describe("recordScanAction on id-mismatch", () => {
  const scan = { status: "id-mismatch" as const, scannedBy: "u1" };
  it("allows reported, rejects inspected and renewal-flagged", () => {
    expect(codeAndMessage(() => assertCanRecord(scan, "u1", "reported")).code).toBeUndefined();
    expect(codeAndMessage(() => assertCanRecord(scan, "u1", "inspected")).code).toBe("failed-precondition");
    expect(codeAndMessage(() => assertCanRecord(scan, "u1", "renewal-flagged")).code).toBe("failed-precondition");
  });
});
