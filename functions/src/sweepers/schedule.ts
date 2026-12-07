/**
 * Pure shift-schedule math for Street Sweepers (feature plan D3, D7, D8, D9). Asia/Manila is a fixed
 * UTC+08:00 with no daylight saving, so every computation shifts the instant by a constant and uses
 * UTC getters only (never the process time zone). Mirrors `citypass-portal/src/utils/sweeper-schedule.ts`.
 */
import { pointInPolygon, type Point } from "./geo.js";

export const MANILA_OFFSET_MINUTES = 480;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** ISO weekday: 1 = Monday … 7 = Sunday. */
export type IsoWeekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;

/** The schedule fields of an assignment (doc or DTO). */
export type ScheduleAssignment = {
  id: string;
  status: "active" | "ended";
  daysOfWeek: readonly number[];
  startMinute: number;
  endMinute: number;
  /** Manila calendar date `YYYY-MM-DD`. */
  startDate: string;
  /** Inclusive; null = open-ended. */
  endDate: string | null;
};

export type Occurrence = { date: string; start: Date; end: Date };

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Days since 1970-01-01 of a `YYYY-MM-DD` date, or null when malformed or impossible. */
export function epochDay(date: string): number | null {
  const m = ISO_DATE.exec(date);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1) return null;
  const ms = Date.UTC(y, mo - 1, d);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  return Math.round(ms / DAY_MS);
}

export function isIsoDate(date: string): boolean {
  return epochDay(date) !== null;
}

function dateOfEpochDay(day: number): string {
  const d = new Date(day * DAY_MS);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

export function addDays(date: string, days: number): string {
  const day = epochDay(date);
  if (day === null) throw new RangeError(`Not a date: ${date}`);
  return dateOfEpochDay(day + days);
}

/** ISO weekday of a Manila calendar date. */
export function weekdayOf(date: string): IsoWeekday {
  const day = epochDay(date);
  if (day === null) throw new RangeError(`Not a date: ${date}`);
  // 1970-01-01 was a Thursday (ISO 4).
  return ((((day + 3) % 7) + 7) % 7) + 1 as IsoWeekday;
}

/** The Manila calendar date, ISO weekday and minute of the day at instant `now`. */
export function manilaParts(now: Date): { date: string; weekday: IsoWeekday; minute: number } {
  const shifted = now.getTime() + MANILA_OFFSET_MINUTES * MINUTE_MS;
  const day = Math.floor(shifted / DAY_MS);
  const date = dateOfEpochDay(day);
  return { date, weekday: weekdayOf(date), minute: Math.floor((shifted - day * DAY_MS) / MINUTE_MS) };
}

export function manilaToday(now: Date): string {
  return manilaParts(now).date;
}

/** The UTC instant of `minute` (0–1440) on Manila date `date`. */
export function manilaInstant(date: string, minute: number): Date {
  const day = epochDay(date);
  if (day === null) throw new RangeError(`Not a date: ${date}`);
  return new Date(day * DAY_MS + (minute - MANILA_OFFSET_MINUTES) * MINUTE_MS);
}

/** The occurrence of an active assignment on Manila date `date`, or null when it has none that day. */
export function occurrenceOn(a: ScheduleAssignment, date: string): Occurrence | null {
  if (a.status !== "active") return null;
  if (date < a.startDate) return null;
  if (a.endDate !== null && date > a.endDate) return null;
  if (!a.daysOfWeek.includes(weekdayOf(date))) return null;
  return { date, start: manilaInstant(date, a.startMinute), end: manilaInstant(date, a.endMinute) };
}

/**
 * The occurrence whose window `[start − earlyMinutes, end)` contains `now`, or null. Today's
 * occurrence is checked first (an in-progress occurrence wins over tomorrow's early window).
 * Overnight shifts do not exist (start < end on one date), so yesterday never matters.
 */
export function currentOccurrence(a: ScheduleAssignment, now: Date, earlyMinutes = 0): Occurrence | null {
  const today = manilaToday(now);
  const t = now.getTime();
  for (const date of [today, addDays(today, 1)]) {
    const occ = occurrenceOn(a, date);
    if (occ && occ.start.getTime() - earlyMinutes * MINUTE_MS <= t && t < occ.end.getTime()) return occ;
  }
  return null;
}

/**
 * Two active assignments conflict when their date ranges overlap, their weekdays intersect and
 * their minute ranges overlap (half-open `[start, end)`). Ended assignments never conflict.
 */
export function assignmentsConflict(a: ScheduleAssignment, b: ScheduleAssignment): boolean {
  if (a.status !== "active" || b.status !== "active") return false;
  const aEnd = a.endDate ?? "9999-12-31";
  const bEnd = b.endDate ?? "9999-12-31";
  if (a.startDate > bEnd || b.startDate > aEnd) return false;
  if (!a.daysOfWeek.some((d) => b.daysOfWeek.includes(d))) return false;
  return a.startMinute < b.endMinute && b.startMinute < a.endMinute;
}

export type CheckInDecision<A extends ScheduleAssignment> =
  | { ok: true; assignment: A; occurrence: Occurrence }
  | { ok: false; reason: "outside-route" | "no-active-shift" };

/**
 * Decides a check-in at `now`: the point must be inside the route polygon, then some active
 * assignment must have an occurrence whose check-in window (`earlyMinutes` before its start to its
 * end) contains `now`. An in-progress occurrence wins over an early window; then the earliest start.
 */
export function decideCheckIn<A extends ScheduleAssignment>(
  polygon: readonly Point[],
  assignments: readonly A[],
  point: Point,
  now: Date,
  earlyMinutes: number,
): CheckInDecision<A> {
  if (!pointInPolygon(point, polygon)) return { ok: false, reason: "outside-route" };
  const t = now.getTime();
  const candidates = assignments
    .map((assignment) => ({ assignment, occurrence: currentOccurrence(assignment, now, earlyMinutes) }))
    .filter((c): c is { assignment: A; occurrence: Occurrence } => c.occurrence !== null)
    .sort((x, y) => {
      const xIn = x.occurrence.start.getTime() <= t ? 0 : 1;
      const yIn = y.occurrence.start.getTime() <= t ? 0 : 1;
      return xIn - yIn || x.occurrence.start.getTime() - y.occurrence.start.getTime();
    });
  const best = candidates[0];
  return best ? { ok: true, ...best } : { ok: false, reason: "no-active-shift" };
}
