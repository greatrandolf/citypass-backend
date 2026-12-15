/**
 * Pure request parsers and rules for the inspector reports log (inspector-reports-log): the optional
 * note and location of a report, the Manila date range of `listScanReports`, and the investigation
 * transitions of `updateScanReport`. No Firestore, so everything here is unit tested.
 */
import { HttpsError } from "firebase-functions/v2/https";
import {
  INVESTIGATION_NOTE_MAX,
  REPORT_LOCATION_ACCURACY_MAX_M,
  REPORT_NOTE_MAX,
  REPORT_RANGE_MAX_DAYS,
} from "../lib/config.js";
import { parseIsoDate, type IsoDateParts } from "../lib/dates.js";
import type { InvestigationStatus, ReportLocation, ScanAction } from "../lib/types.js";
import { isPlainObject } from "../lib/validation.js";

export const REPORT_INPUT_MESSAGES = {
  noteType: "reportNote must be text.",
  noteLength: `reportNote must be ${REPORT_NOTE_MAX} characters or fewer.`,
  noteAction: "reportNote is only allowed with action reported.",
  locationShape: "reportLocation must be { lat, lng, accuracyM }.",
  locationRange: "reportLocation is out of range.",
  locationAction: "reportLocation is only allowed with action reported.",
  rangeShape: "Expected { from, to } as YYYY-MM-DD dates.",
  rangeOrder: "from must be on or before to.",
  rangeLength: `The range can be at most ${REPORT_RANGE_MAX_DAYS} days.`,
  scanId: "scanId is not valid.",
  variant: "variant must be thumb or full.",
  updateShape: "Expected { scanId, status?, note? }.",
  updateStatus: "status must be one of: new, investigating, resolved.",
  updateNoteType: "note must be text.",
  updateNoteLength: `The note must be ${INVESTIGATION_NOTE_MAX} characters or fewer.`,
  updateNothing: "Choose a new status or add a note.",
  updateResolveNote: "Add a note to resolve this report.",
  updateTransition: "This report cannot move to that status.",
} as const;

const SCAN_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;

export const INVESTIGATION_STATUSES: readonly InvestigationStatus[] = ["new", "investigating", "resolved"];

/** Allowed investigation status changes (D4). */
const TRANSITIONS: Record<InvestigationStatus, readonly InvestigationStatus[]> = {
  new: ["investigating", "resolved"],
  investigating: ["resolved"],
  resolved: ["investigating"],
};

const invalid = (message: string) => new HttpsError("invalid-argument", message);

export function isInvestigationStatus(value: unknown): value is InvestigationStatus {
  return typeof value === "string" && (INVESTIGATION_STATUSES as readonly string[]).includes(value);
}

/** A Firestore document ID without path separators, or throws `invalid-argument`. */
export function parseScanId(value: unknown): string {
  if (typeof value !== "string" || !SCAN_ID.test(value)) throw invalid(REPORT_INPUT_MESSAGES.scanId);
  return value;
}

/** Rounds to `decimals` places (avoids `-0`). */
function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return rounded === 0 ? 0 : rounded;
}

/** Parses the optional `reportLocation` (D9): finite lat/lng in range, accuracy 0–5000 m or null. */
export function parseReportLocation(value: unknown): ReportLocation {
  if (!isPlainObject(value) || Object.keys(value).some((key) => key !== "lat" && key !== "lng" && key !== "accuracyM")) {
    throw invalid(REPORT_INPUT_MESSAGES.locationShape);
  }
  const { lat, lng } = value;
  const accuracyM = value.accuracyM === undefined ? null : value.accuracyM;
  if (typeof lat !== "number" || typeof lng !== "number" || (accuracyM !== null && typeof accuracyM !== "number")) {
    throw invalid(REPORT_INPUT_MESSAGES.locationShape);
  }
  const finite = Number.isFinite(lat) && Number.isFinite(lng) && (accuracyM === null || Number.isFinite(accuracyM));
  if (
    !finite ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180 ||
    (accuracyM !== null && (accuracyM < 0 || accuracyM > REPORT_LOCATION_ACCURACY_MAX_M))
  ) {
    throw invalid(REPORT_INPUT_MESSAGES.locationRange);
  }
  return { lat: round(lat, 5), lng: round(lng, 5), accuracyM: accuracyM === null ? null : round(accuracyM, 1) };
}

export type ReportExtras = { reportNote?: string; reportLocation?: ReportLocation };

/**
 * The optional note (D8) and location (D9) of a `recordScanAction` request. Both are only allowed
 * with `action: 'reported'`. A blank note is dropped; a note over 500 characters (after trimming) is
 * `invalid-argument`.
 */
export function parseReportExtras(data: Record<string, unknown>, action: ScanAction): ReportExtras {
  const extras: ReportExtras = {};
  const { reportNote, reportLocation } = data;
  if (reportNote !== undefined) {
    if (typeof reportNote !== "string") throw invalid(REPORT_INPUT_MESSAGES.noteType);
    if (action !== "reported") throw invalid(REPORT_INPUT_MESSAGES.noteAction);
    const note = reportNote.trim();
    if (note.length > REPORT_NOTE_MAX) throw invalid(REPORT_INPUT_MESSAGES.noteLength);
    if (note) extras.reportNote = note;
  }
  if (reportLocation !== undefined) {
    const location = parseReportLocation(reportLocation);
    if (action !== "reported") throw invalid(REPORT_INPUT_MESSAGES.locationAction);
    extras.reportLocation = location;
  }
  return extras;
}

function dayNumber(parts: IsoDateParts): number {
  return Math.round(Date.UTC(parts.year, parts.month - 1, parts.day) / DAY_MS);
}

export type ReportRange = { from: string; to: string; start: Date; end: Date };

/**
 * `{ from, to }` (Manila calendar dates, both included) as the instants `[start, end)`: `from`
 * 00:00 +08:00 to the day after `to` 00:00 +08:00. At most 31 days, `from <= to`.
 */
export function parseReportRange(data: unknown): ReportRange {
  if (!isPlainObject(data) || typeof data.from !== "string" || typeof data.to !== "string") {
    throw invalid(REPORT_INPUT_MESSAGES.rangeShape);
  }
  const from = parseIsoDate(data.from);
  const to = parseIsoDate(data.to);
  if (!from || !to || data.from.trim() !== data.from || data.to.trim() !== data.to) {
    throw invalid(REPORT_INPUT_MESSAGES.rangeShape);
  }
  const days = dayNumber(to) - dayNumber(from);
  if (days < 0) throw invalid(REPORT_INPUT_MESSAGES.rangeOrder);
  if (days > REPORT_RANGE_MAX_DAYS - 1) throw invalid(REPORT_INPUT_MESSAGES.rangeLength);
  const start = new Date(dayNumber(from) * DAY_MS - MANILA_OFFSET_MS);
  const end = new Date((dayNumber(to) + 1) * DAY_MS - MANILA_OFFSET_MS);
  return { from: data.from, to: data.to, start, end };
}

/** `{ scanId }`. */
export function parseScanReportRequest(data: unknown): { scanId: string } {
  if (!isPlainObject(data)) throw invalid(REPORT_INPUT_MESSAGES.scanId);
  return { scanId: parseScanId(data.scanId) };
}

export type PhotoVariant = "thumb" | "full";

/** `{ scanId, variant: 'thumb' | 'full' }`. */
export function parseReportPhotoRequest(data: unknown): { scanId: string; variant: PhotoVariant } {
  if (!isPlainObject(data)) throw invalid(REPORT_INPUT_MESSAGES.scanId);
  const scanId = parseScanId(data.scanId);
  if (data.variant !== "thumb" && data.variant !== "full") throw invalid(REPORT_INPUT_MESSAGES.variant);
  return { scanId, variant: data.variant };
}

export type UpdateScanReportRequest = { scanId: string; status?: InvestigationStatus; note?: string };

/** `{ scanId, status?, note? }`: the note is trimmed (blank = none), at most 1000 characters. */
export function parseUpdateScanReportRequest(data: unknown): UpdateScanReportRequest {
  if (!isPlainObject(data)) throw invalid(REPORT_INPUT_MESSAGES.updateShape);
  const scanId = parseScanId(data.scanId);
  const request: UpdateScanReportRequest = { scanId };
  if (data.status !== undefined) {
    if (!isInvestigationStatus(data.status)) throw invalid(REPORT_INPUT_MESSAGES.updateStatus);
    request.status = data.status;
  }
  if (data.note !== undefined) {
    if (typeof data.note !== "string") throw invalid(REPORT_INPUT_MESSAGES.updateNoteType);
    const note = data.note.trim();
    if (note.length > INVESTIGATION_NOTE_MAX) throw invalid(REPORT_INPUT_MESSAGES.updateNoteLength);
    if (note) request.note = note;
  }
  if (request.status === undefined && request.note === undefined) throw invalid(REPORT_INPUT_MESSAGES.updateNothing);
  return request;
}

/** What one `updateScanReport` call appends: a status change (`from`/`to` set) or a note-only entry. */
export type InvestigationChange = { from: InvestigationStatus | null; to: InvestigationStatus | null; text: string };

/**
 * Applies D4 to the current status: new → investigating | resolved, investigating → resolved,
 * resolved → investigating. Resolving needs a note. The same status (or none) with a note is a
 * note-only entry; without a note it is `invalid-argument`.
 */
export function planInvestigationChange(current: InvestigationStatus, request: Pick<UpdateScanReportRequest, "status" | "note">): InvestigationChange {
  const text = request.note ?? "";
  const target = request.status;
  if (target === undefined || target === current) {
    if (!text) throw invalid(REPORT_INPUT_MESSAGES.updateNothing);
    return { from: null, to: null, text };
  }
  if (!TRANSITIONS[current].includes(target)) throw invalid(REPORT_INPUT_MESSAGES.updateTransition);
  if (target === "resolved" && !text) throw invalid(REPORT_INPUT_MESSAGES.updateResolveNote);
  return { from: current, to: target, text };
}
