/** ci-pending-status AC1 [U]: the one "location verified" rule (D1). Synthetic data only. */
import { Timestamp } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import { toCiLocationDto } from "../../src/lib/ci-location.js";
import { isLocationVerified } from "../../src/lib/location-status.js";
import type { LocationVerificationDoc, VendorDoc } from "../../src/lib/types.js";

const PIN = "10.293400,123.901200";
const at = Timestamp.fromDate(new Date("2026-12-14T02:00:00Z"));
const verification: LocationVerificationDoc = {
  method: "on-site",
  byUid: "insp1",
  byName: "Test Inspector",
  at,
  accuracyM: 12,
  photoPath: "ci-location-photos/CEB-VND-2026-0007/req1.jpg",
};

const vendor = (patch: Partial<VendorDoc>): VendorDoc =>
  ({
    id: "CEB-VND-2026-0007",
    fullName: "Test Vendor Alpha",
    associationName: "TEST VENDORS ASSOCIATION",
    businessType: "Dry goods",
    expiryDate: "2027-11-25",
    photoPath: null,
    status: "active",
    ...patch,
  }) as VendorDoc;

describe("isLocationVerified (AC1)", () => {
  it("is true for a pin with a well-formed on-site verification", () => {
    expect(isLocationVerified({ businessLocation: PIN, locationVerification: verification })).toBe(true);
    // Normalization: a pin with fewer decimals still parses.
    expect(isLocationVerified({ businessLocation: "10.2934,123.9012", locationVerification: verification })).toBe(true);
  });

  it("is false when the verification is absent, null or malformed", () => {
    expect(isLocationVerified({ businessLocation: PIN })).toBe(false);
    expect(isLocationVerified({ businessLocation: PIN, locationVerification: null })).toBe(false);
    const malformed: unknown[] = [
      { ...verification, at: undefined },
      { ...verification, at: "2026-12-14T02:00:00Z" },
      { ...verification, method: "portal" },
      { ...verification, accuracyM: "12" },
      { ...verification, byName: undefined },
      "on-site",
    ];
    for (const value of malformed) {
      expect(isLocationVerified({ businessLocation: PIN, locationVerification: value as LocationVerificationDoc })).toBe(false);
    }
  });

  it("is false for a verification with no pin or an unparseable pin", () => {
    for (const businessLocation of [undefined, null, "", "   ", "not a pin", "91,200", "10.29"]) {
      expect(isLocationVerified({ businessLocation, locationVerification: verification })).toBe(false);
    }
  });

  it("is false for a pin set in the portal (no verification)", () => {
    expect(isLocationVerified({ businessLocation: PIN, locationVerification: undefined })).toBe(false);
  });

  it("agrees with the CI Location source rule (on-site)", () => {
    const cases: Partial<VendorDoc>[] = [
      { businessLocation: PIN, locationVerification: verification },
      { businessLocation: PIN, locationVerification: null },
      { businessLocation: null, locationVerification: verification },
      { businessLocation: "x", locationVerification: verification },
    ];
    for (const patch of cases) {
      const doc = vendor(patch);
      expect(isLocationVerified(doc)).toBe(toCiLocationDto(doc, "valid").source === "on-site");
    }
  });
});
