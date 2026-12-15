import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { requireOfficer } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { COLLECTIONS, IMPORT_CHUNK_SIZE, MAX_IMPORT_ROWS } from "../lib/config.js";
import { importExpiryDate, manilaDate } from "../lib/dates.js";
import { db, loadOfficer } from "../lib/firebase.js";
import { QR_SIGNING_PRIVATE_KEY, signingKey } from "../lib/secrets.js";
import {
  toVendorDto,
  type AssociationDto,
  type ImportResultDto,
  type RowRef,
  type RowWarning,
  type SkippedRow,
  type VendorDoc,
  type VendorDto,
} from "../lib/types.js";
import {
  cleanText,
  DUPLICATE_REASON,
  EXHAUSTED_REASON,
  isAssociationCode,
  isPlainObject,
  MAX_ASSOCIATION_NAME,
  normalizeAssociationCode,
  prepareImportRow,
  readVendorFields,
  type PreparedVendor,
} from "../lib/validation.js";
import { isBusyError } from "../lib/tx-retry.js";
import { issueVendors, type IssueOutcome } from "./store.js";

/** One spreadsheet row as sent by the portal (already normalized there; re-checked here). */
export type ImportRowRequest = RowRef & {
  associationCode: string;
  fullName: string;
  businessType: string;
  businessAddress: string;
  contactNumber: string | null;
  sex: "F" | "M" | null;
  birthDate: string | null;
  civilStatus: string | null;
  birthPlace: string | null;
  residentialAddress: string | null;
  registeredBarangay: string | null;
  /** Optional sheet columns; absent in older portal builds and files without them. */
  emergencyContactName?: string | null;
  emergencyContactAddress?: string | null;
  emergencyContactNumber?: string | null;
};

export type ImportVendorsRequest = {
  sourceName: string;
  /** From the sheet titles `(CODE) NAME`; upserted into `associations/{code}`. */
  associations: AssociationDto[];
  rows: ImportRowRequest[];
};

/** Most associations accepted in one import (the source file has one per sheet). */
export const MAX_IMPORT_ASSOCIATIONS = 50;
const MAX_SHEET_NAME = 100;

export const UNKNOWN_ASSOCIATION_REASON = "The row's association is not in this file";
/** Rows not reached before the import's shared contention deadline ran out. */
export const BUSY_REASON = "Many vendors were being registered at the same time. Import this row again";

/**
 * Contention budget shared by ALL chunks of one import call, measured from the start of the call.
 * Worst case: 120 s + one chunk attempt + one SDK backoff (<= 5.06 s, see `issueVendors`), so a
 * chunk attempt may take up to ~170 s before the 300 s timeout (`IMPORT_TIMEOUT_SECONDS`) is hit.
 */
export const IMPORT_BUDGET_MS = 120_000;
export const IMPORT_TIMEOUT_SECONDS = 300;

export type ValidRow = { ref: RowRef; vendor: PreparedVendor; associationName: string };

export type ParsedImport = {
  sourceName: string;
  associations: AssociationDto[];
  expiryDate: string;
  /** Sheet names in the order they first appear in `rows`. */
  sheets: string[];
  valid: ValidRow[];
  skipped: SkippedRow[];
  warnings: RowWarning[];
};

/** Orders row refs by sheet (in file order) then row number. */
export function sortRefs<T extends RowRef>(items: T[], sheets: readonly string[]): T[] {
  const order = new Map(sheets.map((s, i) => [s, i]));
  return items.sort((a, b) => (order.get(a.sheet) ?? 0) - (order.get(b.sheet) ?? 0) || a.row - b.row);
}

function readAssociations(raw: unknown): AssociationDto[] {
  if (!Array.isArray(raw) || raw.length > MAX_IMPORT_ASSOCIATIONS) {
    throw new HttpsError(
      "invalid-argument",
      `associations must be an array of at most ${MAX_IMPORT_ASSOCIATIONS} items.`,
    );
  }
  const byCode = new Map<string, AssociationDto>();
  raw.forEach((item: unknown, index: number) => {
    const code = isPlainObject(item) && typeof item.code === "string" ? normalizeAssociationCode(item.code) : "";
    const name = isPlainObject(item) && typeof item.name === "string" ? cleanText(item.name) : "";
    if (!isAssociationCode(code) || !name || name.length > MAX_ASSOCIATION_NAME) {
      throw new HttpsError(
        "invalid-argument",
        `associations[${index}] needs a code (letters/digits/inner dashes, max 20) and a name (1 to ${MAX_ASSOCIATION_NAME} characters).`,
      );
    }
    // A real name beats a code-only placeholder (name === code) sent for the same code.
    const known = byCode.get(code);
    if (!known || (known.name === code && name !== code)) byCode.set(code, { code, name });
  });
  return [...byCode.values()];
}

/**
 * Validates the request shape and every row. Every vendor gets the same expiry: the import date +
 * 1 year (Asia/Manila). Any `businessLocation` value in a row (valid, malformed or not a string) is
 * dropped silently, with no skip and no warning: the pin is set only with CI Location in the
 * inspector app, so imported vendors start with none (ci-location-live-view D3, AC7). Pure; exported
 * for unit tests.
 */
export function parseImportRequest(data: unknown, now: Date): ParsedImport {
  if (!isPlainObject(data)) throw new HttpsError("invalid-argument", "Import data is required.");
  const sourceName = typeof data.sourceName === "string" ? data.sourceName.trim() : "";
  if (!sourceName || sourceName.length > 255) {
    throw new HttpsError("invalid-argument", "sourceName must be 1 to 255 characters.");
  }
  if (!Array.isArray(data.rows)) throw new HttpsError("invalid-argument", "rows must be an array.");
  if (data.rows.length > MAX_IMPORT_ROWS) {
    throw new HttpsError("invalid-argument", `Import is limited to ${MAX_IMPORT_ROWS} rows.`, {
      maxRows: MAX_IMPORT_ROWS,
    });
  }
  const associations = readAssociations(data.associations);
  const names = new Map(associations.map((a) => [a.code, a.name]));

  const today = manilaDate(now);
  const expiryDate = importExpiryDate(now);
  const valid: ValidRow[] = [];
  const skipped: SkippedRow[] = [];
  const warnings: RowWarning[] = [];
  const sheets: string[] = [];
  data.rows.forEach((raw: unknown, index: number) => {
    const sheet = isPlainObject(raw) && typeof raw.sheet === "string" ? raw.sheet.trim() : "";
    if (
      !isPlainObject(raw) ||
      !Number.isInteger(raw.row) ||
      (raw.row as number) < 1 ||
      !sheet ||
      sheet.length > MAX_SHEET_NAME
    ) {
      throw new HttpsError(
        "invalid-argument",
        `rows[${index}] must be an object with a sheet name and a positive integer row.`,
      );
    }
    const ref: RowRef = { sheet, row: raw.row as number };
    if (!sheets.includes(sheet)) sheets.push(sheet);
    const outcome = prepareImportRow({ ...readVendorFields(raw), expiryDate, businessLocation: "" }, today);
    if (!outcome.ok) {
      skipped.push({ ...ref, reason: outcome.reason });
      return;
    }
    const associationName = names.get(outcome.vendor.associationCode);
    if (!associationName) {
      skipped.push({ ...ref, reason: UNKNOWN_ASSOCIATION_REASON });
      return;
    }
    outcome.warnings.forEach((message) => warnings.push({ ...ref, message }));
    valid.push({ ref, vendor: outcome.vendor, associationName });
  });
  return { sourceName, associations, expiryDate, sheets, valid, skipped, warnings };
}

/**
 * The skipped entry for a row that was not created: duplicates carry the row's name and what it
 * matched (an earlier row's ref is resolved through `chunk`). Pure; exported for unit tests.
 */
export function skippedFromOutcome(
  outcome: Exclude<IssueOutcome, { kind: "created" }>,
  row: ValidRow,
  chunk: readonly ValidRow[],
): SkippedRow {
  if (outcome.kind === "exhausted") return { ...row.ref, reason: EXHAUSTED_REASON };
  const earlier = outcome.matchIndex === undefined ? undefined : chunk[outcome.matchIndex];
  const duplicateOf =
    outcome.matchId !== null
      ? { id: outcome.matchId, fullName: outcome.matchName }
      : { id: null, fullName: outcome.matchName, ...(earlier ? earlier.ref : {}) };
  return { ...row.ref, reason: DUPLICATE_REASON, fullName: row.vendor.fullName, duplicateOf };
}

export type ChunkResult = { created: VendorDoc[]; createdRefs: Set<string>; skipped: SkippedRow[] };

/**
 * Issues `valid` in chunks of `chunkSize`, every chunk against the same `deadline`. When a chunk
 * fails busy (the shared deadline ran out), that chunk and all later rows are skipped with
 * `BUSY_REASON` and the rows already created are kept; if no chunk had committed yet the busy
 * error is rethrown. Other errors are rethrown. Exported for unit tests.
 */
export async function issueInChunks(
  valid: readonly ValidRow[],
  chunkSize: number,
  deadline: number,
  issueChunk: (chunk: readonly ValidRow[], deadline: number) => Promise<IssueOutcome[]>,
): Promise<ChunkResult> {
  const result: ChunkResult = { created: [], createdRefs: new Set(), skipped: [] };
  for (let start = 0; start < valid.length; start += chunkSize) {
    const chunk = valid.slice(start, start + chunkSize);
    let outcomes: IssueOutcome[];
    try {
      outcomes = await issueChunk(chunk, deadline);
    } catch (error) {
      if (!isBusyError(error) || start === 0) throw error;
      valid.slice(start).forEach((row) => result.skipped.push({ ...row.ref, reason: BUSY_REASON }));
      return result;
    }
    outcomes.forEach((outcome, i) => {
      const { ref } = chunk[i];
      if (outcome.kind === "created") {
        result.created.push(outcome.vendor);
        result.createdRefs.add(`${ref.sheet}\u0000${ref.row}`);
      } else {
        result.skipped.push(skippedFromOutcome(outcome, chunk[i], chunk));
      }
    });
  }
  return result;
}

/**
 * A code-only sheet title such as `(FFVA)` reaches the backend as `{ code, name: code }`: a
 * placeholder name, used only when the association does not exist yet.
 */
export function isPlaceholderName(association: AssociationDto): boolean {
  return association.name === association.code;
}

/**
 * Creates missing `associations/{code}` docs and refreshes changed names. A placeholder name
 * (`name === code`) never overwrites an existing name. Returns the effective (stored) name per code.
 */
export async function upsertAssociations(
  firestore: Firestore,
  associations: readonly AssociationDto[],
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (associations.length === 0) return names;
  const refs = associations.map((a) => firestore.collection(COLLECTIONS.associations).doc(a.code));
  const snaps = await firestore.getAll(...refs);
  const batch = firestore.batch();
  let writes = 0;
  snaps.forEach((snap, i) => {
    const association = associations[i];
    const { code, name } = association;
    const stored: unknown = snap.exists ? snap.get("name") : undefined;
    if (!snap.exists) {
      batch.create(refs[i], { code, name, createdAt: FieldValue.serverTimestamp() });
      writes++;
      names.set(code, name);
    } else if (isPlaceholderName(association) && typeof stored === "string" && stored.trim()) {
      names.set(code, stored);
    } else {
      if (stored !== name) {
        batch.update(refs[i], { name });
        writes++;
      }
      names.set(code, name);
    }
  });
  if (writes > 0) await batch.commit();
  return names;
}

export const importVendors = callable<ImportVendorsRequest, ImportResultDto>(
  "importVendors",
  async (request) => {
    // One contention deadline for the whole call (every chunk), counted from the start.
    const deadline = Date.now() + IMPORT_BUDGET_MS;
    const caller = await requireOfficer(request.auth, loadOfficer);
    const now = new Date();
    const { sourceName, associations, expiryDate, sheets, valid, skipped, warnings } = parseImportRequest(
      request.data,
      now,
    );
    const key = signingKey();
    const names = await upsertAssociations(db(), associations);
    const effective = associations.map((a) => ({ code: a.code, name: names.get(a.code) ?? a.name }));

    const issued = await issueInChunks(valid, IMPORT_CHUNK_SIZE, deadline, (chunk, chunkDeadline) =>
      issueVendors(
        db(),
        chunk.map((c) => ({
          ...c.vendor,
          associationName: names.get(c.vendor.associationCode) ?? c.associationName,
        })),
        { uid: caller.uid, source: "import", importName: sourceName, now, key, deadline: chunkDeadline },
      ),
    );
    const created: VendorDto[] = issued.created.map(toVendorDto);
    const createdRefs = issued.createdRefs;
    skipped.push(...issued.skipped);
    // Warnings only matter for rows that were actually stored.
    const keptWarnings = warnings.filter((w) => createdRefs.has(`${w.sheet}\u0000${w.row}`));
    return {
      created,
      skipped: sortRefs(skipped, sheets),
      warnings: sortRefs(keptWarnings, sheets),
      associations: effective,
      sourceName,
      expiryDate,
    };
  },
  { secrets: [QR_SIGNING_PRIVATE_KEY], limits: { timeoutSeconds: IMPORT_TIMEOUT_SECONDS } },
);
