/** ci-pending-status AC2, AC4 [U]: the `verifyPass` response assembly. Synthetic data only. */
import { Timestamp } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import { isLocationVerified } from "../../src/lib/location-status.js";
import { toPassVendorSummary, type LocationVerificationDoc, type OffSiteDoc, type PassStatus, type VendorDoc } from "../../src/lib/types.js";
import { toVerifyPassDto, type PassDecision } from "../../src/vendors/verify-pass.js";

const now = new Date("2026-12-15T03:00:00Z");
const at = Timestamp.fromDate(new Date("2026-12-14T02:00:00Z"));
const PIN = "10.293400,123.901200";
const verification: LocationVerificationDoc = {
  method: "on-site",
  byUid: "insp1",
  byName: "Test Inspector",
  at,
  accuracyM: 12,
  photoPath: "ci-location-photos/CEB-VND-2026-0418/req1.jpg",
};

function vendor(patch: Partial<VendorDoc> = {}): VendorDoc {
  return {
    id: "CEB-VND-2026-0418",
    fullName: "VENDOR, TEST A",
    fullNameKey: "vendor, test a",
    associationCode: "TVA",
    associationName: "TEST VENDORS ASSOCIATION",
    businessType: "DRY GOODS",
    businessAddress: "TEST STREET",
    contactNumber: "09170005001",
    sex: "F",
    birthDate: "1980-01-31",
    civilStatus: null,
    birthPlace: null,
    residentialAddress: "TEST ROAD",
    registeredBarangay: null,
    expiryDate: "2027-11-24",
    photoPath: "vendor-photos/CEB-VND-2026-0418/a.jpg",
    issuedAt: at,
    issuedBy: "u1",
    source: "manual",
    status: "active",
    qrToken: "CP1.secret.token",
    ...patch,
  };
}

const offSite: OffSiteDoc = { distanceM: 412, limitM: 300, designated: { lat: 10.2934, lng: 123.9012 } };

/** What the callable built before ci-pending-status (copied from the pre-change code). */
function legacyDto(decision: Pick<PassDecision, "status" | "vendor" | "ownerStatus" | "fieldChecks">, printedId: string | null, off: OffSiteDoc | null) {
  const result: Record<string, unknown> = { status: decision.status, checkedAt: now.toISOString(), scanId: "scan1" };
  if (printedId) result.printedId = printedId;
  if (decision.vendor) result.vendor = toPassVendorSummary(decision.vendor);
  if (decision.ownerStatus) result.ownerStatus = decision.ownerStatus;
  if (decision.fieldChecks) result.fieldChecks = decision.fieldChecks;
  if (off) result.offSite = { distanceM: off.distanceM, limitM: off.limitM };
  return result;
}

describe("toVerifyPassDto (AC2)", () => {
  const withVendor: PassStatus[] = ["valid", "expired", "revoked", "mismatch", "id-mismatch"];
  const docs = [
    vendor(),
    vendor({ businessLocation: PIN }),
    vendor({ businessLocation: PIN, locationVerification: verification }),
    vendor({ businessLocation: null, locationVerification: verification }),
  ];

  it("adds locationVerified = isLocationVerified(vendor) for every status with a vendor", () => {
    for (const status of withVendor) {
      for (const doc of docs) {
        const decision = {
          status,
          vendor: doc,
          ...(status === "id-mismatch" ? { ownerStatus: "valid" as const } : {}),
          fieldChecks: [{ field: "fullName" as const, status: "match" as const }],
        };
        const dto = toVerifyPassDto(decision, { now, scanId: "scan1", printedId: "CEB-VND-2026-0418", offSite });
        expect(dto.locationVerified).toBe(isLocationVerified(doc));
        const { locationVerified, ...rest } = dto;
        expect(typeof locationVerified).toBe("boolean");
        expect(rest).toStrictEqual(legacyDto(decision, "CEB-VND-2026-0418", offSite));
      }
    }
    expect(toVerifyPassDto({ status: "valid", vendor: docs[0] }, { now, scanId: "s", printedId: null, offSite: null }).locationVerified).toBe(false);
    expect(toVerifyPassDto({ status: "valid", vendor: docs[2] }, { now, scanId: "s", printedId: null, offSite: null }).locationVerified).toBe(true);
  });

  it("has no locationVerified key without a vendor", () => {
    for (const status of ["tampered", "not-registered"] as const) {
      const dto = toVerifyPassDto({ status, vendor: null }, { now, scanId: "scan1", printedId: null, offSite: null });
      expect(dto).not.toHaveProperty("locationVerified");
      expect(dto).toStrictEqual(legacyDto({ status, vendor: null }, null, null));
    }
  });
});

describe("toVerifyPassDto privacy (AC4)", () => {
  it("never carries the pin, coordinates, verifier, store photo or verification object", () => {
    const doc = vendor({ businessLocation: PIN, locationVerification: verification });
    const json = JSON.stringify(toVerifyPassDto({ status: "valid", vendor: doc }, { now, scanId: "scan1", printedId: null, offSite }));
    for (const needle of ["businessLocation", "\"lat\"", "\"lng\"", "byName", "Test Inspector", "ci-location-photos", "locationVerification", "designated", "10.2934"]) {
      expect(json).not.toContain(needle);
    }
  });

  it("keeps the scanner-safe vendor summary unchanged", () => {
    const doc = vendor({ businessLocation: PIN, locationVerification: verification });
    const dto = toVerifyPassDto({ status: "valid", vendor: doc }, { now, scanId: "scan1", printedId: null, offSite: null });
    expect(dto.vendor).toStrictEqual(toPassVendorSummary(doc));
    expect(Object.keys(dto.vendor ?? {}).sort()).toEqual(Object.keys(toPassVendorSummary(vendor())).sort());
  });
});
