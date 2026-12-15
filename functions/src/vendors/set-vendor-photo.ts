import { getStorage } from "firebase-admin/storage";
import { HttpsError } from "firebase-functions/v2/https";
import { requireOfficer } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { COLLECTIONS, VENDOR_PHOTO_PREFIX } from "../lib/config.js";
import { db, loadOfficer } from "../lib/firebase.js";
import { toVendorDto, type VendorDoc, type VendorDto } from "../lib/types.js";
import { isPlainObject } from "../lib/validation.js";
import { isVendorId } from "../lib/vendor-id.js";
import { assertVendorEditable } from "./set-vendor-status.js";

/** `photoPath: null` clears the photo (the app's "Reset"). */
export type SetVendorPhotoRequest = { vendorId: string; photoPath: string | null };

/** True when `photoPath` is a single file directly under `vendor-photos/{vendorId}/`. */
export function isPhotoPathFor(vendorId: string, photoPath: string): boolean {
  const prefix = `${VENDOR_PHOTO_PREFIX}/${vendorId}/`;
  if (!photoPath.startsWith(prefix)) return false;
  const file = photoPath.slice(prefix.length);
  return file.length > 0 && file.length <= 200 && !file.includes("/") && file !== "." && file !== "..";
}

/** Sets or clears a vendor's photo (officers only). A deactivated vendor is `failed-precondition`. */
export const setVendorPhoto = callable<SetVendorPhotoRequest, VendorDto>("setVendorPhoto", async (request) => {
  await requireOfficer(request.auth, loadOfficer);
  const data = request.data;
  if (!isPlainObject(data) || !isVendorId(data.vendorId)) {
    throw new HttpsError("invalid-argument", "vendorId must look like CEB-VND-YYYY-NNNN.");
  }
  const vendorId = data.vendorId;
  const photoPath = data.photoPath;
  if (photoPath !== null && (typeof photoPath !== "string" || !isPhotoPathFor(vendorId, photoPath))) {
    throw new HttpsError("invalid-argument", `photoPath must be a file under ${VENDOR_PHOTO_PREFIX}/${vendorId}/.`);
  }

  const ref = db().collection(COLLECTIONS.vendors).doc(vendorId);
  // Fail fast (before the Storage call) for a missing or deactivated vendor.
  const first = await ref.get();
  if (!first.exists) throw new HttpsError("not-found", "Vendor not found.");
  // The photo is printed on the card: a deactivated vendor is restored first (Amendment E).
  assertVendorEditable(first.data() as VendorDoc);

  if (photoPath !== null) {
    const [exists] = await getStorage().bucket().file(photoPath).exists();
    if (!exists) throw new HttpsError("not-found", "Uploaded photo not found in Storage.");
  }

  // Re-read and re-check inside the transaction, so a deactivation after the read above wins.
  const vendor = await db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Vendor not found.");
    const doc = snap.data() as VendorDoc;
    assertVendorEditable(doc);
    tx.update(ref, { photoPath });
    return { ...doc, photoPath };
  });
  return toVendorDto(vendor);
});
