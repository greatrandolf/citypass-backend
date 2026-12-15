import { generateKeyPairSync } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import { buildKeyRing, loadSigningKey, signQrToken } from "../../src/lib/qr-token.js";
import { toPassVendorSummary, type VendorDoc } from "../../src/lib/types.js";
import { DUPLICATE_REASON, IMPORT_WARNINGS as W, VENDOR_FORM_MESSAGES as M } from "../../src/lib/validation.js";
import { parseImportRequest, sortRefs, UNKNOWN_ASSOCIATION_REASON } from "../../src/vendors/import-vendors.js";
import { isPhotoPathFor } from "../../src/vendors/set-vendor-photo.js";
import { decidePass } from "../../src/vendors/verify-pass.js";

const now = new Date("2026-11-25T03:00:00Z");
// Synthetic test data only.
const associations = [
  { code: "TVA", name: "TEST VENDORS ASSOCIATION" },
  { code: "SVA", name: "SAMPLE VENDORS ASSOCIATION" },
];
const row = (n: number, patch: Record<string, unknown> = {}) => ({
  sheet: "Sheet1",
  row: n,
  associationCode: "TVA",
  fullName: `VENDOR, TEST ${String.fromCharCode(64 + (n % 26) + 1)}`,
  businessType: "DRY GOODS",
  businessAddress: "TEST STREET",
  contactNumber: "0917-000-5001",
  sex: "F",
  birthDate: "1980-01-31",
  civilStatus: "SINGLE",
  birthPlace: "TEST TOWN",
  residentialAddress: "TEST ROAD",
  registeredBarangay: "TEST BARANGAY",
  ...patch,
});

async function codeOf(fn: () => unknown): Promise<string | undefined> {
  try {
    await fn();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe("parseImportRequest", () => {
  it("normalizes rows, sets expiry = import date + 1 year, and reports warnings with sheet + row", () => {
    const parsed = parseImportRequest(
      {
        sourceName: " list.xlsx ",
        associations: [{ code: "tva", name: "  TEST   VENDORS ASSOCIATION " }, associations[1]],
        rows: [
          row(4),
          row(5, { fullName: "" }),
          row(6, { contactNumber: "0917 - 000 - 0000", birthDate: null, sex: null }),
          row(7, { contactNumber: "12345" }),
          { ...row(4), sheet: "Sheet2", associationCode: "SVA", contactNumber: "N/A" },
          row(8, { associationCode: "NOPE" }),
        ],
      },
      now,
    );
    expect(parsed.sourceName).toBe("list.xlsx");
    expect(parsed.expiryDate).toBe("2027-11-25");
    expect(parsed.associations).toEqual(associations);
    expect(parsed.sheets).toEqual(["Sheet1", "Sheet2"]);
    expect(parsed.valid.map((v) => `${v.ref.sheet}:${v.ref.row}`)).toEqual(["Sheet1:4", "Sheet1:6", "Sheet1:7", "Sheet2:4"]);
    expect(parsed.valid.every((v) => v.vendor.expiryDate === "2027-11-25")).toBe(true);
    expect(parsed.valid[1].vendor).toMatchObject({ contactNumber: "09170000000", birthDate: null, sex: null });
    expect(parsed.valid[2].vendor.contactNumber).toBeNull();
    expect(parsed.valid[3]).toMatchObject({ associationName: "SAMPLE VENDORS ASSOCIATION", vendor: { contactNumber: null } });
    expect(parsed.skipped).toEqual([
      { sheet: "Sheet1", row: 5, reason: M.nameRequired },
      { sheet: "Sheet1", row: 8, reason: UNKNOWN_ASSOCIATION_REASON },
    ]);
    expect(parsed.warnings).toEqual([{ sheet: "Sheet1", row: 7, message: W.contact }]);
    expect(DUPLICATE_REASON).toBe("A vendor with the same details is already registered in this association");
  });

  it("reads the optional emergency contact columns; rows without them still import", () => {
    const parsed = parseImportRequest(
      {
        sourceName: "a.xlsx",
        associations,
        rows: [
          row(4, { emergencyContactName: " CONTACTA,  TESTO ", emergencyContactAddress: "TEST LANE", emergencyContactNumber: "0918-000-1111" }),
          row(5),
          row(6, { emergencyContactNumber: "999" }),
        ],
      },
      now,
    );
    expect(parsed.valid.map((v) => v.vendor.emergencyContactName)).toEqual(["CONTACTA, TESTO", null, null]);
    expect(parsed.valid[0].vendor).toMatchObject({ emergencyContactAddress: "TEST LANE", emergencyContactNumber: "09180001111" });
    expect(parsed.valid[2].vendor.emergencyContactNumber).toBeNull();
    expect(parsed.warnings).toEqual([{ sheet: "Sheet1", row: 6, message: W.emergencyContactNumber }]);
  });

  it("prefers a real association name over a code-only one for a repeated code", () => {
    const parsed = parseImportRequest(
      {
        sourceName: "a.xlsx",
        associations: [{ code: "TVA", name: "TVA" }, associations[0], { code: "TVA", name: "OTHER NAME" }],
        rows: [row(4)],
      },
      now,
    );
    expect(parsed.associations).toEqual([associations[0]]);
    expect(parsed.valid[0].associationName).toBe("TEST VENDORS ASSOCIATION");
    const codeOnly = parseImportRequest(
      { sourceName: "a.xlsx", associations: [{ code: "TVA", name: "TVA" }, { code: "tva", name: "TVA" }], rows: [row(4)] },
      now,
    );
    expect(codeOnly.associations).toEqual([{ code: "TVA", name: "TVA" }]);
  });

  it("ignores any client-sent expiry", () => {
    const parsed = parseImportRequest({ sourceName: "a.xlsx", associations, rows: [row(4, { expiryDate: "2099-01-01" })] }, now);
    expect(parsed.valid[0].vendor.expiryDate).toBe("2027-11-25");
  });

  it("rejects more than 500 rows and malformed requests", async () => {
    const rows = Array.from({ length: 501 }, (_, i) => row(i + 4));
    const req = (patch: Record<string, unknown>) => ({ sourceName: "big.xlsx", associations, rows: [], ...patch });
    expect(await codeOf(() => parseImportRequest(req({ rows }), now))).toBe("invalid-argument");
    expect(parseImportRequest(req({ rows: rows.slice(0, 500) }), now).valid).toHaveLength(500);
    expect(await codeOf(() => parseImportRequest({ rows: [] }, now))).toBe("invalid-argument");
    expect(await codeOf(() => parseImportRequest(req({ rows: "x" }), now))).toBe("invalid-argument");
    expect(await codeOf(() => parseImportRequest(req({ rows: [{ row: 0, sheet: "S" }] }), now))).toBe("invalid-argument");
    expect(await codeOf(() => parseImportRequest(req({ rows: [{ row: 4 }] }), now))).toBe("invalid-argument");
    expect(await codeOf(() => parseImportRequest(req({ associations: undefined }), now))).toBe("invalid-argument");
    expect(await codeOf(() => parseImportRequest(req({ associations: [{ code: "bad code", name: "X" }] }), now))).toBe(
      "invalid-argument",
    );
    expect(await codeOf(() => parseImportRequest(null, now))).toBe("invalid-argument");
  });
});

describe("sortRefs", () => {
  it("orders by sheet (file order) then row", () => {
    const items = [
      { sheet: "B", row: 2 },
      { sheet: "A", row: 9 },
      { sheet: "B", row: 1 },
      { sheet: "A", row: 3 },
    ];
    expect(sortRefs(items, ["A", "B"])).toEqual([
      { sheet: "A", row: 3 },
      { sheet: "A", row: 9 },
      { sheet: "B", row: 1 },
      { sheet: "B", row: 2 },
    ]);
  });
});

describe("isPhotoPathFor", () => {
  const id = "CEB-VND-2026-0418";
  it("accepts a single file under the vendor folder only", () => {
    expect(isPhotoPathFor(id, `vendor-photos/${id}/photo.jpg`)).toBe(true);
    expect(isPhotoPathFor(id, `vendor-photos/${id}/`)).toBe(false);
    expect(isPhotoPathFor(id, `vendor-photos/${id}/a/b.jpg`)).toBe(false);
    expect(isPhotoPathFor(id, `vendor-photos/${id}/..`)).toBe(false);
    expect(isPhotoPathFor(id, "vendor-photos/CEB-VND-2026-0419/photo.jpg")).toBe(false);
  });
});

describe("decidePass", () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = loadSigningKey(privateKey.export({ type: "pkcs8", format: "pem" }).toString());
  const ring = buildKeyRing(key);
  const id = "CEB-VND-2026-0418";

  function vendor(patch: Partial<VendorDoc> = {}, exp = "2027-11-24"): VendorDoc {
    return {
      id,
      fullName: "VENDOR, TEST A",
      fullNameKey: "vendor, test a",
      associationCode: "TVA",
      associationName: "TEST VENDORS ASSOCIATION",
      businessType: "DRY GOODS",
      businessAddress: "TEST STREET",
      contactNumber: "09170005001",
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
      qrToken: signQrToken(key, { id, exp }, now),
      ...patch,
    };
  }

  const decide = (token: string, doc: VendorDoc | null, at = now) => decidePass(token, ring, async () => doc, at);

  it("valid", async () => {
    const v = vendor();
    expect((await decide(v.qrToken!, v)).status).toBe("valid");
  });

  it("valid on the expiry day itself in Manila, expired the day after", async () => {
    const v = vendor({}, "2026-11-25");
    expect((await decide(v.qrToken!, v)).status).toBe("valid");
    expect((await decide(v.qrToken!, v, new Date("2026-11-25T16:00:00Z"))).status).toBe("expired");
  });

  it("tampered", async () => {
    const v = vendor();
    const flipped = v.qrToken!.slice(0, -2) + (v.qrToken!.endsWith("AA") ? "BB" : "AA");
    expect((await decide(flipped, v)).status).toBe("tampered");
  });

  it("not-registered", async () => {
    expect(await decide(vendor().qrToken!, null)).toEqual({ status: "not-registered", tokenId: id, vendor: null });
  });

  it("revoked wins over mismatch", async () => {
    const v = vendor({ status: "revoked" });
    expect((await decide(v.qrToken!, v)).status).toBe("revoked");
  });

  it("mismatch when superseded or expiry changed", async () => {
    const v = vendor();
    const older = signQrToken(key, { id, exp: "2027-11-24" }, new Date("2026-01-01T00:00:00Z"));
    expect((await decide(older, v)).status).toBe("mismatch");
    const renewed = vendor({ expiryDate: "2028-11-24" });
    expect((await decide(v.qrToken!, { ...renewed, qrToken: v.qrToken })).status).toBe("mismatch");
  });
});

describe("toPassVendorSummary (AI5)", () => {
  it("returns only the scanner-safe fields", () => {
    const doc = {
      id: "CEB-VND-2026-0001",
      fullName: "VENDOR, TEST A",
      fullNameKey: "vendor, test a",
      associationCode: "TVA",
      associationName: "TEST VENDORS ASSOCIATION",
      businessType: "DRY GOODS",
      businessAddress: "TEST STREET",
      contactNumber: "09170005001",
      sex: "F",
      birthDate: "1980-01-31",
      civilStatus: "SINGLE",
      birthPlace: "TEST TOWN",
      residentialAddress: "TEST ROAD",
      registeredBarangay: "TEST BARANGAY",
      emergencyContactName: "CONTACTA, TESTO",
      emergencyContactAddress: "TEST LANE",
      emergencyContactNumber: "09180001111",
      expiryDate: "2027-11-25",
      photoPath: null,
      issuedAt: Timestamp.fromDate(now),
      issuedBy: "u1",
      source: "import",
      status: "active",
      qrToken: null,
    } satisfies VendorDoc;
    expect(toPassVendorSummary(doc)).toEqual({
      id: "CEB-VND-2026-0001",
      fullName: "VENDOR, TEST A",
      associationName: "TEST VENDORS ASSOCIATION",
      businessType: "DRY GOODS",
      expiryDate: "2027-11-25",
      photoPath: null,
    });
  });
});
