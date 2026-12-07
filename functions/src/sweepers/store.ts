/** Street Sweepers Firestore shapes, DTO mappers and ID helpers (feature plan "Data model"). */
import type { Timestamp } from "firebase-admin/firestore";
import type { Point } from "./geo.js";
import type { IsoWeekday } from "./schedule.js";

export type CleanerStatus = "active" | "inactive";
export type AssignmentStatus = "active" | "ended";
export type EndedReason = "ended-by-staff" | "cleaner-deactivated";

/** `sweeperCleaners/{cleanerId}`: only what an assignment needs (plan D5, data minimisation). */
export type CleanerDoc = {
  id: string;
  fullName: string;
  fullNameKey: string;
  status: CleanerStatus;
  createdAt: Timestamp;
  createdBy: string;
  updatedAt: Timestamp;
  updatedBy: string;
  deactivatedAt: Timestamp | null;
  deactivatedBy: string | null;
  /** Bumped by every assignment write for this cleaner, so concurrent conflict checks serialize. */
  assignmentsVersion?: number;
};

export type Landmark = { name: string; lat: number; lng: number };

/** `sweeperDistricts/{districtId}` */
export type DistrictDoc = {
  id: string;
  name: string;
  nameKey: string;
  outline: Point[];
  landmarks: Landmark[];
  createdAt: Timestamp;
  createdBy: string;
  updatedAt: Timestamp;
  updatedBy: string;
};

export type LastCheckInDoc = {
  checkInId: string;
  assignmentId: string;
  cleanerId: string;
  occurrenceDate: string;
  occurrenceStart: Timestamp;
  occurrenceEnd: Timestamp;
  at: Timestamp;
  /** The work rating of that check-in (sweeper-mobile-check-in); absent on docs written before it. */
  rating?: number | null;
};

/** `sweeperRoutes/{routeId}` */
export type RouteDoc = {
  id: string;
  districtId: string;
  number: number;
  label: string;
  street: string;
  polygon: Point[];
  createdAt: Timestamp;
  createdBy: string;
  updatedAt: Timestamp;
  updatedBy: string;
  lastCheckIn: LastCheckInDoc | null;
  /** Bumped by every assignment write for this route, so concurrent conflict checks serialize. */
  assignmentsVersion?: number;
};

/** `sweeperAssignments/{assignmentId}` */
export type AssignmentDoc = {
  id: string;
  cleanerId: string;
  routeId: string;
  districtId: string;
  daysOfWeek: IsoWeekday[];
  startMinute: number;
  endMinute: number;
  timezone: "Asia/Manila";
  startDate: string;
  endDate: string | null;
  status: AssignmentStatus;
  endedReason: EndedReason | null;
  createdAt: Timestamp;
  createdBy: string;
  endedAt: Timestamp | null;
  endedBy: string | null;
};

/** `sweeperCheckIns/{checkInId}` (server-only: GPS fix and photo path). */
export type CheckInDoc = {
  id: string;
  routeId: string;
  districtId: string;
  assignmentId: string;
  cleanerId: string;
  occurrenceDate: string;
  occurrenceStart: Timestamp;
  occurrenceEnd: Timestamp;
  location: { lat: number; lng: number; accuracyM: number };
  photoPath: string;
  capturedAt: string | null;
  receivedAt: Timestamp;
  submittedBy: string;
  /** 1–5 work rating, or null when the caller sent none (sweeper-mobile-check-in M1). */
  rating: number | null;
};

const iso = (t: Timestamp | null | undefined): string | null => (t ? t.toDate().toISOString() : null);

export type CleanerDto = {
  id: string;
  fullName: string;
  status: CleanerStatus;
  createdAt: string | null;
  updatedAt: string | null;
  deactivatedAt: string | null;
};

export function toCleanerDto(c: CleanerDoc): CleanerDto {
  return {
    id: c.id,
    fullName: c.fullName,
    status: c.status,
    createdAt: iso(c.createdAt),
    updatedAt: iso(c.updatedAt),
    deactivatedAt: iso(c.deactivatedAt),
  };
}

export type DistrictDto = {
  id: string;
  name: string;
  outline: Point[];
  landmarks: Landmark[];
  createdAt: string | null;
  updatedAt: string | null;
};

export function toDistrictDto(d: DistrictDoc): DistrictDto {
  return {
    id: d.id,
    name: d.name,
    outline: d.outline.map((p) => ({ lat: p.lat, lng: p.lng })),
    landmarks: (d.landmarks ?? []).map((l) => ({ name: l.name, lat: l.lat, lng: l.lng })),
    createdAt: iso(d.createdAt),
    updatedAt: iso(d.updatedAt),
  };
}

export type LastCheckInDto = {
  checkInId: string;
  assignmentId: string;
  cleanerId: string;
  occurrenceDate: string;
  occurrenceStart: string;
  occurrenceEnd: string;
  at: string;
};

export type RouteDto = {
  id: string;
  districtId: string;
  number: number;
  label: string;
  street: string;
  polygon: Point[];
  lastCheckIn: LastCheckInDto | null;
  createdAt: string | null;
  updatedAt: string | null;
};

export function toRouteDto(r: RouteDoc): RouteDto {
  const c = r.lastCheckIn;
  return {
    id: r.id,
    districtId: r.districtId,
    number: r.number,
    label: r.label,
    street: r.street,
    polygon: r.polygon.map((p) => ({ lat: p.lat, lng: p.lng })),
    lastCheckIn: c
      ? {
          checkInId: c.checkInId,
          assignmentId: c.assignmentId,
          cleanerId: c.cleanerId,
          occurrenceDate: c.occurrenceDate,
          occurrenceStart: c.occurrenceStart.toDate().toISOString(),
          occurrenceEnd: c.occurrenceEnd.toDate().toISOString(),
          at: c.at.toDate().toISOString(),
        }
      : null,
    createdAt: iso(r.createdAt),
    updatedAt: iso(r.updatedAt),
  };
}

export type AssignmentDto = {
  id: string;
  cleanerId: string;
  routeId: string;
  districtId: string;
  daysOfWeek: IsoWeekday[];
  startMinute: number;
  endMinute: number;
  timezone: "Asia/Manila";
  startDate: string;
  endDate: string | null;
  status: AssignmentStatus;
  endedReason: EndedReason | null;
  createdAt: string | null;
  endedAt: string | null;
};

export function toAssignmentDto(a: AssignmentDoc): AssignmentDto {
  return {
    id: a.id,
    cleanerId: a.cleanerId,
    routeId: a.routeId,
    districtId: a.districtId,
    daysOfWeek: [...a.daysOfWeek],
    startMinute: a.startMinute,
    endMinute: a.endMinute,
    timezone: a.timezone,
    startDate: a.startDate,
    endDate: a.endDate,
    status: a.status,
    endedReason: a.endedReason,
    createdAt: iso(a.createdAt),
    endedAt: iso(a.endedAt),
  };
}

/** The `submitRouteCheckIn` response (mobile contract). */
export type CheckInDto = {
  checkInId: string;
  routeId: string;
  assignmentId: string;
  cleanerId: string;
  occurrence: { date: string; start: string; end: string };
  receivedAt: string;
  duplicate: boolean;
  /** The stored rating (a duplicate returns the stored value, never the retried one). */
  rating: number | null;
};

export function toCheckInDto(c: CheckInDoc, duplicate: boolean): CheckInDto {
  return {
    checkInId: c.id,
    routeId: c.routeId,
    assignmentId: c.assignmentId,
    cleanerId: c.cleanerId,
    occurrence: {
      date: c.occurrenceDate,
      start: c.occurrenceStart.toDate().toISOString(),
      end: c.occurrenceEnd.toDate().toISOString(),
    },
    receivedAt: c.receivedAt.toDate().toISOString(),
    duplicate,
    rating: c.rating ?? null,
  };
}

export const MAX_CLEANER_SEQUENCE = 9999;

/** `CEB-SWP-2026-0001` */
export function formatCleanerId(year: number, sequence: number): string {
  if (!Number.isInteger(sequence) || sequence < 1 || sequence > MAX_CLEANER_SEQUENCE) {
    throw new RangeError(`Cleaner sequence out of range: ${sequence}`);
  }
  return `CEB-SWP-${String(year).padStart(4, "0")}-${String(sequence).padStart(4, "0")}`;
}

/** Firestore doc ID of a per-year counter: `counterDocId('sweeper', 2026)` = `sweeper-2026`. */
export function counterDocId(prefix: string, year: number): string {
  return `${prefix}-${year}`;
}
