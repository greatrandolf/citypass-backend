import { HttpsError } from "firebase-functions/v2/https";
import { requireOfficer } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { COLLECTIONS } from "../lib/config.js";
import { db, loadOfficer } from "../lib/firebase.js";
import { signQrToken, unverifiedIat } from "../lib/qr-token.js";
import { QR_SIGNING_PRIVATE_KEY, signingKey } from "../lib/secrets.js";
import { toVendorDto, type VendorDoc, type VendorDto } from "../lib/types.js";
import { isPlainObject } from "../lib/validation.js";
import { isVendorId } from "../lib/vendor-id.js";
import { assertVendorEditable } from "./set-vendor-status.js";

export type RegenerateVendorQrRequest = { vendorId: string };

/**
 * Signs a fresh token from the stored vendor (current expiry). The previous token then verifies as
 * `mismatch`. A deactivated vendor is `failed-precondition` (restore it first).
 */
export const regenerateVendorQr = callable<RegenerateVendorQrRequest, VendorDto>(
  "regenerateVendorQr",
  async (request) => {
    await requireOfficer(request.auth, loadOfficer);
    if (!isPlainObject(request.data) || !isVendorId(request.data.vendorId)) {
      throw new HttpsError("invalid-argument", "vendorId must look like CEB-VND-YYYY-NNNN.");
    }
    const ref = db().collection(COLLECTIONS.vendors).doc(request.data.vendorId);
    const key = signingKey();
    const vendor = await db().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HttpsError("not-found", "Vendor not found.");
      const doc = snap.data() as VendorDoc;
      assertVendorEditable(doc); // Restore first (Amendment E); nothing is written.
      // Ed25519 is deterministic: bump `iat` past the old token's so the new token always differs.
      const previousIat = unverifiedIat(doc.qrToken);
      const qrToken = signQrToken(key, { id: doc.id, exp: doc.expiryDate }, new Date(), (previousIat ?? -1) + 1);
      tx.update(ref, { qrToken });
      return { ...doc, qrToken };
    });
    return toVendorDto(vendor);
  },
  { secrets: [QR_SIGNING_PRIVATE_KEY] },
);
