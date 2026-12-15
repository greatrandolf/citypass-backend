import { getStorage } from "firebase-admin/storage";
import { HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { requireStaff } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { isCiPhotoPathFor, isVerification, parseVendorLocationPhotoRequest } from "../lib/ci-location.js";
import { db, loadOfficer } from "../lib/firebase.js";
import { COLLECTIONS } from "../lib/config.js";
import type { VendorDoc, VendorLocationPhotoDto } from "../lib/types.js";
import { REPORT_PHOTO_UNAVAILABLE_MESSAGE, toReportPhoto } from "../scans/get-scan-report-photo.js";

export type VendorLocationPhotoSources = {
  loadVendor: (vendorId: string) => Promise<VendorDoc | null>;
  download: (path: string) => Promise<Buffer>;
  /** Audit log of full-size views: only `vendorId` and `uid`. */
  logView: (entry: { vendorId: string; uid: string }) => void;
};

/**
 * The storefront photo of a vendor's on-site verification as a re-encoded data URI, or null without
 * one. `not-found` for an unknown vendor; `unavailable` when the stored object cannot be read.
 */
export async function vendorLocationPhotoFor(
  request: { vendorId: string; variant: "thumb" | "full" },
  uid: string,
  sources: VendorLocationPhotoSources,
): Promise<VendorLocationPhotoDto> {
  const vendor = await sources.loadVendor(request.vendorId);
  if (!vendor) throw new HttpsError("not-found", "Vendor not found.");
  const verification = isVerification(vendor.locationVerification) ? vendor.locationVerification : null;
  const path = verification?.photoPath;
  if (!path) return { photo: null };
  if (!isCiPhotoPathFor(request.vendorId, path)) throw new HttpsError("unavailable", REPORT_PHOTO_UNAVAILABLE_MESSAGE);
  let photo: string;
  try {
    photo = await toReportPhoto(await sources.download(path), request.variant);
  } catch (error) {
    logger.warn("getVendorLocationPhoto: photo not readable", {
      vendorId: request.vendorId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new HttpsError("unavailable", REPORT_PHOTO_UNAVAILABLE_MESSAGE);
  }
  if (request.variant === "full") sources.logView({ vendorId: request.vendorId, uid });
  return { photo };
}

/**
 * The storefront photo of a CI Location verification, for officers (portal). Never a Storage URL:
 * a re-encoded JPEG data URI without metadata (`thumb` ≤ 240 px, `full` ≤ 1600 px). Full views are logged.
 */
export const getVendorLocationPhoto = callable<{ vendorId: string; variant: "thumb" | "full" }, VendorLocationPhotoDto>(
  "getVendorLocationPhoto",
  async (request) => {
    const caller = await requireStaff(request.auth, ["officer"], loadOfficer);
    const input = parseVendorLocationPhotoRequest(request.data);
    return vendorLocationPhotoFor(input, caller.uid, {
      loadVendor: async (vendorId) => {
        const snap = await db().collection(COLLECTIONS.vendors).doc(vendorId).get();
        return snap.exists ? (snap.data() as VendorDoc) : null;
      },
      download: async (path) => (await getStorage().bucket().file(path).download())[0],
      logView: (entry) => logger.info("vendor location photo viewed", entry),
    });
  },
  { limits: { memory: "512MiB" } },
);
