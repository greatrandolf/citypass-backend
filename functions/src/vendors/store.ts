/** Transactional vendor issuance shared by `issueVendor` and `importVendors`. */
import { Timestamp, type Firestore, type Transaction } from "firebase-admin/firestore";
import { COLLECTIONS } from "../lib/config.js";
import { manilaDate } from "../lib/dates.js";
import { signQrToken, type QrSigningKey } from "../lib/qr-token.js";
import { runWithContention } from "../lib/tx-retry.js";
import type { CounterDoc, VendorDoc, VendorSource } from "../lib/types.js";
import { isDuplicateOf, type DuplicateFields, type PreparedVendor } from "../lib/validation.js";
import { allocateIds, counterDocId, formatVendorId, MAX_VENDOR_SEQUENCE, parseVendorId } from "../lib/vendor-id.js";

export type IssueOutcome =
  | { kind: "created"; vendor: VendorDoc }
  | {
      kind: "duplicate";
      /** ID of the stored vendor this row matched, or null when it matched an earlier row in this call. */
      matchId: string | null;
      /** Name of the matched vendor (stored) or earlier row. */
      matchName: string;
      /** Index in `rows` of the earlier row this one matched (only when `matchId` is null). */
      matchIndex?: number;
    }
  | { kind: "exhausted" };

/** A validated vendor plus its association's display name (denormalized onto the doc). */
export type IssuableVendor = PreparedVendor & { associationName: string };

/**
 * Firestore SDK attempts per transaction run. Its largest single backoff (before attempt 5) is
 * 1 s x 1.5^3 = 3.375 s base, at most 5.06 s with +/-50% jitter (`maxSdkBackoffMs`).
 */
export const ISSUE_MAX_ATTEMPTS = 5;
/** Time allowed for contention retries on one `issueVendor` call before it fails with `aborted` (busy). */
export const ISSUE_BUDGET_MS = 20_000;

/** Same-name vendors in one association read per row for the duplicate check. */
const DUPLICATE_CANDIDATES = 50;

export type IssueOptions = {
  uid: string;
  source: VendorSource;
  importName?: string;
  now: Date;
  key: QrSigningKey;
  /**
   * Absolute contention deadline (epoch ms) shared with other calls, e.g. all chunks of one import.
   * Replaces the per-call `ISSUE_BUDGET_MS`.
   */
  deadline?: number;
};

/**
 * Reads the year's last sequence inside `tx`. Falls back to the highest stored vendor ID for the
 * year when the counter doc is missing (e.g. data written without the counter).
 */
export async function readLastSequence(db: Firestore, tx: Transaction | null, year: number): Promise<number> {
  const counterRef = db.collection(COLLECTIONS.counters).doc(counterDocId(year));
  const counter = tx ? await tx.get(counterRef) : await counterRef.get();
  if (counter.exists) return (counter.data() as CounterDoc).last ?? 0;
  const highest = db
    .collection(COLLECTIONS.vendors)
    .where("id", ">=", formatVendorId(year, 1))
    .where("id", "<=", formatVendorId(year, MAX_VENDOR_SEQUENCE))
    .orderBy("id", "desc")
    .limit(1);
  const snap = tx ? await tx.get(highest) : await highest.get();
  const id = snap.empty ? null : (snap.docs[0].get("id") as string);
  return id ? (parseVendorId(id)?.sequence ?? 0) : 0;
}

/** Stored vendors with the same name in the same association (birth date is compared in code). */
function duplicateQuery(db: Firestore, v: PreparedVendor) {
  return db
    .collection(COLLECTIONS.vendors)
    .where("fullNameKey", "==", v.fullNameKey)
    .where("associationCode", "==", v.associationCode)
    .limit(DUPLICATE_CANDIDATES);
}


/** What a row duplicates: a stored vendor (by ID) or an earlier row in the same call (by index). */
export type DuplicateMatch =
  | { kind: "stored"; id: string; fullName: string }
  | { kind: "row"; index: number; fullName: string };

/**
 * Finds the first stored vendor, then the first earlier row, that `row` duplicates. Pure; exported
 * for unit tests.
 */
export function findDuplicate(
  row: DuplicateFields,
  stored: readonly (DuplicateFields & { id: string; fullName: string })[],
  earlier: readonly { index: number; row: DuplicateFields & { fullName: string } }[],
): DuplicateMatch | null {
  const hit = stored.find((v) => isDuplicateOf(row, v));
  if (hit) return { kind: "stored", id: hit.id, fullName: hit.fullName };
  const prior = earlier.find((e) => isDuplicateOf(row, e.row));
  return prior ? { kind: "row", index: prior.index, fullName: prior.row.fullName } : null;
}

/**
 * Issues IDs for `rows` in ONE transaction: duplicate check (stored vendors and earlier rows in
 * this call; same name + association, unless both have different birth dates), sequence allocation on `counters/vendor-{year}`, vendor doc creation. Every issuing
 * transaction reads and writes the year's counter, so concurrent calls serialize and never share
 * an ID. Lock-contention aborts rerun the whole transaction (`runWithContention`); when the
 * retry budget runs out the call fails with HttpsError `aborted` (busy). Returns one outcome per row, in order.
 */
export async function issueVendors(
  db: Firestore,
  rows: readonly IssuableVendor[],
  opts: IssueOptions,
): Promise<IssueOutcome[]> {
  const year = manilaDate(opts.now).year;
  const counterRef = db.collection(COLLECTIONS.counters).doc(counterDocId(year));

  // The SDK's own retries keep lock priority across attempts (`retryTransaction`) and back off
  // 1 s x1.5 (+/-50%); `budget.check()` stops them once the deadline has passed. An attempt that
  // starts just before the deadline can still run, fail, and be followed by one SDK backoff before
  // the next check throws busy. Worst case: deadline + one attempt + at most 5.06 s backoff
  // (ISSUE_MAX_ATTEMPTS = 5). For issueVendor: 20 s + 5.06 s + one attempt, about 30 s, under its
  // 60 s timeout. Every attempt reruns the whole transaction: reads, duplicate check, writes.
  return runWithContention((budget) => db.runTransaction(async (tx) => {
    budget.check();
    // All reads before any write (Firestore transaction rule). The counter is read last so the
    // lock every issuing transaction contends on is held for the shortest time.
    const dupSnaps = await Promise.all(rows.map((row) => tx.get(duplicateQuery(db, row))));
    const last = await readLastSequence(db, tx, year);

    const outcomes: IssueOutcome[] = [];
    // Rows accepted so far in this call; later rows are checked against them too.
    const toCreate: { index: number; row: IssuableVendor }[] = [];
    rows.forEach((row, index) => {
      const stored = dupSnaps[index].docs.map((d) => {
        const v = d.data() as VendorDoc;
        return { ...v, birthDate: v.birthDate ?? null };
      });
      const match = findDuplicate(row, stored, toCreate);
      if (match) {
        outcomes[index] =
          match.kind === "stored"
            ? { kind: "duplicate", matchId: match.id, matchName: match.fullName }
            : { kind: "duplicate", matchId: null, matchName: match.fullName, matchIndex: match.index };
        return;
      }
      toCreate.push({ index, row });
    });

    const ids = allocateIds(year, last, toCreate.length);
    const issuedAt = Timestamp.fromDate(opts.now);
    toCreate.forEach(({ index, row }, i) => {
      const id = ids[i];
      if (!id) {
        outcomes[index] = { kind: "exhausted" };
        return;
      }
      const vendor: VendorDoc = {
        id,
        ...row,
        photoPath: null,
        issuedAt,
        issuedBy: opts.uid,
        source: opts.source,
        status: "active",
        qrToken: signQrToken(opts.key, { id, exp: row.expiryDate }, opts.now),
      };
      if (opts.importName) vendor.importName = opts.importName;
      tx.create(db.collection(COLLECTIONS.vendors).doc(id), vendor);
      outcomes[index] = { kind: "created", vendor };
    });

    if (ids.length > 0) {
      const counter: CounterDoc = { last: last + ids.length };
      tx.set(counterRef, counter);
    }
    return outcomes;
  }, { maxAttempts: ISSUE_MAX_ATTEMPTS }), { budgetMs: ISSUE_BUDGET_MS, deadline: opts.deadline });
}
