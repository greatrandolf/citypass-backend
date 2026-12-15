/**
 * CI Location (ci-location-verification): pure request parsing, status → error mapping, DTOs and the
 * history entries for the on-site verification of a vendor's business location. No Firestore here,
 * so every branch is unit tested.
 */
import { HttpsError } from "firebase-functions/v2/https";
import type { Timestamp } from "firebase-admin/firestore";
import { CI_LOCATION_MAX_ACCURACY_M, CI_LOCATION_PHOTO_PREFIX } from "./config.js";
import { distanceMeters } from "./off-site.js";
import type {
  AddressSource,
  CiLocationDto,
  LatLng,
  LocationHistoryDoc,
  LocationVerificationDoc,
  PassStatus,
  VendorDoc,
} from "./types.js";
import { toPassVendorSummary } from "./types.js";
import { isPlainObject, parseBusinessLocation } from "./validation.js";
import { isVendorId } from "./vendor-id.js";

/** `details.reason` values of the errors the CI callables throw (the app maps them to messages). */
export const CI_REASONS = {
  qrInvalid: "qr-invalid",
  vendorNotFound: "vendor-not-found",
  vendorDeactivated: "vendor-deactivated",
  qrSuperseded: "qr-superseded",
  locationInvalid: "location-invalid",
  accuracyTooLow: "accuracy-too-low",
  storePhotoInvalid: "store-photo-invalid",
  locationChanged: "location-changed",
} as const;

export const CI_MESSAGES = {
  qrInvalid: "This QR code is not a valid CityPass ID.",
  vendorNotFound: "This QR is not registered to a vendor.",
  vendorDeactivated: "This vendor is deactivated. The location can't be changed.",
  qrSuperseded: "This ID card was replaced. Scan the vendor's current card.",
  locationInvalid: "lat and lng must be numbers inside the Philippines.",
  accuracyTooLow: `The GPS fix must be accurate to ${CI_LOCATION_MAX_ACCURACY_M} m or better.`,
  photoShape: 'storePhoto must be { contentType: "image/jpeg", data: <base64> }.',
  photoInvalid: "The store photo is not a JPEG of at most 2 MB.",
  photoSave: "The store photo could not be saved. Please try again.",
  expectedLocation: 'expectedLocation must be "lat,lng" or null.',
  locationChanged: "The location was changed by someone else. Check it and try again.",
  photoRequest: 'Expected { vendorId, variant: "thumb" | "full" }.',
} as const;

/** Longest accepted token text (real tokens are well under 1 KB). */
const TOKEN_MAX = 2048;

const fail = (code: "invalid-argument" | "failed-precondition" | "not-found", message: string, reason: string) =>
  new HttpsError(code, message, { reason });

function parseToken(data: Record<string, unknown>): string {
  const { token } = data;
  if (typeof token !== "string" || token.length === 0 || token.length > TOKEN_MAX) {
    throw fail("invalid-argument", CI_MESSAGES.qrInvalid, CI_REASONS.qrInvalid);
  }
  return token;
}

/** `getVendorLocation`: `{ token }`. A missing or non-string token is `qr-invalid`. */
export function parseCiLocationRequest(data: unknown): { token: string } {
  if (!isPlainObject(data)) throw fail("invalid-argument", CI_MESSAGES.qrInvalid, CI_REASONS.qrInvalid);
  return { token: parseToken(data) };
}

export type StorePhotoInput = { contentType: "image/jpeg"; data: string };

export type SetVerifiedLocationRequest = {
  token: string;
  lat: number;
  lng: number;
  accuracyM: number;
  storePhoto: StorePhotoInput;
  /** The pin the app showed ("lat,lng", 6 decimals), or null when there was none. */
  expectedLocation: string | null;
};

/** "lat,lng" with 6 decimals inside the Philippines (same rule as the portal pin), or null. */
export function pinOf(lat: number, lng: number): string | null {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return parseBusinessLocation(`${lat.toFixed(6)},${lng.toFixed(6)}`);
}

/** A stored pin string normalized, or null (absent, blank or malformed). */
export function normalizePin(value: string | null | undefined): string | null {
  return typeof value === "string" && value.trim() ? parseBusinessLocation(value) : null;
}

/** A normalized pin as numbers. */
export function latLngOf(pin: string | null): LatLng | null {
  if (!pin) return null;
  const [lat, lng] = pin.split(",").map(Number);
  return { lat, lng };
}

/**
 * `setVerifiedLocation`: validates everything before anything is read or written. Coordinates are
 * rounded to 6 decimals and must be inside the Philippines (`location-invalid`); the accuracy must be
 * 0 < a ≤ 50 m (`location-invalid` when not a positive number, `accuracy-too-low` above 50); the photo
 * must have the right shape (its bytes are checked later); `expectedLocation` is null or a valid pin.
 */
export function parseSetVerifiedLocationRequest(data: unknown): SetVerifiedLocationRequest {
  if (!isPlainObject(data)) throw fail("invalid-argument", CI_MESSAGES.qrInvalid, CI_REASONS.qrInvalid);
  const token = parseToken(data);
  const { lat, lng, accuracyM, storePhoto, expectedLocation } = data;
  const pin = typeof lat === "number" && typeof lng === "number" ? pinOf(lat, lng) : null;
  if (!pin) throw fail("invalid-argument", CI_MESSAGES.locationInvalid, CI_REASONS.locationInvalid);
  if (typeof accuracyM !== "number" || !Number.isFinite(accuracyM) || accuracyM <= 0) {
    throw fail("invalid-argument", CI_MESSAGES.accuracyTooLow, CI_REASONS.locationInvalid);
  }
  if (accuracyM > CI_LOCATION_MAX_ACCURACY_M) {
    throw fail("invalid-argument", CI_MESSAGES.accuracyTooLow, CI_REASONS.accuracyTooLow);
  }
  if (
    !isPlainObject(storePhoto) ||
    storePhoto.contentType !== "image/jpeg" ||
    typeof storePhoto.data !== "string" ||
    Object.keys(storePhoto).some((key) => key !== "contentType" && key !== "data")
  ) {
    throw fail("invalid-argument", CI_MESSAGES.photoShape, CI_REASONS.storePhotoInvalid);
  }
  let expected: string | null;
  if (expectedLocation === null) expected = null;
  else if (typeof expectedLocation === "string" && parseBusinessLocation(expectedLocation)) {
    expected = parseBusinessLocation(expectedLocation);
  } else {
    throw fail("invalid-argument", CI_MESSAGES.expectedLocation, CI_REASONS.locationInvalid);
  }
  const point = latLngOf(pin) as LatLng;
  return {
    token,
    lat: point.lat,
    lng: point.lng,
    // Stored rounded to 0.1 m: more digits say nothing about a GPS radius.
    accuracyM: Math.round(accuracyM * 10) / 10,
    storePhoto: { contentType: "image/jpeg", data: storePhoto.data },
    expectedLocation: expected,
  };
}

/** The decision of `decidePass` the CI callables need (no printed card). */
export type CiDecision = { status: PassStatus; vendor: VendorDoc | null };

/**
 * The vendor of a scanned QR for CI Location: valid or expired → the vendor; every other result is
 * an error with a `reason` (tampered → qr-invalid, not-registered → vendor-not-found, revoked →
 * vendor-deactivated, mismatch → qr-superseded).
 */
export function ciVendorFrom(decision: CiDecision): { vendor: VendorDoc; passStatus: "valid" | "expired" } {
  switch (decision.status) {
    case "valid":
    case "expired":
      if (decision.vendor) return { vendor: decision.vendor, passStatus: decision.status };
      throw fail("not-found", CI_MESSAGES.vendorNotFound, CI_REASONS.vendorNotFound);
    case "not-registered":
      throw fail("not-found", CI_MESSAGES.vendorNotFound, CI_REASONS.vendorNotFound);
    case "revoked":
      throw fail("failed-precondition", CI_MESSAGES.vendorDeactivated, CI_REASONS.vendorDeactivated);
    case "mismatch":
      throw fail("failed-precondition", CI_MESSAGES.qrSuperseded, CI_REASONS.qrSuperseded);
    default:
      // tampered (and id-mismatch, which needs a printed card the CI flow never sends).
      throw fail("invalid-argument", CI_MESSAGES.qrInvalid, CI_REASONS.qrInvalid);
  }
}

/** True when the doc holds a well-formed on-site verification. */
export function isVerification(value: unknown): value is LocationVerificationDoc {
  if (!isPlainObject(value)) return false;
  return (
    value.method === "on-site" &&
    typeof value.byName === "string" &&
    typeof value.accuracyM === "number" &&
    !!value.at &&
    typeof (value.at as { toDate?: unknown }).toDate === "function"
  );
}

/**
 * What inspectors see: the scanner-safe summary, the pin and where it came from. A pin with a valid
 * verification is "on-site"; a pin without one is "portal"; no pin → null. Never the photo path,
 * addresses or contact details.
 */
export function toCiLocationDto(doc: VendorDoc, passStatus: "valid" | "expired"): CiLocationDto {
  const location = latLngOf(normalizePin(doc.businessLocation));
  const verification = location && isVerification(doc.locationVerification) ? doc.locationVerification : null;
  return {
    vendor: toPassVendorSummary(doc),
    passStatus,
    location,
    source: location ? (verification ? "on-site" : "portal") : null,
    verification: verification
      ? { byName: verification.byName, at: verification.at.toDate().toISOString(), accuracyM: verification.accuracyM }
      : null,
  };
}

/**
 * Addendum B2: the business address part of a CI save. A looked-up address replaces the stored one
 * ("lookup"); without one the stored address stays ("kept"). `previous` is the stored address ("" when
 * absent), recorded in the history entry.
 */
export function addressUpdate(
  lookedUp: string | null,
  stored: string | null | undefined,
): { patch: { businessAddress?: string }; source: AddressSource; previous: string } {
  const previous = typeof stored === "string" ? stored : "";
  return lookedUp
    ? { patch: { businessAddress: lookedUp }, source: "lookup", previous }
    : { patch: {}, source: "kept", previous };
}

/** The verification an inspector's save stores. */
export function verificationFor(
  caller: { uid: string; name: string },
  at: Timestamp,
  accuracyM: number,
  photoPath: string,
  addressSource?: AddressSource,
): LocationVerificationDoc {
  return {
    method: "on-site",
    byUid: caller.uid,
    byName: caller.name,
    at,
    accuracyM,
    photoPath,
    ...(addressSource ? { addressSource } : {}),
  };
}

export type HistoryInput = {
  caller: { uid: string; name: string };
  at: Timestamp;
  method: "on-site" | "portal";
  previous: string | null;
  next: string | null;
  /** The verification that is replaced or cleared (from the stored doc), if any. */
  previousVerification: unknown;
  /** On-site saves only. */
  accuracyM?: number;
  photoPath?: string;
  /** On-site saves (Addendum B2): the business address before the save. */
  previousAddress?: string;
};

/** One `locationHistory` entry (append-only). */
export function historyEntry(input: HistoryInput): LocationHistoryDoc {
  const prev = isVerification(input.previousVerification) ? input.previousVerification : null;
  return {
    at: input.at,
    byUid: input.caller.uid,
    byName: input.caller.name,
    method: input.method,
    previous: input.previous,
    next: input.next,
    ...(input.accuracyM !== undefined ? { accuracyM: input.accuracyM } : {}),
    ...(input.photoPath !== undefined ? { photoPath: input.photoPath } : {}),
    ...(input.previousAddress !== undefined ? { previousAddress: input.previousAddress } : {}),
    previousVerification: prev
      ? { byName: prev.byName, at: prev.at, accuracyM: prev.accuracyM, photoPath: prev.photoPath ?? "" }
      : null,
  };
}

/**
 * The save only proceeds when the stored pin still is the one the app showed (both normalized;
 * null = no pin). Otherwise `failed-precondition` / `location-changed`.
 */
export function assertExpectedLocation(current: string | null | undefined, expected: string | null): void {
  if (normalizePin(current) !== normalizePin(expected)) {
    throw fail("failed-precondition", CI_MESSAGES.locationChanged, CI_REASONS.locationChanged);
  }
}

/** Metres between the previous pin and the new one (whole metres), or null without a previous pin. */
export function movedMeters(previous: LatLng | null, next: LatLng): number | null {
  return previous ? Math.round(distanceMeters(previous, next)) : null;
}

/**
 * updateVendor (Q4): the portal edit changes the pin when the normalized values differ (moved, added
 * or removed). Re-saving the same pin is no change, so the verification stays.
 */
export function portalPinChanged(stored: string | null | undefined, next: string | null): boolean {
  return normalizePin(stored) !== normalizePin(next);
}

/** True when `path` is one of this vendor's storefront objects (`ci-location-photos/{vendorId}/<file>.jpg`). */
export function isCiPhotoPathFor(vendorId: string, path: string): boolean {
  const prefix = `${CI_LOCATION_PHOTO_PREFIX}/${vendorId}/`;
  return path.startsWith(prefix) && /^[A-Za-z0-9_-]+\.jpg$/.test(path.slice(prefix.length));
}

/** `getVendorLocationPhoto`: `{ vendorId, variant: "thumb" | "full" }`. */
export function parseVendorLocationPhotoRequest(data: unknown): { vendorId: string; variant: "thumb" | "full" } {
  if (!isPlainObject(data) || !isVendorId(data.vendorId) || (data.variant !== "thumb" && data.variant !== "full")) {
    throw new HttpsError("invalid-argument", CI_MESSAGES.photoRequest);
  }
  return { vendorId: data.vendorId, variant: data.variant };
}
