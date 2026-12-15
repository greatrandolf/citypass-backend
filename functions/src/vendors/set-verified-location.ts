import { randomUUID } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { requireStaff } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import {
  addressUpdate,
  assertExpectedLocation,
  CI_MESSAGES,
  CI_REASONS,
  ciVendorFrom,
  historyEntry,
  latLngOf,
  movedMeters,
  normalizePin,
  parseSetVerifiedLocationRequest,
  pinOf,
  toCiLocationDto,
  verificationFor,
  type SetVerifiedLocationRequest,
} from "../lib/ci-location.js";
import { CI_PHOTO_MAX_BYTES, ciLocationPhotoPath, COLLECTIONS } from "../lib/config.js";
import { db, loadOfficer } from "../lib/firebase.js";
import { decodeJpegBase64 } from "../lib/jpeg.js";
import { lookupBusinessAddress, reverseGeocoderFromEnv, type ReverseGeocoder } from "../lib/reverse-geocode.js";
import { keyRing, QR_SIGNING_PRIVATE_KEY } from "../lib/secrets.js";
import type { LatLng, SetVerifiedLocationDto, VendorDoc } from "../lib/types.js";
import { assertVendorEditable } from "./set-vendor-status.js";
import { loadVendorDoc } from "./get-vendor-location.js";
import { decidePass } from "./verify-pass.js";

/** Deletes this request's photo after its transaction failed (never linked). Best effort; never throws. */
async function deleteUnlinkedPhoto(vendorId: string, path: string): Promise<void> {
  try {
    await getStorage().bucket().file(path).delete({ ignoreNotFound: true });
  } catch (error) {
    logger.warn("setVerifiedLocation: unlinked store photo not deleted", {
      vendorId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export type SetVerifiedLocationDeps = {
  /** The address lookup (Addendum B2), or null when it is off. */
  geocoder: ReverseGeocoder | null;
};

/**
 * CI Location (ci-location-verification): a `ciLocation` account on site sets or moves a vendor's
 * pin, with the GPS fix (±50 m or better) and a storefront photo. Order: auth (`ciLocation`,
 * ci-location-role D2; `inspector` alone does not pass) → parse (nothing is
 * read before the input is valid) → resolve the vendor from the QR like `verifyPass` → decode the
 * photo (`store-photo-invalid`) → write it with the Admin SDK to this request's own object
 * `ci-location-photos/{vendorId}/{requestId}.jpg` (clients can never read or write there) → one
 * transaction re-reads the vendor, re-checks the card and that the stored pin is still the one the
 * app showed (`location-changed`), then updates the pin and verification and appends a
 * `locationHistory` entry. A failed transaction deletes this request's object. The QR is not re-signed.
 * Addendum B2: the saved point is reverse-geocoded before the transaction (`deps.geocoder`, 4 s
 * timeout) and the short address replaces `businessAddress` in the same update; without a usable
 * answer the stored address stays. `locationVerification.addressSource` records which, and the
 * history entry keeps the previous address.
 */
export async function setVerifiedLocationFor(
  request: CallableRequest<SetVerifiedLocationRequest>,
  deps: SetVerifiedLocationDeps,
): Promise<SetVerifiedLocationDto> {
  const caller = await requireStaff(request.auth, ["ciLocation"], loadOfficer);
  const input = parseSetVerifiedLocationRequest(request.data);
  const now = new Date();
  const { vendor } = ciVendorFrom(await decidePass(input.token, keyRing(), loadVendorDoc, now));

  const bytes = decodeJpegBase64(input.storePhoto.data, CI_PHOTO_MAX_BYTES);
  if (!bytes) {
    throw new HttpsError("failed-precondition", CI_MESSAGES.photoInvalid, { reason: CI_REASONS.storePhotoInvalid });
  }
  const vendorId = vendor.id;
  const photoPath = ciLocationPhotoPath(vendorId, randomUUID());
  try {
    await getStorage()
      .bucket()
      .file(photoPath)
      .save(bytes, {
        resumable: false,
        contentType: "image/jpeg",
        metadata: { cacheControl: "private, max-age=0", metadata: { vendorId, uploadedBy: caller.uid } },
      });
  } catch (error) {
    logger.error("setVerifiedLocation: store photo write failed", {
      vendorId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new HttpsError("unavailable", CI_MESSAGES.photoSave);
  }

  // Addendum B2: the address lookup starts only once the photo is stored (a failed write spends no
  // Nominatim request) and settles before the transaction (never inside it: a retried transaction
  // must not call Nominatim again). It never throws; null keeps the stored address.
  const lookedUp = await lookupBusinessAddress(deps.geocoder, { lat: input.lat, lng: input.lng }, { vendorId });
  const next = pinOf(input.lat, input.lng) as string;
  const at = Timestamp.fromDate(now);
  const who = { uid: caller.uid, name: caller.officer.name ?? "" };
  const ref = db().collection(COLLECTIONS.vendors).doc(vendorId);
  try {
    const outcome = await db().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = snap.exists ? (snap.data() as VendorDoc) : null;
      if (current) assertVendorEditable(current);
      // The card may have been replaced or the vendor deactivated since the first check.
      const { passStatus } = ciVendorFrom(await decidePass(input.token, keyRing(), async () => current, now));
      const stored = current as VendorDoc;
      assertExpectedLocation(stored.businessLocation, input.expectedLocation);
      const previous = normalizePin(stored.businessLocation);
      const address = addressUpdate(lookedUp, stored.businessAddress);
      const verification = verificationFor(who, at, input.accuracyM, photoPath, address.source);
      const changes = {
        businessLocation: next,
        ...address.patch,
        locationVerification: verification,
        updatedAt: at,
        updatedBy: caller.uid,
      };
      tx.update(ref, changes);
      tx.create(
        ref.collection(COLLECTIONS.locationHistory).doc(),
        historyEntry({
          caller: who,
          at,
          method: "on-site",
          previous,
          next,
          previousVerification: stored.locationVerification,
          accuracyM: input.accuracyM,
          photoPath,
          previousAddress: address.previous,
        }),
      );
      return { doc: { ...stored, ...changes } as VendorDoc, passStatus, previous };
    });
    const previousLocation: LatLng | null = latLngOf(outcome.previous);
    return {
      ...toCiLocationDto(outcome.doc, outcome.passStatus),
      previousLocation,
      movedM: movedMeters(previousLocation, { lat: input.lat, lng: input.lng }),
    };
  } catch (error) {
    await deleteUnlinkedPhoto(vendorId, photoPath);
    throw error;
  }
}

export const setVerifiedLocation = callable<SetVerifiedLocationRequest, SetVerifiedLocationDto>(
  "setVerifiedLocation",
  (request) => setVerifiedLocationFor(request, { geocoder: reverseGeocoderFromEnv() }),
  { secrets: [QR_SIGNING_PRIVATE_KEY] },
);
