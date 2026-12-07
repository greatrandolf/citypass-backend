import { randomUUID } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { requireStaff } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { COLLECTIONS, REPORT_PHOTO_MAX_BYTES, reportPhotoPath } from "../lib/config.js";
import { db, loadOfficer } from "../lib/firebase.js";
import type { PassStatus, ScanAction, ScanActionDto, ScanDoc } from "../lib/types.js";
import { isPlainObject } from "../lib/validation.js";

/** The photo of the ID card sent with a `reported` action (scan-report-photo, Amendment A1). */
export type ReportPhotoInput = { contentType: "image/jpeg"; /** Base64 (standard alphabet, padded). */ data: string };

export type RecordScanActionRequest = { scanId: string; action: ScanAction; reportPhoto?: ReportPhotoInput };

export const SCAN_ACTIONS: readonly ScanAction[] = ["inspected", "renewal-flagged", "reported"];

/** Which scan results each follow-up applies to. */
const ACTION_STATUSES: Record<ScanAction, readonly PassStatus[]> = {
  inspected: ["valid"],
  "renewal-flagged": ["expired"],
  reported: ["not-registered", "tampered", "mismatch", "revoked", "id-mismatch"],
};

export const SCAN_ACTION_MESSAGES = {
  alreadyRecorded: "Already recorded.",
  wrongStatus: "This action does not apply to this scan result.",
  notOwner: "Only the person who made this scan can record its follow-up.",
  notFound: "Scan not found.",
  photoShape: "reportPhoto must be { contentType: \"image/jpeg\", data: <base64> }.",
  photoAction: "reportPhoto is only allowed with action reported.",
  photoInvalid: "The report photo is not a JPEG of at most 2 MB.",
  photoSave: "The report photo could not be saved. Please try again.",
} as const;

/** `details.reason` of the `failed-precondition` thrown for a photo that is not a usable JPEG. */
export const REPORT_PHOTO_INVALID_REASON = "report-photo-invalid";

/** Longest base64 text that can decode to at most `REPORT_PHOTO_MAX_BYTES`. */
const MAX_BASE64_LENGTH = Math.ceil(REPORT_PHOTO_MAX_BYTES / 3) * 4;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export function isScanAction(value: unknown): value is ScanAction {
  return typeof value === "string" && (SCAN_ACTIONS as readonly string[]).includes(value);
}

/** True when `action` is the follow-up for a scan with `status`. */
export function actionFitsStatus(action: ScanAction, status: PassStatus): boolean {
  return ACTION_STATUSES[action].includes(status);
}

/** Validates the request shape, or throws `invalid-argument`. */
export function parseRecordScanActionRequest(data: unknown): RecordScanActionRequest {
  if (!isPlainObject(data)) throw new HttpsError("invalid-argument", "Expected { scanId, action }.");
  const { scanId, action } = data;
  // Firestore auto IDs are 20 characters; allow any plain doc ID without path separators.
  if (typeof scanId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(scanId)) {
    throw new HttpsError("invalid-argument", "scanId is not valid.");
  }
  if (!isScanAction(action)) {
    throw new HttpsError("invalid-argument", `action must be one of: ${SCAN_ACTIONS.join(", ")}.`);
  }
  const { reportPhoto } = data;
  if (reportPhoto === undefined) return { scanId, action };
  if (
    !isPlainObject(reportPhoto) ||
    reportPhoto.contentType !== "image/jpeg" ||
    typeof reportPhoto.data !== "string" ||
    Object.keys(reportPhoto).some((key) => key !== "contentType" && key !== "data")
  ) {
    throw new HttpsError("invalid-argument", SCAN_ACTION_MESSAGES.photoShape);
  }
  if (action !== "reported") throw new HttpsError("invalid-argument", SCAN_ACTION_MESSAGES.photoAction);
  return { scanId, action, reportPhoto: { contentType: "image/jpeg", data: reportPhoto.data } };
}

/**
 * Decodes the report photo, or throws `failed-precondition` with `details.reason =
 * "report-photo-invalid"`: strict, padded base64; 1 byte to `REPORT_PHOTO_MAX_BYTES` decoded; JPEG
 * magic bytes `FF D8 FF`. The length is checked before decoding (bounded work). Pure.
 */
export function decodeReportPhoto(data: string): Buffer {
  const invalid = () =>
    new HttpsError("failed-precondition", SCAN_ACTION_MESSAGES.photoInvalid, { reason: REPORT_PHOTO_INVALID_REASON });
  if (data.length === 0 || data.length > MAX_BASE64_LENGTH || data.length % 4 !== 0 || !BASE64.test(data)) throw invalid();
  const bytes = Buffer.from(data, "base64");
  if (bytes.length === 0 || bytes.length > REPORT_PHOTO_MAX_BYTES) throw invalid();
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw invalid();
  return bytes;
}

/**
 * Checks whether `uid` may record `action` on `scan` (null = missing doc). Throws `not-found`,
 * `permission-denied` (not the scanner), `failed-precondition` (already recorded, or the action
 * does not fit the status). Pure, so it is unit tested without Firestore.
 */
export function assertCanRecord(scan: Pick<ScanDoc, "status" | "scannedBy" | "action"> | null, uid: string, action: ScanAction): void {
  if (!scan) throw new HttpsError("not-found", SCAN_ACTION_MESSAGES.notFound);
  if (scan.scannedBy !== uid) throw new HttpsError("permission-denied", SCAN_ACTION_MESSAGES.notOwner);
  if (scan.action) throw new HttpsError("failed-precondition", SCAN_ACTION_MESSAGES.alreadyRecorded);
  if (!actionFitsStatus(action, scan.status)) throw new HttpsError("failed-precondition", SCAN_ACTION_MESSAGES.wrongStatus);
}

/** Deletes this request's photo after its transaction failed (never linked). Best effort; never throws. */
async function deleteUnlinkedPhoto(scanId: string, path: string): Promise<void> {
  try {
    await getStorage().bucket().file(path).delete({ ignoreNotFound: true });
  } catch (error) {
    logger.warn("recordScanAction: unlinked report photo not deleted", { scanId, error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Records the scanner's follow-up on a scan: `inspected` (valid), `renewal-flagged` (expired) or
 * `reported` (any red status). Officers or inspectors, on their own scans only, at most once.
 *
 * A `reported` action may carry the captured photo of the ID card (`reportPhoto`, base64 JPEG).
 * Order: the scan is read and `assertCanRecord` runs first (fail fast; nothing about the photo is
 * checked for someone else's scan), then the photo is validated and written with the Admin SDK to
 * this request's own object `scan-reports/{scanId}/{requestId}.jpg` (clients can never write there:
 * storage.rules), then the transaction checks again and sets the action plus `reportPhotoPath`.
 * When the transaction fails (e.g. a concurrent report won), this request's object is deleted, so
 * the linked photo is always the winner's and no orphan is left. A failed write leaves the scan
 * unreported, so the app can retry. Calls without `reportPhoto` behave as before.
 */
export const recordScanAction = callable<RecordScanActionRequest, ScanActionDto>("recordScanAction", async (request) => {
  const caller = await requireStaff(request.auth, ["officer", "inspector"], loadOfficer);
  const { scanId, action, reportPhoto } = parseRecordScanActionRequest(request.data);
  const ref = db().collection(COLLECTIONS.scans).doc(scanId);

  let photoPath: string | null = null;
  if (reportPhoto) {
    const snap = await ref.get();
    assertCanRecord(snap.exists ? (snap.data() as ScanDoc) : null, caller.uid, action);
    const bytes = decodeReportPhoto(reportPhoto.data);
    photoPath = reportPhotoPath(scanId, randomUUID());
    try {
      await getStorage()
        .bucket()
        .file(photoPath)
        .save(bytes, {
          resumable: false,
          contentType: "image/jpeg",
          metadata: { cacheControl: "private, max-age=0", metadata: { scanId, uploadedBy: caller.uid } },
        });
    } catch (error) {
      logger.error("recordScanAction: report photo write failed", { scanId, error: error instanceof Error ? error.message : String(error) });
      throw new HttpsError("unavailable", SCAN_ACTION_MESSAGES.photoSave);
    }
  }

  const actionAt = Timestamp.now();
  try {
    await db().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      assertCanRecord(snap.exists ? (snap.data() as ScanDoc) : null, caller.uid, action);
      tx.update(ref, { action, actionBy: caller.uid, actionAt, ...(photoPath ? { reportPhotoPath: photoPath } : {}) });
    });
  } catch (error) {
    if (photoPath) await deleteUnlinkedPhoto(scanId, photoPath);
    throw error;
  }
  return { scanId, action, actionAt: actionAt.toDate().toISOString(), ...(photoPath ? { reportPhoto: true } : {}) };
});
