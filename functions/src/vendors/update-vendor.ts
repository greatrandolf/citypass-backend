import { Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { requireOfficer } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { normalizePin, portalPinChanged } from "../lib/ci-location.js";
import { COLLECTIONS } from "../lib/config.js";
import { manilaDate, type IsoDateParts } from "../lib/dates.js";
import { db, loadOfficer } from "../lib/firebase.js";
import { signQrToken, unverifiedIat } from "../lib/qr-token.js";
import { QR_SIGNING_PRIVATE_KEY, signingKey } from "../lib/secrets.js";
import {
  toVendorDto,
  type AssociationDoc,
  type VendorDoc,
  type VendorDto,
} from "../lib/types.js";
import {
  cleanText,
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
import { assertVendorEditable } from "./set-vendor-status.js";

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
    businessLocation: s(doc.businessLocation),
  };
}

export type PatchOutcome =
  | { ok: false; errors: FieldErrors }
  | {
      ok: true;
      vendor: PreparedVendor;
      associationChanged: boolean;
      /** A detail the duplicate rule compares changed: the duplicate check must run. */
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
  // ci-location-live-view (Q3): the address and pin are locked, so their rules are waived while the
  // merged value equals the stored one (an imported vendor with a blank address can still be saved).
  if (sameAddress(current.businessAddress, merged.businessAddress)) delete errors.businessAddress;
  const pinUnchanged = samePin(current.businessLocation, merged.businessLocation ?? "");
  if (pinUnchanged) delete errors.businessLocation;
  if (hasErrors(errors)) return { ok: false, errors };
  const prepared = prepareVendor(merged);
  // An unchanged pin is kept exactly as stored (also a legacy value the format rule would reject).
  const vendor: PreparedVendor = pinUnchanged ? { ...prepared, businessLocation: current.businessLocation ?? null } : prepared;
  return {
    ok: true,
    vendor,
    associationChanged: vendor.associationCode !== current.associationCode,
    // Any detail the duplicate rule compares changed (a no-op edit never collides with itself).
    identityChanged: !isDuplicateOf(vendor, current),
    expiryChanged: vendor.expiryDate !== current.expiryDate,
  };
}

function sameAddress(stored: string | null | undefined, next: string): boolean {
  return cleanText(stored ?? "") === cleanText(next);
}

/** Same pin: equal after normalization (null, "" and absent are all "no pin"), or the same raw text. */
function samePin(stored: string | null | undefined, next: string | null): boolean {
  const raw = (next ?? "").trim();
  if (raw && raw === (stored ?? "").trim()) return true;
  // A non-blank value that does not parse is never "the same" as a stored pin or as no pin.
  if (raw && normalizePin(raw) === null) return false;
  return !portalPinChanged(stored, next);
}

/**
 * ci-location-live-view (D1, D3): an existing vendor's business address and pin cannot change in the
 * portal; only the inspector app's CI Location sets the pin. Keys left out of the patch, or carrying
 * the stored value (after normalization), pass: older portal builds send every field. A moved, added,
 * removed or malformed pin is a change. Pure; exported for unit tests.
 */
export function lockedFieldChanges(current: VendorDoc, patch: VendorPatch): FieldErrors {
  const errors: FieldErrors = {};
  if (Object.hasOwn(patch, "businessAddress") && !sameAddress(current.businessAddress, patch.businessAddress ?? "")) {
    errors.businessAddress = VENDOR_FORM_MESSAGES.businessAddressLocked;
  }
  if (Object.hasOwn(patch, "businessLocation") && !samePin(current.businessLocation, patch.businessLocation ?? null)) {
    errors.businessLocation = VENDOR_FORM_MESSAGES.businessLocationLocked;
  }
  return errors;
}

/**
 * Edits a vendor's details (officers only). Same validation as `issueVendor`; a change to any detail
 * the duplicate rule compares is checked for duplicates (all details equal) against OTHER vendors.
 * Changing the expiry re-signs the QR token, so the previous token then verifies as `mismatch`. `id`, `issuedAt` and `source`
 * never change; photos go through `setVendorPhoto`. A deactivated vendor is `failed-precondition`.
 * The business address and pin are locked (`lockedFieldChanges`); `updateVendor` never writes
 * `locationVerification` or `locationHistory` (ci-location-live-view).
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
      // A deactivated vendor is restored first, then edited (Amendment E); nothing is written.
      assertVendorEditable(current);

      const locked = lockedFieldChanges(current, patch);
      if (hasErrors(locked)) throw invalid(locked);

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
          .some((other) => isDuplicateOf(vendor, other));
        if (duplicate) {
          throw new HttpsError("already-exists", "A vendor with the same details is already registered in this association.");
        }
      }

      let qrToken = current.qrToken ?? null;
      if (outcome.expiryChanged) {
        // Ed25519 is deterministic: bump `iat` past the old token's so the new token always differs.
        const previousIat = unverifiedIat(current.qrToken);
        qrToken = signQrToken(signingKey(), { id: vendorId, exp: vendor.expiryDate }, now, (previousIat ?? -1) + 1);
      }

      const at = Timestamp.fromDate(now);
      const changes = {
        ...vendor,
        associationName,
        qrToken,
        updatedAt: at,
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
