/** Off-site vending check (off-site-vending-report AC1–AC3). Synthetic coordinates only. */
import { Timestamp } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import { distanceMeters, OFF_SITE_LIMIT_M, offSiteFinding } from "../../src/lib/off-site.js";
import type { ScanDoc } from "../../src/lib/types.js";
import { toDetailDto, toSummaryDto, type ReportScan } from "../../src/scans/report-store.js";
import { parseVerifyPassRequest, readScanLocation } from "../../src/vendors/verify-pass.js";

const PIN = "10.293400,123.901200";
const vendor = { businessLocation: PIN };
const at = (lat: number, lng: number, accuracyM: number | null = 10) => ({ lat, lng, accuracyM });
// ~0.0045° of latitude ≈ 500 m north of the pin.
const FAR = at(10.2979, 123.9012);
const NEAR = at(10.2950, 123.9012); // ≈ 178 m

describe("distanceMeters", () => {
  it("is about 111 km per degree of latitude", () => {
    expect(distanceMeters({ lat: 10, lng: 123 }, { lat: 11, lng: 123 })).toBeCloseTo(111_195, -2);
    expect(distanceMeters({ lat: 10.2934, lng: 123.9012 }, { lat: 10.2934, lng: 123.9012 })).toBe(0);
  });
});

describe("offSiteFinding", () => {
  it("AC2: a valid or expired check more than 300 m away is off-site", () => {
    const found = offSiteFinding("valid", vendor, FAR);
    expect(found).toEqual({ distanceM: expect.any(Number), limitM: OFF_SITE_LIMIT_M, designated: { lat: 10.2934, lng: 123.9012 } });
    expect(found!.distanceM).toBeGreaterThan(450);
    expect(found!.distanceM).toBeLessThan(550);
    expect(offSiteFinding("expired", vendor, FAR)).not.toBeNull();
  });
  it("AC3: within 300 m, or uncertain because of GPS accuracy, is not off-site", () => {
    expect(offSiteFinding("valid", vendor, NEAR)).toBeNull();
    // 500 m away but ±250 m: could be within 300 m.
    expect(offSiteFinding("valid", vendor, at(10.2979, 123.9012, 250))).toBeNull();
  });
  it("AC3: no pin, no location, or a failed check is never off-site", () => {
    expect(offSiteFinding("valid", { businessLocation: null }, FAR)).toBeNull();
    expect(offSiteFinding("valid", {}, FAR)).toBeNull();
    expect(offSiteFinding("valid", vendor, null)).toBeNull();
    expect(offSiteFinding("valid", null, FAR)).toBeNull();
    for (const status of ["revoked", "mismatch", "id-mismatch", "tampered", "not-registered"] as const) {
      expect(offSiteFinding(status, vendor, FAR)).toBeNull();
    }
  });
});

describe("verifyPass scanLocation (AC1)", () => {
  it("is read when well formed and ignored (null) when malformed, never rejecting the check", () => {
    expect(parseVerifyPassRequest({ token: "t", scanLocation: { lat: 10.29791, lng: 123.90123, accuracyM: 8 } }).scanLocation).toEqual({
      lat: 10.29791,
      lng: 123.90123,
      accuracyM: 8,
    });
    expect(readScanLocation({ lat: "x" })).toBeNull();
    expect(readScanLocation({ lat: 99, lng: 0 })).toBeNull();
    expect(parseVerifyPassRequest({ token: "t", scanLocation: "here" }).scanLocation).toBeNull();
  });
});

describe("off-site in Inspection Reports (AC5)", () => {
  const doc: ReportScan = {
    tokenId: "CEB-VND-2026-0001",
    status: "valid",
    method: "qr",
    scannedBy: "inspector",
    at: Timestamp.fromMillis(0),
    action: "reported",
    actionBy: "inspector",
    actionAt: Timestamp.fromMillis(0),
    reportLocation: FAR,
    offSite: { distanceM: 506, limitM: 300, designated: { lat: 10.2934, lng: 123.9012 } },
    investigation: { status: "new", updatedAt: Timestamp.fromMillis(0), updatedBy: "inspector" },
  } satisfies ScanDoc;
  it("lists as the off-site result with the distance in the detail", () => {
    expect(toSummaryDto("s1", doc, new Map(), new Map())).toMatchObject({ status: "off-site", hasLocation: true, investigationStatus: "new" });
    expect(toDetailDto("s1", doc, [], new Map(), new Map())).toMatchObject({
      status: "off-site",
      offSite: { distanceM: 506, limitM: 300, designated: { lat: 10.2934, lng: 123.9012 } },
      location: { lat: 10.2979, lng: 123.9012, accuracyM: 10 },
    });
  });
  it("other reports keep their result and have no off-site detail", () => {
    const { offSite: _drop, ...plain } = doc;
    void _drop;
    const tampered = { ...plain, status: "tampered" as const };
    expect(toSummaryDto("s2", tampered, new Map(), new Map()).status).toBe("tampered");
    expect(toDetailDto("s2", tampered, [], new Map(), new Map()).offSite).toBeNull();
  });
});
