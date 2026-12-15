/** updateVendor request parsing and patch validation (pure logic). Synthetic data only. */
import { Timestamp } from "firebase-admin/firestore";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { manilaDate } from "../../src/lib/dates.js";
import type { VendorDoc } from "../../src/lib/types.js";
import { VENDOR_FORM_MESSAGES as M } from "../../src/lib/validation.js";
import * as updateVendorModule from "../../src/vendors/update-vendor.js";
import { applyVendorPatch, fieldsOf, lockedFieldChanges, parseUpdateRequest } from "../../src/vendors/update-vendor.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { toVendorDto } from "../../src/lib/types.js";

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
  it("does not run the duplicate check when no compared detail changed", () => {
    expect(applyVendorPatch(stored, { expiryDate: "2028-01-01" }, today)).toMatchObject({ ok: true, identityChanged: false, expiryChanged: true });
  });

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
      identityChanged: true,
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
      identityChanged: true,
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

describe("applyVendorPatch: dashed association codes (AC6)", () => {
  it("accepts save-a (stored as SAVE-A) and rejects SAVE--A and -SAVE", () => {
    const ok = applyVendorPatch(stored, { associationCode: "save-a" }, today);
    expect(ok.ok && ok.vendor.associationCode).toBe("SAVE-A");
    expect(ok.ok && ok.associationChanged).toBe(true);
    for (const associationCode of ["SAVE--A", "-SAVE"]) {
      expect(applyVendorPatch(stored, { associationCode }, today)).toEqual({
        ok: false,
        errors: { associationCode: M.associationRequired },
      });
    }
  });
});

/** ci-location-live-view AC1–AC4 [U]: the business address and pin are locked in the portal. */
describe("lockedFieldChanges (AC1)", () => {
  const PIN = "10.293400,123.901200";
  const withPin: VendorDoc = { ...stored, businessAddress: "Test Street", businessLocation: PIN };
  const ADDRESS = M.businessAddressLocked;
  const LOCATION = M.businessLocationLocked;

  it("allows a patch that leaves out both keys", () => {
    expect(lockedFieldChanges(withPin, { fullName: "Other Name" })).toEqual({});
  });

  it("allows both keys when equal after normalization", () => {
    expect(lockedFieldChanges(withPin, { businessAddress: "  Test   Street ", businessLocation: "10.2934, 123.9012" })).toEqual({});
    expect(lockedFieldChanges(withPin, { businessLocation: "10.293400,123.901200" })).toEqual({});
    for (const businessLocation of [null, "", "  "]) {
      expect(lockedFieldChanges({ ...stored, businessLocation: null }, { businessLocation })).toEqual({});
      expect(lockedFieldChanges({ ...stored, businessLocation: "" }, { businessLocation })).toEqual({});
      expect(lockedFieldChanges(stored, { businessLocation })).toEqual({});
    }
    expect(lockedFieldChanges({ ...stored, businessAddress: "" }, { businessAddress: "" })).toEqual({});
    expect(lockedFieldChanges({ ...stored, businessAddress: "" }, { businessAddress: null })).toEqual({});
  });

  it("refuses a different address", () => {
    expect(lockedFieldChanges(withPin, { businessAddress: "Other Street" })).toEqual({ businessAddress: ADDRESS });
    expect(lockedFieldChanges(withPin, { businessAddress: "" })).toEqual({ businessAddress: ADDRESS });
  });

  it("refuses a moved, added, removed or malformed pin", () => {
    expect(lockedFieldChanges(withPin, { businessLocation: "10.300000,123.900000" })).toEqual({ businessLocation: LOCATION });
    expect(lockedFieldChanges(stored, { businessLocation: PIN })).toEqual({ businessLocation: LOCATION });
    expect(lockedFieldChanges(withPin, { businessLocation: null })).toEqual({ businessLocation: LOCATION });
    expect(lockedFieldChanges(withPin, { businessLocation: "" })).toEqual({ businessLocation: LOCATION });
    expect(lockedFieldChanges(stored, { businessLocation: "garbage" })).toEqual({ businessLocation: LOCATION });
    expect(lockedFieldChanges(withPin, { businessLocation: "1,1" })).toEqual({ businessLocation: LOCATION });
  });

  it("reports both keys together", () => {
    expect(lockedFieldChanges(withPin, { businessAddress: "Elsewhere", businessLocation: null })).toEqual({
      businessAddress: ADDRESS,
      businessLocation: LOCATION,
    });
  });
});

describe("applyVendorPatch waives the locked fields (AC2, Q3)", () => {
  const imported: VendorDoc = { ...stored, businessAddress: "" };

  it("saves a vendor with an empty stored address when the patch leaves it out or sends it unchanged", () => {
    expect(applyVendorPatch(imported, { businessType: "Fruit" }, today)).toMatchObject({ ok: true, vendor: { businessAddress: "" } });
    expect(applyVendorPatch(imported, { businessType: "Fruit", businessAddress: "" }, today)).toMatchObject({ ok: true });
    expect(applyVendorPatch(imported, { businessAddress: null }, today)).toMatchObject({ ok: true });
  });

  it("keeps a stored legacy pin as stored, and the stored pin normalized", () => {
    const legacy = applyVendorPatch({ ...stored, businessLocation: "51.5,-0.12" }, { fullName: "Other Name" }, today);
    expect(legacy).toMatchObject({ ok: true, vendor: { businessLocation: "51.5,-0.12" } });
    const pinned = applyVendorPatch({ ...stored, businessLocation: "10.293400,123.901200" }, { businessLocation: "10.2934,123.9012" }, today);
    expect(pinned).toMatchObject({ ok: true, vendor: { businessLocation: "10.293400,123.901200" } });
  });

  it("still applies the address rules to a value that differs from the stored one", () => {
    expect(applyVendorPatch(stored, { businessAddress: " " }, today)).toEqual({
      ok: false,
      errors: { businessAddress: M.businessAddressRequired },
    });
  });
});

describe("updateVendor no longer clears the verification (AC3)", () => {
  it("does not export portalLocationChange", () => {
    expect("portalLocationChange" in updateVendorModule).toBe(false);
  });

  it("never writes locationVerification or locationHistory (code check)", () => {
    const source = readFileSync(resolve(__dirname, "../../src/vendors/update-vendor.ts"), "utf8");
    expect(source).not.toMatch(/locationVerification\s*:/);
    expect(source).not.toMatch(/COLLECTIONS\.locationHistory/);
    expect(source).not.toMatch(/historyEntry/);
  });
});

describe("parseUpdateRequest keeps the locked keys (AC4)", () => {
  it("accepts businessAddress and businessLocation, so an older client gets the field error", () => {
    expect(parseUpdateRequest({ vendorId: VID, patch: { businessAddress: "X", businessLocation: null } }).patch).toEqual({
      businessAddress: "X",
      businessLocation: null,
    });
  });
});

describe("toVendorDto location verification", () => {
  const verifiedAt = Timestamp.fromDate(new Date("2026-12-01T02:00:00Z"));
  const verification = {
    method: "on-site" as const,
    byUid: "inspector1",
    byName: "Test Inspector",
    at: verifiedAt,
    accuracyM: 12,
    photoPath: "ci-location-photos/CEB-VND-2026-0007/req1.jpg",
  };
  const verified: VendorDoc = { ...stored, businessLocation: "10.293400,123.901200", locationVerification: verification };

  it("toVendorDto exposes the verification without the uid or photo path; malformed → null", () => {
    expect(toVendorDto(verified).locationVerification).toEqual({
      byName: "Test Inspector",
      at: "2026-12-01T02:00:00.000Z",
      accuracyM: 12,
      hasPhoto: true,
    });
    expect(toVendorDto(stored).locationVerification).toBeNull();
    expect(toVendorDto({ ...verified, locationVerification: { byName: 3 } as never }).locationVerification).toBeNull();
  });
});
