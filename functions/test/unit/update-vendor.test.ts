/** updateVendor request parsing and patch validation (pure logic). Synthetic data only. */
import { Timestamp } from "firebase-admin/firestore";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { manilaDate } from "../../src/lib/dates.js";
import type { VendorDoc } from "../../src/lib/types.js";
import { VENDOR_FORM_MESSAGES as M } from "../../src/lib/validation.js";
import { applyVendorPatch, fieldsOf, parseUpdateRequest } from "../../src/vendors/update-vendor.js";

// Production behaviour unless a test opts into the emulator mode.
beforeEach(() => vi.stubEnv("FUNCTIONS_EMULATOR", ""));
afterEach(() => vi.unstubAllEnvs());

const today = manilaDate(new Date("2026-11-25T03:00:00Z"));
const VID = "CEB-VND-2026-0007";

const stored: VendorDoc = {
  id: VID,
  fullName: "Test Vendor Alpha",
  fullNameKey: "test vendor alpha",
  associationCode: "TVA",
  associationName: "TEST VENDORS ASSOCIATION",
  businessType: "Dry goods",
  businessAddress: "Test Street 1",
  contactNumber: "09170005001",
  sex: "F",
  birthDate: null,
  civilStatus: null,
  birthPlace: null,
  residentialAddress: null,
  registeredBarangay: null,
  expiryDate: "2027-11-25",
  photoPath: null,
  issuedAt: Timestamp.fromDate(new Date("2026-11-03T01:00:00Z")),
  issuedBy: "officer1",
  source: "import",
  status: "active",
  qrToken: "CP1.x.y",
};

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe("parseUpdateRequest", () => {
  it("accepts editable string/null fields", () => {
    expect(parseUpdateRequest({ vendorId: VID, patch: { fullName: "New Name", civilStatus: null } })).toEqual({
      vendorId: VID,
      patch: { fullName: "New Name", civilStatus: null },
    });
  });

  it.each([
    ["no data", null],
    ["bad id", { vendorId: "nope", patch: { fullName: "A B" } }],
    ["missing patch", { vendorId: VID }],
    ["array patch", { vendorId: VID, patch: [] }],
    ["empty patch", { vendorId: VID, patch: {} }],
    ["immutable id", { vendorId: VID, patch: { id: "CEB-VND-2026-0001" } }],
    ["immutable issuedAt", { vendorId: VID, patch: { issuedAt: "2020-01-01" } }],
    ["immutable source", { vendorId: VID, patch: { source: "manual" } }],
    ["photo via patch", { vendorId: VID, patch: { photoPath: null } }],
    ["non-string value", { vendorId: VID, patch: { fullName: 42 } }],
  ])("rejects %s with invalid-argument", (_label, data) => {
    expect(codeOf(() => parseUpdateRequest(data))).toBe("invalid-argument");
  });
});

describe("applyVendorPatch", () => {
  it("round-trips the stored vendor as form strings", () => {
    expect(fieldsOf(stored)).toMatchObject({ fullName: "Test Vendor Alpha", sex: "F", birthDate: "", civilStatus: "" });
  });

  it("merges, normalizes and reports what changed", () => {
    const outcome = applyVendorPatch(
      stored,
      { fullName: "  test   vendor  ALPHA ", contactNumber: "0917 000 5002", civilStatus: "Single" },
      today,
    );
    expect(outcome).toMatchObject({
      ok: true,
      vendor: { fullName: "test vendor ALPHA", fullNameKey: "test vendor alpha", contactNumber: "09170005002", civilStatus: "Single" },
      associationChanged: false,
      identityChanged: false,
      expiryChanged: false,
    });
  });

  it("flags association, identity and expiry changes", () => {
    const outcome = applyVendorPatch(stored, { associationCode: "sva", birthDate: "1990-01-02", expiryDate: "2028-01-01" }, today);
    expect(outcome).toMatchObject({ ok: true, associationChanged: true, identityChanged: true, expiryChanged: true });
    if (outcome.ok) expect(outcome.vendor.associationCode).toBe("SVA");
  });

  it("edits, normalizes and clears the emergency contact", () => {
    const set = applyVendorPatch(
      stored,
      { emergencyContactName: " Testo  Contacta ", emergencyContactAddress: "Test Lane 3", emergencyContactNumber: "0918 000 1111" },
      today,
    );
    expect(set).toMatchObject({
      ok: true,
      vendor: { emergencyContactName: "Testo Contacta", emergencyContactAddress: "Test Lane 3", emergencyContactNumber: "09180001111" },
      identityChanged: false,
      expiryChanged: false,
    });
    expect(fieldsOf(stored)).toMatchObject({ emergencyContactName: "", emergencyContactAddress: "", emergencyContactNumber: "" });
    const cleared = applyVendorPatch(
      { ...stored, emergencyContactName: "Testo Contacta", emergencyContactNumber: "09180001111" },
      { emergencyContactName: null, emergencyContactNumber: "" },
      today,
    );
    expect(cleared).toMatchObject({ ok: true, vendor: { emergencyContactName: null, emergencyContactNumber: null } });
    expect(applyVendorPatch(stored, { emergencyContactNumber: "12345" }, today)).toEqual({
      ok: false,
      errors: { emergencyContactNumber: M.emergencyContactNumberFormat },
    });
  });

  it("parses emergency contact fields as editable", () => {
    expect(parseUpdateRequest({ vendorId: VID, patch: { emergencyContactName: "A", emergencyContactNumber: null } }).patch).toEqual({
      emergencyContactName: "A",
      emergencyContactNumber: null,
    });
  });

  it("null and blank clear optional fields", () => {
    const outcome = applyVendorPatch(stored, { contactNumber: null, sex: "" }, today);
    expect(outcome).toMatchObject({ ok: true, vendor: { contactNumber: null, sex: null } });
  });

  it("applies the issueVendor validation rules with field errors", () => {
    const outcome = applyVendorPatch(
      stored,
      { fullName: "", businessType: " ", contactNumber: "12345", birthDate: "2030-01-01", expiryDate: "2026-11-25" },
      today,
    );
    expect(outcome).toEqual({
      ok: false,
      errors: {
        fullName: M.nameRequired,
        businessType: M.businessTypeRequired,
        contactNumber: M.contactFormat,
        birthDate: M.birthDatePast,
        expiryDate: M.expiryFuture,
      },
    });
    expect(applyVendorPatch(stored, { fullName: null }, today)).toMatchObject({ ok: false, errors: { fullName: M.nameRequired } });
    expect(applyVendorPatch(stored, { expiryDate: null }, today)).toMatchObject({ ok: false, errors: { expiryDate: M.expiryRequired } });
  });
});

describe("applyVendorPatch past expiry", () => {
  it("live: a past or today expiry is rejected", () => {
    for (const expiryDate of ["2026-11-25", "2026-11-24"]) {
      expect(applyVendorPatch(stored, { expiryDate }, today)).toEqual({ ok: false, errors: { expiryDate: M.expiryFuture } });
    }
  });

  it("emulator: a past expiry is saved and marks the expiry as changed (QR re-signed)", () => {
    vi.stubEnv("FUNCTIONS_EMULATOR", "true");
    expect(applyVendorPatch(stored, { expiryDate: "2026-11-24" }, today)).toMatchObject({
      ok: true,
      vendor: { expiryDate: "2026-11-24" },
      expiryChanged: true,
    });
    expect(applyVendorPatch(stored, { expiryDate: "2026-13-01" }, today)).toEqual({
      ok: false,
      errors: { expiryDate: M.expiryFormat },
    });
  });
});
