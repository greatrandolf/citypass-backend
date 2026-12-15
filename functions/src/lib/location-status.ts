/**
 * ci-pending-status D1: the one "location verified" rule. A vendor is verified when it has a
 * parseable pin and a well-formed on-site verification — exactly `toCiLocationDto(...).source ===
 * "on-site"`. Kept apart from `ci-location.ts` so that file is only imported here.
 */
import { isVerification, latLngOf, normalizePin } from "./ci-location.js";
import type { VendorDoc } from "./types.js";

export function isLocationVerified(doc: Pick<VendorDoc, "businessLocation" | "locationVerification">): boolean {
  return latLngOf(normalizePin(doc.businessLocation)) !== null && isVerification(doc.locationVerification);
}
