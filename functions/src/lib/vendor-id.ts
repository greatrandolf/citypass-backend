/** Vendor IDs look like `CEB-VND-2026-0418`: a year and a 4-digit sequence that restarts each year. */

export const VENDOR_ID_PATTERN = /^CEB-VND-(\d{4})-(\d{4})$/;
export const MAX_VENDOR_SEQUENCE = 9999;

export type VendorIdParts = { year: number; sequence: number };

export function formatVendorId(year: number, sequence: number): string {
  if (!Number.isInteger(sequence) || sequence < 1 || sequence > MAX_VENDOR_SEQUENCE) {
    throw new RangeError(`Vendor sequence out of range: ${sequence}`);
  }
  return `CEB-VND-${String(year).padStart(4, "0")}-${String(sequence).padStart(4, "0")}`;
}

export function parseVendorId(id: string): VendorIdParts | null {
  const match = VENDOR_ID_PATTERN.exec(id);
  if (!match) return null;
  const sequence = Number(match[2]);
  if (sequence < 1) return null;
  return { year: Number(match[1]), sequence };
}

export function isVendorId(id: unknown): id is string {
  return typeof id === "string" && parseVendorId(id) !== null;
}

/** Firestore doc ID of the per-year sequence counter. */
export function counterDocId(year: number): string {
  return `vendor-${year}`;
}

/**
 * The next `count` IDs after `last` for `year`. Returns fewer than `count` IDs when the
 * sequence runs past 9999 (the caller reports those rows as exhausted).
 */
export function allocateIds(year: number, last: number, count: number): string[] {
  const ids: string[] = [];
  for (let seq = last + 1; seq <= MAX_VENDOR_SEQUENCE && ids.length < count; seq++) {
    ids.push(formatVendorId(year, seq));
  }
  return ids;
}

/** The ID the next issued vendor would get, or null when the year's sequence is exhausted. */
export function peekId(year: number, last: number): string | null {
  return last >= MAX_VENDOR_SEQUENCE ? null : formatVendorId(year, last + 1);
}
