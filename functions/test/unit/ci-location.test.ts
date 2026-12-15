/** ci-location-verification AC27 [U], AC34: pure CI Location logic. Synthetic data only. */
import { Timestamp } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import {
  addressUpdate,
  assertExpectedLocation,
  CI_REASONS,
  ciVendorFrom,
  historyEntry,
  isCiPhotoPathFor,
  isVerification,
  latLngOf,
  movedMeters,
  normalizePin,
  parseCiLocationRequest,
  parseSetVerifiedLocationRequest,
  parseVendorLocationPhotoRequest,
  pinOf,
  portalPinChanged,
  toCiLocationDto,
  verificationFor,
} from "../../src/lib/ci-location.js";
import { ciLocationPhotoPath } from "../../src/lib/config.js";
import type { PassStatus, VendorDoc } from "../../src/lib/types.js";
import { parseBusinessLocation } from "../../src/lib/validation.js";
import { vendorLocationPhotoFor } from "../../src/vendors/get-vendor-location-photo.js";

const VID = "CEB-VND-2026-0007";
const PIN = "10.293400,123.901200";
const at = Timestamp.fromDate(new Date("2026-12-14T02:00:00Z"));

const vendor: VendorDoc = {
  id: VID,
  fullName: "Test Vendor Alpha",
  fullNameKey: "test vendor alpha",
  associationCode: "TVA",
  associationName: "TEST VENDORS ASSOCIATION",
  businessType: "Dry goods",
  businessAddress: "PRIVATE ADDRESS",
  contactNumber: "09170005001",
  sex: "F",
  birthDate: "1980-01-31",
  civilStatus: null,
  birthPlace: null,
  residentialAddress: "PRIVATE HOME",
  registeredBarangay: null,
  expiryDate: "2027-11-25",
  photoPath: null,
  issuedAt: at,
  issuedBy: "officer1",
  source: "manual",
  status: "active",
  qrToken: "CP1.x.y",
};
const verification = verificationFor({ uid: "insp1", name: "Ana Cruz" }, at, 12, ciLocationPhotoPath(VID, "req1"));

function failureOf(fn: () => unknown): { code?: string; reason?: unknown } | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    const e = error as { code?: string; details?: { reason?: unknown } };
    return { code: e.code, reason: e.details?.reason };
  }
}

const photo = { contentType: "image/jpeg", data: "/9j/AA==" };
const good = { token: "CP1.a.b", lat: 10.2934, lng: 123.9012, accuracyM: 12, storePhoto: photo, expectedLocation: null };

describe("parseCiLocationRequest", () => {
  it("accepts a token string", () => {
    expect(parseCiLocationRequest({ token: "CP1.a.b" })).toEqual({ token: "CP1.a.b" });
  });
  it.each([[null], [[]], [{}], [{ token: 42 }], [{ token: "" }], [{ token: "x".repeat(2049) }]])("rejects %o as qr-invalid", (data) => {
    expect(failureOf(() => parseCiLocationRequest(data))).toEqual({ code: "invalid-argument", reason: CI_REASONS.qrInvalid });
  });
});

describe("parseSetVerifiedLocationRequest (AC27)", () => {
  it("accepts a good request, rounds to 6 decimals and normalizes expectedLocation", () => {
    expect(parseSetVerifiedLocationRequest({ ...good, lat: 10.29340049, expectedLocation: " 10.2934 , 123.9012 " })).toEqual({
      token: "CP1.a.b",
      lat: 10.2934,
      lng: 123.9012,
      accuracyM: 12,
      storePhoto: { contentType: "image/jpeg", data: "/9j/AA==" },
      expectedLocation: PIN,
    });
  });

  it("accepts accuracy exactly 50 and rounds it to 0.1 m", () => {
    expect(parseSetVerifiedLocationRequest({ ...good, accuracyM: 50 }).accuracyM).toBe(50);
    expect(parseSetVerifiedLocationRequest({ ...good, accuracyM: 12.345 }).accuracyM).toBe(12.3);
  });

  it.each([
    ["no object", null, CI_REASONS.qrInvalid],
    ["no token", { ...good, token: undefined }, CI_REASONS.qrInvalid],
    ["string lat", { ...good, lat: "10.2934" }, CI_REASONS.locationInvalid],
    ["missing lng", { ...good, lng: undefined }, CI_REASONS.locationInvalid],
    ["NaN lat", { ...good, lat: Number.NaN }, CI_REASONS.locationInvalid],
    ["Infinity lng", { ...good, lng: Number.POSITIVE_INFINITY }, CI_REASONS.locationInvalid],
    ["outside PH (south)", { ...good, lat: 4.4 }, CI_REASONS.locationInvalid],
    ["outside PH (east)", { ...good, lng: 127.5 }, CI_REASONS.locationInvalid],
    ["swapped lat/lng", { ...good, lat: 123.9012, lng: 10.2934 }, CI_REASONS.locationInvalid],
    ["accuracy missing", { ...good, accuracyM: undefined }, CI_REASONS.locationInvalid],
    ["accuracy 0", { ...good, accuracyM: 0 }, CI_REASONS.locationInvalid],
    ["accuracy negative", { ...good, accuracyM: -3 }, CI_REASONS.locationInvalid],
    ["accuracy NaN", { ...good, accuracyM: Number.NaN }, CI_REASONS.locationInvalid],
    ["accuracy 50.01", { ...good, accuracyM: 50.01 }, CI_REASONS.accuracyTooLow],
    ["accuracy 80", { ...good, accuracyM: 80 }, CI_REASONS.accuracyTooLow],
    ["photo missing", { ...good, storePhoto: undefined }, CI_REASONS.storePhotoInvalid],
    ["photo png", { ...good, storePhoto: { contentType: "image/png", data: "x" } }, CI_REASONS.storePhotoInvalid],
    ["photo data not text", { ...good, storePhoto: { contentType: "image/jpeg", data: 1 } }, CI_REASONS.storePhotoInvalid],
    ["photo extra key", { ...good, storePhoto: { ...photo, path: "x" } }, CI_REASONS.storePhotoInvalid],
    ["expected missing", { ...good, expectedLocation: undefined }, CI_REASONS.locationInvalid],
    ["expected malformed", { ...good, expectedLocation: "here" }, CI_REASONS.locationInvalid],
    ["expected outside PH", { ...good, expectedLocation: "1.0,100.0" }, CI_REASONS.locationInvalid],
  ])("rejects %s with invalid-argument", (_label, data, reason) => {
    expect(failureOf(() => parseSetVerifiedLocationRequest(data))).toEqual({ code: "invalid-argument", reason });
  });
});

describe("ciVendorFrom", () => {
  it("valid and expired give the vendor", () => {
    expect(ciVendorFrom({ status: "valid", vendor })).toEqual({ vendor, passStatus: "valid" });
    expect(ciVendorFrom({ status: "expired", vendor })).toEqual({ vendor, passStatus: "expired" });
  });
  it.each<[PassStatus, string, string]>([
    ["tampered", "invalid-argument", CI_REASONS.qrInvalid],
    ["id-mismatch", "invalid-argument", CI_REASONS.qrInvalid],
    ["not-registered", "not-found", CI_REASONS.vendorNotFound],
    ["revoked", "failed-precondition", CI_REASONS.vendorDeactivated],
    ["mismatch", "failed-precondition", CI_REASONS.qrSuperseded],
  ])("%s → %s %s", (status, code, reason) => {
    expect(failureOf(() => ciVendorFrom({ status, vendor: status === "not-registered" ? null : vendor }))).toEqual({ code, reason });
  });
  it("a valid result without a vendor doc is vendor-not-found", () => {
    expect(failureOf(() => ciVendorFrom({ status: "valid", vendor: null }))).toEqual({ code: "not-found", reason: CI_REASONS.vendorNotFound });
  });
});

describe("toCiLocationDto", () => {
  it("no pin → location null, source null (verification ignored)", () => {
    expect(toCiLocationDto({ ...vendor, locationVerification: verification }, "valid")).toMatchObject({
      location: null,
      source: null,
      verification: null,
    });
  });
  it("a pin without verification is set in the portal", () => {
    expect(toCiLocationDto({ ...vendor, businessLocation: PIN }, "expired")).toMatchObject({
      passStatus: "expired",
      location: { lat: 10.2934, lng: 123.9012 },
      source: "portal",
      verification: null,
    });
  });
  it("a verified pin is on-site, and nothing private is returned", () => {
    const dto = toCiLocationDto({ ...vendor, businessLocation: PIN, locationVerification: verification }, "valid");
    expect(dto).toEqual({
      vendor: {
        id: VID,
        fullName: "Test Vendor Alpha",
        associationName: "TEST VENDORS ASSOCIATION",
        businessType: "Dry goods",
        expiryDate: "2027-11-25",
        photoPath: null,
      },
      passStatus: "valid",
      location: { lat: 10.2934, lng: 123.9012 },
      source: "on-site",
      verification: { byName: "Ana Cruz", at: "2026-12-14T02:00:00.000Z", accuracyM: 12 },
    });
    const text = JSON.stringify(dto);
    for (const secret of ["PRIVATE", "0917", "1980-01-31", "ci-location-photos", "insp1"]) expect(text).not.toContain(secret);
  });
  it("a malformed verification counts as set in portal", () => {
    expect(toCiLocationDto({ ...vendor, businessLocation: PIN, locationVerification: { method: "x" } as never }, "valid").source).toBe("portal");
  });
});

describe("history, expected location and helpers", () => {
  it("verificationFor and an on-site history entry", () => {
    expect(verification).toEqual({ method: "on-site", byUid: "insp1", byName: "Ana Cruz", at, accuracyM: 12, photoPath: `ci-location-photos/${VID}/req1.jpg` });
    expect(isVerification(verification)).toBe(true);
    expect(isVerification(null)).toBe(false);
    expect(
      historyEntry({
        caller: { uid: "insp2", name: "Ben Lim" },
        at,
        method: "on-site",
        previous: PIN,
        next: "10.300000,123.900000",
        previousVerification: verification,
        accuracyM: 8,
        photoPath: "p.jpg",
      }),
    ).toEqual({
      at,
      byUid: "insp2",
      byName: "Ben Lim",
      method: "on-site",
      previous: PIN,
      next: "10.300000,123.900000",
      accuracyM: 8,
      photoPath: "p.jpg",
      previousVerification: { byName: "Ana Cruz", at, accuracyM: 12, photoPath: `ci-location-photos/${VID}/req1.jpg` },
    });
  });

  it("assertExpectedLocation compares normalized pins", () => {
    expect(() => assertExpectedLocation(null, null)).not.toThrow();
    expect(() => assertExpectedLocation(undefined, null)).not.toThrow();
    expect(() => assertExpectedLocation(PIN, "10.2934,123.9012")).not.toThrow();
    for (const [current, expected] of [
      [PIN, null],
      [null, PIN],
      [PIN, "10.293401,123.901200"],
    ] as const) {
      expect(failureOf(() => assertExpectedLocation(current, expected))).toEqual({ code: "failed-precondition", reason: CI_REASONS.locationChanged });
    }
  });

  it("pin helpers", () => {
    expect(pinOf(10.2934, 123.9012)).toBe(PIN);
    expect(parseBusinessLocation(pinOf(10.29340049, 123.9012) as string)).toBe(PIN);
    expect(pinOf(Number.NaN, 1)).toBeNull();
    expect(normalizePin("  ")).toBeNull();
    expect(normalizePin(undefined)).toBeNull();
    expect(latLngOf(null)).toBeNull();
    expect(movedMeters(null, { lat: 10, lng: 123 })).toBeNull();
    expect(movedMeters({ lat: 10.2934, lng: 123.9012 }, { lat: 10.2934, lng: 123.9012 })).toBe(0);
    expect(portalPinChanged(PIN, "10.2934,123.9012")).toBe(false);
    expect(portalPinChanged(PIN, null)).toBe(true);
  });

  it("photo path and photo request parsing", () => {
    expect(isCiPhotoPathFor(VID, `ci-location-photos/${VID}/0b6f-1.jpg`)).toBe(true);
    expect(isCiPhotoPathFor(VID, `ci-location-photos/CEB-VND-2026-0008/a.jpg`)).toBe(false);
    expect(isCiPhotoPathFor(VID, `ci-location-photos/${VID}/../x.jpg`)).toBe(false);
    expect(parseVendorLocationPhotoRequest({ vendorId: VID, variant: "thumb" })).toEqual({ vendorId: VID, variant: "thumb" });
    for (const data of [null, { vendorId: "x", variant: "thumb" }, { vendorId: VID, variant: "big" }]) {
      expect(failureOf(() => parseVendorLocationPhotoRequest(data))?.code).toBe("invalid-argument");
    }
  });
});

describe("vendorLocationPhotoFor", () => {
  const sources = (doc: VendorDoc | null) => ({
    loadVendor: async () => doc,
    download: async () => {
      throw new Error("unreadable");
    },
    logView: () => undefined,
  });
  it("unknown vendor → not-found; no verification → null; foreign path or unreadable → unavailable", async () => {
    await expect(vendorLocationPhotoFor({ vendorId: VID, variant: "thumb" }, "o1", sources(null))).rejects.toMatchObject({ code: "not-found" });
    await expect(vendorLocationPhotoFor({ vendorId: VID, variant: "thumb" }, "o1", sources(vendor))).resolves.toEqual({ photo: null });
    const foreign = { ...vendor, locationVerification: { ...verification, photoPath: "scan-reports/s/x.jpg" } };
    await expect(vendorLocationPhotoFor({ vendorId: VID, variant: "thumb" }, "o1", sources(foreign))).rejects.toMatchObject({ code: "unavailable" });
    const own = { ...vendor, locationVerification: verification };
    await expect(vendorLocationPhotoFor({ vendorId: VID, variant: "full" }, "o1", sources(own))).rejects.toMatchObject({ code: "unavailable" });
  });
});

describe("Addendum B5/B6: address part of a CI save", () => {
  it("addressUpdate: a looked-up address replaces the stored one; none keeps it", () => {
    expect(addressUpdate("1 Test Road, Cebu City", "Old St")).toEqual({
      patch: { businessAddress: "1 Test Road, Cebu City" },
      source: "lookup",
      previous: "Old St",
    });
    expect(addressUpdate(null, "Old St")).toEqual({ patch: {}, source: "kept", previous: "Old St" });
    expect(addressUpdate(null, undefined)).toEqual({ patch: {}, source: "kept", previous: "" });
  });

  it("verificationFor records addressSource; historyEntry records previousAddress", () => {
    expect(verificationFor({ uid: "u", name: "N" }, at, 5, "p.jpg", "kept")).toMatchObject({ addressSource: "kept" });
    expect(verificationFor({ uid: "u", name: "N" }, at, 5, "p.jpg")).not.toHaveProperty("addressSource");
    const entry = historyEntry({
      caller: { uid: "u", name: "N" },
      at,
      method: "on-site",
      previous: null,
      next: PIN,
      previousVerification: null,
      previousAddress: "Old St",
    });
    expect(entry.previousAddress).toBe("Old St");
  });
});
