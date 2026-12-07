import { getStorage } from "firebase-admin/storage";
import { HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { callable } from "../lib/callable.js";
import { COLLECTIONS } from "../lib/config.js";
import { db } from "../lib/firebase.js";
import { verifyQrToken, type QrKeyRing } from "../lib/qr-token.js";
import { keyRing, QR_SIGNING_PRIVATE_KEY } from "../lib/secrets.js";
import type { PublicPassDto, VendorDoc } from "../lib/types.js";
import { isPlainObject } from "../lib/validation.js";
import { isPhotoPathFor } from "./set-vendor-photo.js";
import { ownerStatusOf } from "./verify-pass.js";

export type GetPublicPassRequest = { token: string };

/** The one answer for every token that does not open a pass, so a caller cannot tell why. */
export const PUBLIC_PASS_NOT_FOUND_MESSAGE = "This code is not valid or has been replaced.";

/** Longest side of the returned photo. */
export const PUBLIC_PHOTO_MAX_PX = 480;
/** Refuse to decode larger images: a small file can unpack to more memory than the instance has. */
const MAX_INPUT_PIXELS = 70_000_000;

/**
 * Re-encodes a stored photo for the public page: upright, at most 480 px, JPEG, no metadata. The
 * stored file is the officer's original upload and can hold the GPS position where it was taken, so
 * it is never returned as is.
 */
export async function toPublicPhoto(original: Buffer): Promise<string> {
  // Loaded on first use: every function shares this bundle, and only this one needs the native library.
  const { default: sharp } = await import("sharp");
  const jpeg = await sharp(original, { failOn: "error", limitInputPixels: MAX_INPUT_PIXELS })
    .autoOrient()
    .resize({ width: PUBLIC_PHOTO_MAX_PX, height: PUBLIC_PHOTO_MAX_PX, fit: "inside", withoutEnlargement: true })
    // Transparent PNGs get a white background instead of black.
    .flatten({ background: "white" })
    .jpeg({ quality: 80 })
    .toBuffer();
  return `data:image/jpeg;base64,${jpeg.toString("base64")}`;
}

/** The vendor's public photo, or null when there is none or it cannot be read. */
export async function loadPublicPhoto(
  vendor: Pick<VendorDoc, "id" | "photoPath">,
  download: (path: string) => Promise<Buffer>,
): Promise<string | null> {
  if (!vendor.photoPath || !isPhotoPathFor(vendor.id, vendor.photoPath)) return null;
  try {
    return await toPublicPhoto(await download(vendor.photoPath));
  } catch (error) {
    logger.warn("getPublicPass: photo not readable", { vendorId: vendor.id, error: String(error) });
    return null;
  }
}

export type PublicPassSources = {
  ring: QrKeyRing;
  loadVendor: (id: string) => Promise<VendorDoc | null>;
  downloadPhoto: (path: string) => Promise<Buffer>;
};

/** The public details for a current card token; every other input is the same `not-found`. */
export async function publicPassFor(data: unknown, sources: PublicPassSources, now: Date): Promise<PublicPassDto> {
  const notFound = () => new HttpsError("not-found", PUBLIC_PASS_NOT_FOUND_MESSAGE);
  const token = isPlainObject(data) ? data.token : undefined;
  // The signature is checked first, so made-up tokens cost no Firestore read.
  const checked = verifyQrToken(token, sources.ring);
  if (!checked.ok) throw notFound();
  const vendor = await sources.loadVendor(checked.payload.id);
  if (!vendor || vendor.qrToken !== token) throw notFound();
  return {
    id: vendor.id,
    fullName: vendor.fullName,
    associationName: vendor.associationName ?? "",
    businessType: vendor.businessType ?? "",
    expiryDate: vendor.expiryDate,
    status: ownerStatusOf(vendor, now),
    photo: await loadPublicPhoto(vendor, sources.downloadPhoto),
  };
}

/**
 * For the public page a card's QR opens (`/v#<token>`): no sign-in, the signed token is the
 * credential. Read-only: unlike `verifyPass` it writes no `scans` doc. The limits cap the cost of
 * abuse and belong to this function alone, so a flood here never slows the inspectors' `verifyPass`.
 * Never log the token.
 */
export const getPublicPass = callable<GetPublicPassRequest, PublicPassDto>(
  "getPublicPass",
  (request) =>
    publicPassFor(
      request.data,
      {
        ring: keyRing(),
        loadVendor: async (id) => {
          const snap = await db().collection(COLLECTIONS.vendors).doc(id).get();
          return snap.exists ? (snap.data() as VendorDoc) : null;
        },
        downloadPhoto: async (path) => (await getStorage().bucket().file(path).download())[0],
      },
      new Date(),
    ),
  { secrets: [QR_SIGNING_PRIVATE_KEY], limits: { maxInstances: 3, concurrency: 10, memory: "512MiB" } },
);
