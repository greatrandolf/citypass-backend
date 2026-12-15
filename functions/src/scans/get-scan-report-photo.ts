import { getStorage } from "firebase-admin/storage";
import { HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { requireStaff } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { COLLECTIONS, REPORT_FULL_PX, REPORT_THUMB_PX, SCAN_REPORT_PREFIX } from "../lib/config.js";
import { db, loadOfficer } from "../lib/firebase.js";
import type { ScanDoc, ScanReportPhotoDto } from "../lib/types.js";
import { REPORT_NOT_FOUND_MESSAGE } from "./get-scan-report.js";
import { parseReportPhotoRequest, type PhotoVariant } from "./report-input.js";
import { isReport } from "./report-store.js";

export const REPORT_PHOTO_UNAVAILABLE_MESSAGE = "The photo could not be loaded.";

/** Refuse to decode larger images: a small file can unpack to more memory than the instance has. */
const MAX_INPUT_PIXELS = 70_000_000;

export const VARIANT_PX: Record<PhotoVariant, number> = { thumb: REPORT_THUMB_PX, full: REPORT_FULL_PX };

/**
 * Re-encodes a stored report photo for the portal (D3): upright, at most `VARIANT_PX[variant]` on its
 * long edge, JPEG with no metadata (sharp drops EXIF/XMP unless asked to keep it), as a data URI.
 */
export async function toReportPhoto(original: Buffer, variant: PhotoVariant): Promise<string> {
  // Loaded on first use: every function shares this bundle, and only a few need the native library.
  const { default: sharp } = await import("sharp");
  const px = VARIANT_PX[variant];
  const jpeg = await sharp(original, { failOn: "error", limitInputPixels: MAX_INPUT_PIXELS })
    .autoOrient()
    .resize({ width: px, height: px, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "white" })
    .jpeg({ quality: variant === "thumb" ? 70 : 85 })
    .toBuffer();
  return `data:image/jpeg;base64,${jpeg.toString("base64")}`;
}

/** True when `path` is one of this scan's report objects (`scan-reports/{scanId}/<file>.jpg`). */
export function isReportPhotoPathFor(scanId: string, path: string): boolean {
  const prefix = `${SCAN_REPORT_PREFIX}/${scanId}/`;
  return path.startsWith(prefix) && /^[A-Za-z0-9_-]+\.jpg$/.test(path.slice(prefix.length));
}

export type ReportPhotoSources = {
  loadScan: (scanId: string) => Promise<ScanDoc | null>;
  download: (path: string) => Promise<Buffer>;
  /** Audit log of full-size views: only `scanId` and `uid`, never image data or coordinates. */
  logView: (entry: { scanId: string; uid: string }) => void;
};

/**
 * The photo of a report as a data URI, or null when the report has none. `not-found` for a missing
 * or unreported scan; `unavailable` when the stored object cannot be read or decoded.
 */
export async function reportPhotoFor(
  request: { scanId: string; variant: PhotoVariant },
  uid: string,
  sources: ReportPhotoSources,
): Promise<ScanReportPhotoDto> {
  const scan = await sources.loadScan(request.scanId);
  if (!isReport(scan)) throw new HttpsError("not-found", REPORT_NOT_FOUND_MESSAGE);
  const path = scan.reportPhotoPath;
  if (!path) return { photo: null };
  if (!isReportPhotoPathFor(request.scanId, path)) throw new HttpsError("unavailable", REPORT_PHOTO_UNAVAILABLE_MESSAGE);
  let photo: string;
  try {
    photo = await toReportPhoto(await sources.download(path), request.variant);
  } catch (error) {
    logger.warn("getScanReportPhoto: photo not readable", {
      scanId: request.scanId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new HttpsError("unavailable", REPORT_PHOTO_UNAVAILABLE_MESSAGE);
  }
  if (request.variant === "full") sources.logView({ scanId: request.scanId, uid });
  return { photo };
}

/**
 * The ID-card photo of a report for officers (D3): never a Storage URL, always a re-encoded data URI
 * (`thumb` at most 240 px, `full` at most 1600 px, no metadata). Full views are audit-logged.
 */
export const getScanReportPhoto = callable<{ scanId: string; variant: PhotoVariant }, ScanReportPhotoDto>(
  "getScanReportPhoto",
  async (request) => {
    const caller = await requireStaff(request.auth, ["officer"], loadOfficer);
    const input = parseReportPhotoRequest(request.data);
    return reportPhotoFor(input, caller.uid, {
      loadScan: async (scanId) => {
        const snap = await db().collection(COLLECTIONS.scans).doc(scanId).get();
        return snap.exists ? (snap.data() as ScanDoc) : null;
      },
      download: async (path) => (await getStorage().bucket().file(path).download())[0],
      logView: (entry) => logger.info("scan report photo viewed", entry),
    });
  },
  { limits: { memory: "512MiB" } },
);
