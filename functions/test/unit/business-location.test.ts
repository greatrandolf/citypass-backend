/**
 * Business location map pin. business-location-map AC8/AC9 are replaced by ci-location-live-view: the
 * portal can no longer set a pin (issueVendor refuses one, updateVendor refuses a change). Synthetic data only.
 */
import { Timestamp } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import { toVendorDto, type VendorDoc } from "../../src/lib/types.js";
import {
  issueLocationError,
  parseBusinessLocation,
  prepareVendor,
  readVendorFields,
  validateVendorFields,
  VENDOR_FORM_MESSAGES,
} from "../../src/lib/validation.js";
import { applyVendorPatch, lockedFieldChanges, parseUpdateRequest } from "../../src/vendors/update-vendor.js";

const today = { year: 2026, month: 12, day: 14 };
const fields = (businessLocation: string) =>
  readVendorFields({
    fullName: "Test Vendor",
    associationCode: "TVA",
    businessType: "Dry goods",
    businessAddress: "P. Burgos",
    expiryDate: "2027-12-14",
    businessLocation,
  });

const stored: VendorDoc = {
  id: "CEB-VND-2026-0001",
  fullName: "Test Vendor",
  fullNameKey: "test vendor",
  associationCode: "TVA",
  associationName: "Test Vendors Association",
  businessType: "Dry goods",
  businessAddress: "P. Burgos",
  contactNumber: null,
  sex: null,
  birthDate: null,
  civilStatus: null,
  birthPlace: null,
  residentialAddress: null,
  registeredBarangay: null,
  expiryDate: "2027-12-14",
  photoPath: null,
  issuedAt: Timestamp.fromMillis(0),
  issuedBy: "officer",
  source: "manual",
  status: "active",
  qrToken: "token",
};

describe("parseBusinessLocation", () => {
  it("normalizes a Cebu pin to 6 decimals", () => {
    expect(parseBusinessLocation("10.2934, 123.9012")).toBe("10.293400,123.901200");
    expect(parseBusinessLocation(" 10.29341234,123.90123456 ")).toBe("10.293412,123.901235");
  });
  it.each(["", "abc", "10.29", "123.90,10.29", "0,0", "10.29,200", "NaN,NaN", "10.29;123.90"])("rejects %j", (raw) => {
    expect(parseBusinessLocation(raw)).toBeNull();
  });
});

describe("vendor fields with a location", () => {
  it("is optional: blank or absent is valid and stored as null", () => {
    expect(validateVendorFields(fields(""), today)).toEqual({});
    expect(prepareVendor(fields("")).businessLocation).toBeNull();
    expect(readVendorFields({}).businessLocation).toBe("");
  });
  it("stores a valid pin normalized", () => {
    expect(validateVendorFields(fields("10.2934,123.9012"), today)).toEqual({});
    expect(prepareVendor(fields("10.2934,123.9012")).businessLocation).toBe("10.293400,123.901200");
  });
  it("rejects a malformed or out-of-Philippines pin with the field error", () => {
    expect(validateVendorFields(fields("51.5,-0.12"), today)).toEqual({
      businessLocation: VENDOR_FORM_MESSAGES.businessLocationFormat,
    });
  });
});

describe("issueVendor refuses a pin (ci-location-live-view AC5)", () => {
  it("blank or null passes; any pin is the locked-field error", () => {
    expect(issueLocationError({ businessLocation: null })).toEqual({});
    expect(issueLocationError({ businessLocation: "10.2934,123.9012" })).toEqual({
      businessLocation: VENDOR_FORM_MESSAGES.businessLocationLocked,
    });
  });
});

describe("updateVendor with a location (ci-location-live-view AC1)", () => {
  it("still parses businessLocation in a patch, but a changed pin is refused", () => {
    expect(parseUpdateRequest({ vendorId: stored.id, patch: { businessLocation: "10.2934,123.9012" } }).patch).toEqual({
      businessLocation: "10.2934,123.9012",
    });
    expect(lockedFieldChanges(stored, { businessLocation: "10.2934,123.9012" })).toEqual({
      businessLocation: VENDOR_FORM_MESSAGES.businessLocationLocked,
    });
  });
  it("null no longer clears a stored pin: it is refused, and the same pin passes", () => {
    const withPin = { ...stored, businessLocation: "10.293400,123.901200" };
    expect(lockedFieldChanges(withPin, { businessLocation: null })).toEqual({
      businessLocation: VENDOR_FORM_MESSAGES.businessLocationLocked,
    });
    expect(lockedFieldChanges(withPin, { businessLocation: "10.2934,123.9012" })).toEqual({});
    const same = applyVendorPatch(withPin, { businessLocation: "10.2934,123.9012" }, today);
    expect(same).toMatchObject({ ok: true, identityChanged: false, expiryChanged: false });
    expect(same.ok && same.vendor.businessLocation).toBe("10.293400,123.901200");
  });
  it("the DTO carries the pin, null for vendors saved before it existed", () => {
    expect(toVendorDto(stored).businessLocation).toBeNull();
    expect(toVendorDto({ ...stored, businessLocation: "10.293400,123.901200" }).businessLocation).toBe("10.293400,123.901200");
  });
});
