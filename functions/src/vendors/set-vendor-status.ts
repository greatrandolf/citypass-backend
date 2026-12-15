import { Timestamp } from "firebase-admin/firestore";
import { HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import { requireOfficer, type OfficerLoader } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { COLLECTIONS } from "../lib/config.js";
import { db, loadOfficer } from "../lib/firebase.js";
import { toVendorDto, type VendorDoc, type VendorDto } from "../lib/types.js";
import { isPlainObject } from "../lib/validation.js";
import { isVendorId } from "../lib/vendor-id.js";

export type SetVendorStatusRequest = { vendorId: string; active: boolean };

/** The fields `setVendorStatus` writes. QR token, expiry and every other field stay unchanged. */
export type VendorStatusChanges = Pick<VendorDoc, "status" | "updatedBy"> & {
  deactivatedAt: Timestamp | null;
  deactivatedBy: string | null;
  updatedAt: Timestamp;
};

/** Transaction access to one vendor doc; injected so the handler can be unit tested without Firestore. */
export type VendorStatusTx = {
  get(vendorId: string): Promise<VendorDoc | null>;
  update(vendorId: string, changes: VendorStatusChanges): void;
};

export type SetVendorStatusDeps = {
  loadOfficer: OfficerLoader;
  transact<T>(fn: (tx: VendorStatusTx) => Promise<T>): Promise<T>;
};

/** Validates `{ vendorId, active }`; anything else is `invalid-argument`. */
export function parseSetVendorStatusRequest(data: unknown): SetVendorStatusRequest {
  if (!isPlainObject(data) || !isVendorId(data.vendorId)) {
    throw new HttpsError("invalid-argument", "vendorId must look like CEB-VND-YYYY-NNNN.");
  }
  if (typeof data.active !== "boolean") throw new HttpsError("invalid-argument", "active must be true or false.");
  return { vendorId: data.vendorId, active: data.active };
}

/** Shown when an edit, photo change or QR regeneration targets a deactivated vendor (Amendment E). */
export const DEACTIVATED_EDIT_MESSAGE = "Restore the vendor before editing it.";

/**
 * Throws `failed-precondition` for a deactivated (`revoked`) vendor: its card cannot be edited,
 * re-photographed or re-signed until it is restored. Call it after the read and before any write.
 */
export function assertVendorEditable(doc: Pick<VendorDoc, "status">): void {
  if (doc.status === "revoked") {
    throw new HttpsError("failed-precondition", DEACTIVATED_EDIT_MESSAGE, { reason: "vendor-deactivated" });
  }
}

/** Deactivate: `revoked` + who/when. Restore: `active` and the deactivation audit cleared. Pure. */
export function vendorStatusChanges(active: boolean, callerUid: string, now: Date): VendorStatusChanges {
  const at = Timestamp.fromDate(now);
  return active
    ? { status: "active", deactivatedAt: null, deactivatedBy: null, updatedAt: at, updatedBy: callerUid }
    : { status: "revoked", deactivatedAt: at, deactivatedBy: callerUid, updatedAt: at, updatedBy: callerUid };
}

/**
 * The `setVendorStatus` logic. Officers only; `not-found` for an unknown vendor. Setting the
 * current state again is a no-op that returns the vendor unchanged (idempotent).
 */
export async function setVendorStatusFor(
  request: Pick<CallableRequest<unknown>, "auth" | "data">,
  deps: SetVendorStatusDeps,
  now: Date,
): Promise<VendorDto> {
  const caller = await requireOfficer(request.auth, deps.loadOfficer);
  const { vendorId, active } = parseSetVendorStatusRequest(request.data);
  const target = active ? "active" : "revoked";

  const updated = await deps.transact(async (tx) => {
    const current = await tx.get(vendorId);
    if (!current) throw new HttpsError("not-found", "Vendor not found.");
    if ((current.status ?? "active") === target) return current;
    const changes = vendorStatusChanges(active, caller.uid, now);
    tx.update(vendorId, changes);
    const next: VendorDoc = { ...current, ...changes };
    return next;
  });
  return toVendorDto(updated);
}

const firestoreDeps: SetVendorStatusDeps = {
  loadOfficer,
  transact: (fn) =>
    db().runTransaction((tx) => {
      const ref = (id: string) => db().collection(COLLECTIONS.vendors).doc(id);
      return fn({
        get: async (id) => {
          const snap = await tx.get(ref(id));
          return snap.exists ? (snap.data() as VendorDoc) : null;
        },
        update: (id, changes) => {
          tx.update(ref(id), changes);
        },
      });
    }),
};

/**
 * Deactivates (`active: false` → status `revoked`) or restores (`active: true`) a vendor; officers
 * only. A deactivated vendor's QR verifies as `revoked`; restoring makes the same card verify as
 * valid again because the QR token and expiry are never touched.
 */
export const setVendorStatus = callable<SetVendorStatusRequest, VendorDto>("setVendorStatus", (request) =>
  setVendorStatusFor(request, firestoreDeps, new Date()),
);
