/**
 * Request parsing for the Street Sweepers callables. Every parser rejects unknown keys and throws
 * `invalid-argument`; field problems carry `details.fieldErrors` with the same messages as the
 * portal's `src/utils/sweeper-forms.ts` / `validatePolygonDraft` (duplicated on purpose).
 */
import { HttpsError } from "firebase-functions/v2/https";
import { cleanText, isPlainObject, normalizeKey } from "../lib/validation.js";
import { polygonError, type Point, type PolygonKind } from "./geo.js";
import { isIsoDate, type IsoWeekday } from "./schedule.js";

/** Plain doc IDs (seed IDs like `d2-r01`, Firestore auto IDs). */
export const DOC_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Cleaner IDs: `CEB-SWP-2026-0001`. */
export const CLEANER_ID = /^CEB-SWP-\d{4}-\d{4}$/;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Letters (accented Latin included), spaces, and . , ' - (same rule as vendor names). */
const NAME_CHARS = /^[A-Za-zÀ-ÖØ-öø-ÿ .,'-]+$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

export const SWEEPER_MESSAGES = {
  nameRequired: "Enter the cleaner's full name",
  nameLength: "Name must be 2 to 80 characters",
  nameChars: "Use letters, spaces, and . , ' - only",
  nameDuplicate: "An active cleaner with this name already exists",
  districtNameRequired: "Enter the district name",
  districtNameLength: "District name must be 2 to 60 characters",
  districtNameDuplicate: "A district with this name already exists",
  routeNumber: "Route number must be a whole number from 1 to 99",
  routeNumberDuplicate: "This route number is already used in this district",
  labelLength: "Label must be 2 to 60 characters",
  streetLength: "Street must be 120 characters or fewer",
  daysRequired: "Choose at least one day",
  daysInvalid: "Days must be different weekdays from Monday to Sunday",
  startMinute: "Start time must be from 00:00 to 23:59",
  endMinute: "End time must be from 00:01 to 24:00",
  endAfterStart: "End time must be after the start time",
  dateFormat: "Enter a real date as YYYY-MM-DD",
  startPast: "Start date cannot be before today",
  endBeforeStart: "End date cannot be before the start date",
} as const;

export type FieldErrors = Record<string, string>;

export function invalidFields(fieldErrors: FieldErrors, message = "Some details are invalid."): HttpsError {
  return new HttpsError("invalid-argument", message, { fieldErrors });
}

function requireObject(data: unknown, allowed: readonly string[], shape: string): Record<string, unknown> {
  if (!isPlainObject(data)) throw new HttpsError("invalid-argument", `Expected ${shape}.`);
  const unknown = Object.keys(data).filter((k) => !allowed.includes(k));
  if (unknown.length > 0) throw new HttpsError("invalid-argument", `Unknown field: ${unknown.join(", ")}.`);
  return data;
}

function docId(value: unknown, field: string, pattern: RegExp = DOC_ID): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new HttpsError("invalid-argument", `${field} is not valid.`);
  return value;
}

/** The cleaner name rule (shared by create and update). */
export function cleanerNameError(raw: string): string | undefined {
  const name = cleanText(raw);
  if (!name) return SWEEPER_MESSAGES.nameRequired;
  if (name.length < 2 || name.length > 80) return SWEEPER_MESSAGES.nameLength;
  if (!NAME_CHARS.test(name)) return SWEEPER_MESSAGES.nameChars;
  return undefined;
}

export type CleanerInput = { fullName: string; fullNameKey: string };

function parseName(value: unknown): CleanerInput {
  const raw = typeof value === "string" ? value : "";
  const error = cleanerNameError(raw);
  if (error) throw invalidFields({ fullName: error });
  const fullName = cleanText(raw);
  return { fullName, fullNameKey: normalizeKey(fullName) };
}

export function parseCleanerInput(data: unknown): CleanerInput {
  const d = requireObject(data, ["fullName"], "{ fullName }");
  return parseName(d.fullName);
}

export function parseUpdateCleanerInput(data: unknown): CleanerInput & { cleanerId: string } {
  const d = requireObject(data, ["cleanerId", "fullName"], "{ cleanerId, fullName }");
  const cleanerId = docId(d.cleanerId, "cleanerId", CLEANER_ID);
  return { cleanerId, ...parseName(d.fullName) };
}

export function parseSetCleanerActiveInput(data: unknown): { cleanerId: string; active: boolean } {
  const d = requireObject(data, ["cleanerId", "active"], "{ cleanerId, active }");
  const cleanerId = docId(d.cleanerId, "cleanerId", CLEANER_ID);
  if (typeof d.active !== "boolean") throw new HttpsError("invalid-argument", "active must be true or false.");
  return { cleanerId, active: d.active };
}

/**
 * Reads `[{ lat, lng }]` from untrusted data. Returns the points (non-numbers become NaN so the
 * shape rule reports them) or null when the value is not an array of plain objects with exactly
 * `lat` and `lng`.
 */
function readPoints(value: unknown, max: number): Point[] | null {
  // Bounded work: far more points than any limit is rejected before reading them.
  if (!Array.isArray(value) || value.length > max * 2) return null;
  const points: Point[] = [];
  for (const raw of value) {
    if (!isPlainObject(raw) || Object.keys(raw).some((k) => k !== "lat" && k !== "lng")) return null;
    points.push({
      lat: typeof raw.lat === "number" ? raw.lat : Number.NaN,
      lng: typeof raw.lng === "number" ? raw.lng : Number.NaN,
    });
  }
  return points;
}

/** The polygon, or a field error message (the shape rules of `polygonError`). */
function parsePolygon(value: unknown, kind: PolygonKind): { points: Point[] } | { error: string } {
  const points = readPoints(value, kind === "route" ? 100 : 200);
  if (!points) return { error: "Draw the shape as a list of points." };
  const error = polygonError(points, kind);
  return error ? { error } : { points: points.map((p) => ({ lat: p.lat, lng: p.lng })) };
}

export type DistrictInput = { districtId: string | null; name: string; nameKey: string; outline: Point[] };

export function parseDistrictInput(data: unknown): DistrictInput {
  const d = requireObject(data, ["districtId", "name", "outline"], "{ districtId?, name, outline }");
  const districtId = d.districtId === undefined || d.districtId === null ? null : docId(d.districtId, "districtId");
  const errors: FieldErrors = {};
  const name = cleanText(typeof d.name === "string" ? d.name : "");
  if (!name) errors.name = SWEEPER_MESSAGES.districtNameRequired;
  else if (name.length < 2 || name.length > 60) errors.name = SWEEPER_MESSAGES.districtNameLength;
  const outline = parsePolygon(d.outline, "district");
  if ("error" in outline) errors.outline = outline.error;
  if (Object.keys(errors).length > 0 || "error" in outline) throw invalidFields(errors);
  return { districtId, name, nameKey: normalizeKey(name), outline: outline.points };
}

export type RouteInput = {
  routeId: string | null;
  districtId: string;
  number: number;
  label: string;
  street: string;
  polygon: Point[];
};

export function parseRouteInput(data: unknown): RouteInput {
  const d = requireObject(data, ["routeId", "districtId", "number", "label", "street", "polygon"], "{ routeId?, districtId, number, label, street, polygon }");
  const routeId = d.routeId === undefined || d.routeId === null ? null : docId(d.routeId, "routeId");
  const districtId = docId(d.districtId, "districtId");
  const errors: FieldErrors = {};
  const number = d.number;
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1 || number > 99) errors.number = SWEEPER_MESSAGES.routeNumber;
  const label = cleanText(typeof d.label === "string" ? d.label : "");
  if (label.length < 2 || label.length > 60) errors.label = SWEEPER_MESSAGES.labelLength;
  if (d.street !== undefined && typeof d.street !== "string") errors.street = SWEEPER_MESSAGES.streetLength;
  const street = cleanText(typeof d.street === "string" ? d.street : "");
  if (street.length > 120) errors.street = SWEEPER_MESSAGES.streetLength;
  const polygon = parsePolygon(d.polygon, "route");
  if ("error" in polygon) errors.polygon = polygon.error;
  if (Object.keys(errors).length > 0 || "error" in polygon) throw invalidFields(errors);
  return { routeId, districtId, number: number as number, label, street, polygon: polygon.points };
}

export type AssignmentInput = {
  cleanerId: string;
  routeId: string;
  daysOfWeek: IsoWeekday[];
  startMinute: number;
  endMinute: number;
  startDate: string;
  endDate: string | null;
};

/** Field errors of an assignment's schedule (`today` = Manila today). Same rules as the portal form. */
export function assignmentScheduleErrors(
  v: { daysOfWeek: unknown; startMinute: unknown; endMinute: unknown; startDate: unknown; endDate: unknown },
  today: string,
): FieldErrors {
  const m = SWEEPER_MESSAGES;
  const errors: FieldErrors = {};
  const days = v.daysOfWeek;
  if (!Array.isArray(days) || days.length === 0) errors.daysOfWeek = m.daysRequired;
  else if (!days.every((x) => Number.isInteger(x) && x >= 1 && x <= 7) || new Set(days).size !== days.length) {
    errors.daysOfWeek = m.daysInvalid;
  }
  const start = v.startMinute;
  const end = v.endMinute;
  const startOk = typeof start === "number" && Number.isInteger(start) && start >= 0 && start <= 1439;
  const endOk = typeof end === "number" && Number.isInteger(end) && end >= 1 && end <= 1440;
  if (!startOk) errors.startMinute = m.startMinute;
  if (!endOk) errors.endMinute = m.endMinute;
  if (startOk && endOk && (start as number) >= (end as number)) errors.endMinute = m.endAfterStart;
  const startDate = v.startDate;
  if (typeof startDate !== "string" || !isIsoDate(startDate)) errors.startDate = m.dateFormat;
  else if (startDate < today) errors.startDate = m.startPast;
  const endDate = v.endDate;
  if (endDate !== null && endDate !== undefined) {
    if (typeof endDate !== "string" || !isIsoDate(endDate)) errors.endDate = m.dateFormat;
    else if (typeof startDate === "string" && isIsoDate(startDate) && endDate < startDate) errors.endDate = m.endBeforeStart;
  }
  return errors;
}

export function parseAssignmentInput(data: unknown, today: string): AssignmentInput {
  const d = requireObject(
    data,
    ["cleanerId", "routeId", "daysOfWeek", "startMinute", "endMinute", "startDate", "endDate"],
    "{ cleanerId, routeId, daysOfWeek, startMinute, endMinute, startDate, endDate }",
  );
  const cleanerId = docId(d.cleanerId, "cleanerId", CLEANER_ID);
  const routeId = docId(d.routeId, "routeId");
  const errors = assignmentScheduleErrors(d as Parameters<typeof assignmentScheduleErrors>[0], today);
  if (Object.keys(errors).length > 0) throw invalidFields(errors);
  return {
    cleanerId,
    routeId,
    daysOfWeek: [...(d.daysOfWeek as IsoWeekday[])].sort((a, b) => a - b),
    startMinute: d.startMinute as number,
    endMinute: d.endMinute as number,
    startDate: d.startDate as string,
    endDate: (d.endDate as string | null | undefined) ?? null,
  };
}

export function parseEndAssignmentInput(data: unknown): { assignmentId: string } {
  const d = requireObject(data, ["assignmentId"], "{ assignmentId }");
  return { assignmentId: docId(d.assignmentId, "assignmentId") };
}

export type CheckInInput = {
  clientRequestId: string;
  routeId: string;
  location: { lat: number; lng: number; accuracyM: number };
  photo: { contentType: "image/jpeg"; data: string };
  capturedAt: string | null;
  /** The 1–5 work rating (sweeper-mobile-check-in M1); null when the caller sent none. */
  rating: number | null;
};

export const RATING_MESSAGE = "rating must be a whole number from 1 to 5.";

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** The `submitRouteCheckIn` request (mobile contract). Shape problems are app bugs: plain `invalid-argument`. */
export function parseCheckInInput(data: unknown): CheckInInput {
  const d = requireObject(
    data,
    ["clientRequestId", "routeId", "location", "photo", "capturedAt", "rating"],
    "{ clientRequestId, routeId, location, photo, capturedAt?, rating? }",
  );
  if (typeof d.clientRequestId !== "string" || !UUID_V4.test(d.clientRequestId)) {
    throw new HttpsError("invalid-argument", "clientRequestId must be a UUID v4.");
  }
  const routeId = docId(d.routeId, "routeId");
  const loc = d.location;
  if (!isPlainObject(loc) || Object.keys(loc).some((k) => !["lat", "lng", "accuracyM"].includes(k))) {
    throw new HttpsError("invalid-argument", "location must be { lat, lng, accuracyM }.");
  }
  const { lat, lng, accuracyM } = loc;
  if (!finite(lat) || lat < -90 || lat > 90 || !finite(lng) || lng < -180 || lng > 180) {
    throw new HttpsError("invalid-argument", "location lat/lng are not valid.");
  }
  if (!finite(accuracyM) || accuracyM <= 0 || accuracyM > 10_000) {
    throw new HttpsError("invalid-argument", "location.accuracyM must be more than 0 and at most 10000.");
  }
  const photo = d.photo;
  if (
    !isPlainObject(photo) ||
    photo.contentType !== "image/jpeg" ||
    typeof photo.data !== "string" ||
    Object.keys(photo).some((k) => k !== "contentType" && k !== "data")
  ) {
    throw new HttpsError("invalid-argument", 'photo must be { contentType: "image/jpeg", data: <base64> }.');
  }
  let capturedAt: string | null = null;
  if (d.capturedAt !== undefined && d.capturedAt !== null) {
    if (typeof d.capturedAt !== "string" || !ISO_INSTANT.test(d.capturedAt) || Number.isNaN(Date.parse(d.capturedAt))) {
      throw new HttpsError("invalid-argument", "capturedAt must be an ISO date-time.");
    }
    capturedAt = d.capturedAt;
  }
  // Optional on the wire for now (plan M1 / Q6): absent or null is stored as null.
  let rating: number | null = null;
  if (d.rating !== undefined && d.rating !== null) {
    const r = d.rating;
    if (typeof r !== "number" || !Number.isInteger(r) || r < 1 || r > 5) throw new HttpsError("invalid-argument", RATING_MESSAGE);
    rating = r;
  }
  return {
    clientRequestId: d.clientRequestId,
    routeId,
    location: { lat, lng, accuracyM },
    photo: { contentType: "image/jpeg", data: photo.data },
    capturedAt,
    rating,
  };
}
