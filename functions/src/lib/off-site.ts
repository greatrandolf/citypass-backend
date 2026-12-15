/**
 * Off-site vending check (off-site-vending-report): is the inspector's scan location more than
 * 300 m from the vendor's pinned business location? Pure.
 */
import type { OffSiteDoc, PassStatus, ReportLocation, VendorDoc } from "./types.js";
import { parseBusinessLocation } from "./validation.js";

/** A vendor may be at most this far from their pinned business location. */
export const OFF_SITE_LIMIT_M = 300;

const EARTH_RADIUS_M = 6_371_008.8;
const rad = (deg: number) => (deg * Math.PI) / 180;

/** Great-circle distance in metres (haversine). */
export function distanceMeters(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Results of a genuine card of a registered vendor: the only ones checked for location. */
const CHECKED: readonly PassStatus[] = ["valid", "expired"];

/**
 * The off-site finding for a check, or null. Only a valid/expired result of a vendor with a pin,
 * checked with a location, and only when the phone is certainly more than 300 m away
 * (`distance − accuracy > 300`), so a poor GPS fix never causes a report.
 */
export function offSiteFinding(
  status: PassStatus,
  vendor: Pick<VendorDoc, "businessLocation"> | null,
  scan: ReportLocation | null,
): OffSiteDoc | null {
  if (!vendor || !scan || !CHECKED.includes(status)) return null;
  const pin = vendor.businessLocation ? parseBusinessLocation(vendor.businessLocation) : null;
  if (!pin) return null;
  const [lat, lng] = pin.split(",").map(Number);
  const distance = distanceMeters(scan, { lat, lng });
  if (distance - (scan.accuracyM ?? 0) <= OFF_SITE_LIMIT_M) return null;
  return { distanceM: Math.round(distance), limitM: OFF_SITE_LIMIT_M, designated: { lat, lng } };
}
