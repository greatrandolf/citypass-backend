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
  type VendorDto,
} from "../lib/types.js";
import {
  ASSOCIATION_CODE,
  cleanText,
  DUPLICATE_REASON,
  EXHAUSTED_REASON,
  isPlainObject,
  MAX_ASSOCIATION_NAME,
  normalizeAssociationCode,
  prepareImportRow,
  readVendorFields,
  type PreparedVendor,
} from "../lib/validation.js";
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
    if (!ASSOCIATION_CODE.test(code) || !name || name.length > MAX_ASSOCIATION_NAME) {
      throw new HttpsError(
        "invalid-argument",
        `associations[${index}] needs a code (letters/digits, max 20) and a name (1 to ${MAX_ASSOCIATION_NAME} characters).`,
      );
    }
    if (!byCode.has(code)) byCode.set(code, { code, name });
  });
  return [...byCode.values()];
}

/**
 * Validates the request shape and every row. Every vendor gets the same expiry: the import date +
 * 1 year (Asia/Manila). Pure; exported for unit tests.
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
    const outcome = prepareImportRow({ ...readVendorFields(raw), expiryDate }, today);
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

/** Creates missing `associations/{code}` docs and refreshes changed names. */
export async function upsertAssociations(firestore: Firestore, associations: readonly AssociationDto[]): Promise<void> {
  if (associations.length === 0) return;
  const refs = associations.map((a) => firestore.collection(COLLECTIONS.associations).doc(a.code));
  const snaps = await firestore.getAll(...refs);
  const batch = firestore.batch();
  let writes = 0;
  snaps.forEach((snap, i) => {
    const { code, name } = associations[i];
    if (!snap.exists) {
      batch.create(refs[i], { code, name, createdAt: FieldValue.serverTimestamp() });
      writes++;
    } else if (snap.get("name") !== name) {
      batch.update(refs[i], { name });
      writes++;
    }
  });
  if (writes > 0) await batch.commit();
}

export const importVendors = callable<ImportVendorsRequest, ImportResultDto>(
  "importVendors",
  async (request) => {
    const caller = await requireOfficer(request.auth, loadOfficer);
    const now = new Date();
    const { sourceName, associations, expiryDate, sheets, valid, skipped, warnings } = parseImportRequest(
      request.data,
      now,
    );
    const key = signingKey();
    await upsertAssociations(db(), associations);

    const created: VendorDto[] = [];
    const createdRefs = new Set<string>();
    for (let start = 0; start < valid.length; start += IMPORT_CHUNK_SIZE) {
      const chunk = valid.slice(start, start + IMPORT_CHUNK_SIZE);
      const outcomes = await issueVendors(
        db(),
        chunk.map((c) => ({ ...c.vendor, associationName: c.associationName })),
        { uid: caller.uid, source: "import", importName: sourceName, now, key },
      );
      outcomes.forEach((outcome, i) => {
        const { ref } = chunk[i];
        if (outcome.kind === "created") {
          created.push(toVendorDto(outcome.vendor));
          createdRefs.add(`${ref.sheet}\u0000${ref.row}`);
        } else {
          skipped.push(skippedFromOutcome(outcome, chunk[i], chunk));
        }
      });
    }
    // Warnings only matter for rows that were actually stored.
    const keptWarnings = warnings.filter((w) => createdRefs.has(`${w.sheet}\u0000${w.row}`));
    return {
      created,
      skipped: sortRefs(skipped, sheets),
      warnings: sortRefs(keptWarnings, sheets),
      associations,
      sourceName,
      expiryDate,
    };
  },
  { secrets: [QR_SIGNING_PRIVATE_KEY] },
);
