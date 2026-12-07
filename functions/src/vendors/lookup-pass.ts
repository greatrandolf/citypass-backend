import { FieldValue } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { requireStaff } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { COLLECTIONS } from "../lib/config.js";
import { daysFrom, manilaDate } from "../lib/dates.js";
import { db, loadOfficer } from "../lib/firebase.js";
import { toPassVendorSummary, type LookupPassDto, type ScanMethod, type VendorDoc } from "../lib/types.js";
import { isPlainObject } from "../lib/validation.js";
import { isVendorId } from "../lib/vendor-id.js";
import type { PassDecision } from "./verify-pass.js";

export type LookupPassRequest = { vendorId: string };

/** Statuses a typed Vendor ID can produce (no token, so never `tampered` or `mismatch`). */
export type LookupStatus = "valid" | "expired" | "not-registered" | "revoked";

export type LookupDecision = PassDecision & { status: LookupStatus };

/**
 * Decides a manual Vendor ID check from the vendor doc alone. Order: not-registered (no doc) →
 * revoked → expired (expiry before today in Asia/Manila; the expiry day itself is still valid) →
 * valid. `vendorId` must already be a well-formed ID.
 */
export async function decideLookup(
  vendorId: string,
  loadVendor: (id: string) => Promise<VendorDoc | null>,
  now: Date,
): Promise<LookupDecision> {
  const vendor = await loadVendor(vendorId);
  if (!vendor) return { status: "not-registered", tokenId: vendorId, vendor: null };
  if (vendor.status === "revoked") return { status: "revoked", tokenId: vendorId, vendor };
  if ((daysFrom(vendor.expiryDate, manilaDate(now)) ?? -1) < 0) return { status: "expired", tokenId: vendorId, vendor };
  return { status: "valid", tokenId: vendorId, vendor };
}

/** The `vendorId` of a lookup request, or `invalid-argument`. */
export function parseLookupRequest(data: unknown): string {
  const vendorId = isPlainObject(data) && typeof data.vendorId === "string" ? data.vendorId.trim() : undefined;
  if (!isVendorId(vendorId)) throw new HttpsError("invalid-argument", "vendorId must look like CEB-VND-YYYY-NNNN.");
  return vendorId;
}

/**
 * Scanner fallback when the QR can't be read: checks a Vendor ID typed from the printed card.
 * Officers or inspectors only. Writes a `scans/{autoId}` doc with `method: "manual"`.
 */
export const lookupPass = callable<LookupPassRequest, LookupPassDto>("lookupPass", async (request) => {
  const caller = await requireStaff(request.auth, ["officer", "inspector"], loadOfficer);
  const vendorId = parseLookupRequest(request.data);
  const now = new Date();
  const decision = await decideLookup(
    vendorId,
    async (id) => {
      const snap = await db().collection(COLLECTIONS.vendors).doc(id).get();
      return snap.exists ? (snap.data() as VendorDoc) : null;
    },
    now,
  );

  const scan = await db().collection(COLLECTIONS.scans).add({
    tokenId: vendorId,
    status: decision.status,
    method: "manual" satisfies ScanMethod,
    scannedBy: caller.uid,
    at: FieldValue.serverTimestamp(),
  });

  const result: LookupPassDto = {
    status: decision.status,
    checkedAt: now.toISOString(),
    scanId: scan.id,
    method: "manual",
  };
  // Scanner-safe summary only: never birth date, addresses or contact number.
  if (decision.vendor) result.vendor = toPassVendorSummary(decision.vendor);
  return result;
});
