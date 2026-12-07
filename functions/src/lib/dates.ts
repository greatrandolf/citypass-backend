/**
 * Calendar-date helpers. Dates are plain `YYYY-MM-DD` strings. "Today" is the calendar date in
 * Asia/Manila (UTC+8, no daylight saving), regardless of the server's time zone.
 * Mirrors `citypass-portal/src/utils/dates.ts` (kept as a copy: no cross-folder imports).
 */

export type IsoDateParts = { year: number; month: number; day: number };

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Parses a strict `YYYY-MM-DD` string. Returns null for bad format or impossible dates (e.g. 2026-02-30). */
export function parseIsoDate(value: string): IsoDateParts | null {
  const match = ISO_DATE.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || month < 1 || month > 12 || day < 1) return null;
  if (day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

/** The calendar date in Asia/Manila at instant `now`. */
export function manilaDate(now: Date): IsoDateParts {
  const shifted = new Date(now.getTime() + MANILA_OFFSET_MS);
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

function dayNumber(parts: IsoDateParts): number {
  return Math.round(Date.UTC(parts.year, parts.month - 1, parts.day) / 86_400_000);
}

/** Whole calendar days from `today` to `value`. Null if `value` is invalid. */
export function daysFrom(value: string, today: IsoDateParts): number | null {
  const target = parseIsoDate(value);
  if (!target) return null;
  return dayNumber(target) - dayNumber(today);
}

/** `YYYY-MM-DD` for the given parts. */
export function formatIsoDate(parts: IsoDateParts): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return `${pad(parts.year, 4)}-${pad(parts.month)}-${pad(parts.day)}`;
}

/** Same calendar day `years` later; Feb 29 becomes Feb 28 in a non-leap year. */
export function addYears(parts: IsoDateParts, years: number): IsoDateParts {
  const year = parts.year + years;
  return { year, month: parts.month, day: Math.min(parts.day, daysInMonth(year, parts.month)) };
}

/** Accreditation expiry for vendors imported at `now`: the Asia/Manila import date + 1 year. */
export function importExpiryDate(now: Date): string {
  return formatIsoDate(addYears(manilaDate(now), 1));
}
