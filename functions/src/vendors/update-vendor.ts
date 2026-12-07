import { Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { requireOfficer } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { COLLECTIONS } from "../lib/config.js";
import { manilaDate, type IsoDateParts } from "../lib/dates.js";
import { db, loadOfficer } from "../lib/firebase.js";
import { signQrToken, unverifiedIat } from "../lib/qr-token.js";
import { QR_SIGNING_PRIVATE_KEY, signingKey } from "../lib/secrets.js";
import { toVendorDto, type AssociationDoc, type VendorDoc, type VendorDto } from "../lib/types.js";
import {
  hasErrors,
  isDuplicateOf,
  isPlainObject,
  prepareVendor,
  validateVendorFields,
  VENDOR_FIELDS,
  VENDOR_FORM_MESSAGES,
  type FieldErrors,
  type PreparedVendor,
  type VendorField,
  type VendorFields,
} from "../lib/validation.js";
import { isVendorId } from "../lib/vendor-id.js";

/** Editable fields; a string sets the value, null (or "") clears an optional one. */
export type VendorPatch = Partial<Record<VendorField, string | null>>;

export type UpdateVendorRequest = { vendorId: string; patch: VendorPatch };

/** Same-name vendors in one association read for the duplicate check. */
const DUPLICATE_CANDIDATES = 50;

const EDITABLE = new Set<string>(VENDOR_FIELDS);

function invalid(fieldErrors: FieldErrors): HttpsError {
  return new HttpsError("invalid-argument", "Some vendor details are invalid.", { fieldErrors });
}

/**
 * Validates the request shape. `patch` must be a non-empty object whose keys are editable vendor
 * fields with string or null values; anything else (including `id`, `issuedAt`, `source`) is rejected.
 */
export function parseUpdateRequest(data: unknown): UpdateVendorRequest {
  if (!isPlainObject(data) || !isVendorId(data.vendorId)) {
    throw new HttpsError("invalid-argument", "vendorId must look like CEB-VND-YYYY-NNNN.");
  }
  const raw = data.patch;
  if (!isPlainObject(raw)) throw new HttpsError("invalid-argument", "patch must be an object of vendor fields.");
  const keys = Object.keys(raw);
  if (keys.length === 0) throw new HttpsError("invalid-argument", "patch must change at least one field.");
  const patch: VendorPatch = {};
  for (const key of keys) {
    if (!EDITABLE.has(key)) throw new HttpsError("invalid-argument", `${key} cannot be edited.`);
    const value = raw[key];
    if (value !== null && typeof value !== "string") {
      throw new HttpsError("invalid-argument", `${key} must be a string or null.`);
    }
    patch[key as VendorField] = value;
  }
  return { vendorId: data.vendorId, patch };
}

/** The stored vendor as raw form strings (null → ""). */
export function fieldsOf(doc: VendorDoc): VendorFields {
  const s = (value: string | null | undefined) => value ?? "";
  return {
    fullName: s(doc.fullName),
    associationCode: s(doc.associationCode),
    businessType: s(doc.businessType),
    businessAddress: s(doc.businessAddress),
    contactNumber: s(doc.contactNumber),
    sex: s(doc.sex),
    birthDate: s(doc.birthDate),
    civilStatus: s(doc.civilStatus),
    birthPlace: s(doc.birthPlace),
    residentialAddress: s(doc.residentialAddress),
    registeredBarangay: s(doc.registeredBarangay),
    emergencyContactName: s(doc.emergencyContactName),
    emergencyContactAddress: s(doc.emergencyContactAddress),
    emergencyContactNumber: s(doc.emergencyContactNumber),
    expiryDate: s(doc.expiryDate),
  };
}

export type PatchOutcome =
  | { ok: false; errors: FieldErrors }
  | {
      ok: true;
      vendor: PreparedVendor;
      associationChanged: boolean;
      /** Name, association or birth date changed: the duplicate check must run. */
      identityChanged: boolean;
      expiryChanged: boolean;
    };

/**
 * Merges `patch` over the stored vendor and validates the result with the `issueVendor` rules.
 * Pure; exported for unit tests.
 */
export function applyVendorPatch(current: VendorDoc, patch: VendorPatch, today: IsoDateParts): PatchOutcome {
  const merged: VendorFields = { ...fieldsOf(current) };
  for (const [key, value] of Object.entries(patch) as [VendorField, string | null | undefined][]) {
    if (value !== undefined) merged[key] = value ?? "";
  }
  const errors = validateVendorFields(merged, today);
  if (hasErrors(errors)) return { ok: false, errors };
  const vendor = prepareVendor(merged);
  return {
    ok: true,
    vendor,
    associationChanged: vendor.associationCode !== current.associationCode,
    identityChanged:
      vendor.fullNameKey !== current.fullNameKey ||
      vendor.associationCode !== current.associationCode ||
      vendor.birthDate !== (current.birthDate ?? null),
    expiryChanged: vendor.expiryDate !== current.expiryDate,
  };
}

/**
 * Edits a vendor's details (officers only). Same validation as `issueVendor`; a name/association/
 * birth date change is checked for duplicates against OTHER vendors. Changing the expiry re-signs
 * the QR token, so the previous token then verifies as `mismatch`. `id`, `issuedAt` and `source`
 * never change; photos go through `setVendorPhoto`.
 */
export const updateVendor = callable<UpdateVendorRequest, VendorDto>(
  "updateVendor",
  async (request) => {
    const caller = await requireOfficer(request.auth, loadOfficer);
    const { vendorId, patch } = parseUpdateRequest(request.data);
    const now = new Date();
    const ref = db().collection(COLLECTIONS.vendors).doc(vendorId);

    const updated = await db().runTransaction(async (tx) => {
      // All reads before any write (Firestore transaction rule).
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HttpsError("not-found", "Vendor not found.");
      const current = snap.data() as VendorDoc;

      const outcome = applyVendorPatch(current, patch, manilaDate(now));
      if (!outcome.ok) throw invalid(outcome.errors);
      const { vendor } = outcome;

      let associationName = current.associationName ?? "";
      if (outcome.associationChanged) {
        const association = await tx.get(db().collection(COLLECTIONS.associations).doc(vendor.associationCode));
        if (!association.exists) throw invalid({ associationCode: VENDOR_FORM_MESSAGES.associationRequired });
        associationName = (association.data() as AssociationDoc).name;
      }

      if (outcome.identityChanged) {
        const others = await tx.get(
          db()
            .collection(COLLECTIONS.vendors)
            .where("fullNameKey", "==", vendor.fullNameKey)
            .where("associationCode", "==", vendor.associationCode)
            .limit(DUPLICATE_CANDIDATES),
        );
        const duplicate = others.docs
          .filter((d) => d.id !== vendorId)
          .map((d) => d.data() as VendorDoc)
          .some((other) => isDuplicateOf(vendor, { ...other, birthDate: other.birthDate ?? null }));
        if (duplicate) {
          throw new HttpsError("already-exists", "A vendor with this name is already registered in this association.");
        }
      }

      let qrToken = current.qrToken ?? null;
      if (outcome.expiryChanged) {
        // Ed25519 is deterministic: bump `iat` past the old token's so the new token always differs.
        const previousIat = unverifiedIat(current.qrToken);
        qrToken = signQrToken(signingKey(), { id: vendorId, exp: vendor.expiryDate }, now, (previousIat ?? -1) + 1);
      }

      const changes = {
        ...vendor,
        associationName,
        qrToken,
        updatedAt: Timestamp.fromDate(now),
        updatedBy: caller.uid,
      };
      tx.update(ref, changes);
      const next: VendorDoc = { ...current, ...changes };
      return next;
    });
    return toVendorDto(updated);
  },
  { secrets: [QR_SIGNING_PRIVATE_KEY] },
);
