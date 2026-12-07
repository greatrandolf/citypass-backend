import { Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { callable } from "../lib/callable.js";
import { COLLECTIONS } from "../lib/config.js";
import { db } from "../lib/firebase.js";
import type { CounterDoc } from "../lib/types.js";
import { requireSweeperStaff } from "./access.js";
import { parseCleanerInput, SWEEPER_MESSAGES } from "./input.js";
import { manilaToday } from "./schedule.js";
import { counterDocId, formatCleanerId, MAX_CLEANER_SEQUENCE, toCleanerDto, type CleanerDoc, type CleanerDto } from "./store.js";

/**
 * Adds a cleaner with the next `CEB-SWP-{ManilaYear}-NNNN` ID. In one transaction: the active
 * same-name check (`already-exists`, `fieldErrors.fullName`), the year counter, the doc.
 */
export const createCleaner = callable<{ fullName: string }, CleanerDto>("createCleaner", async (request) => {
  const caller = await requireSweeperStaff(request.auth);
  const input = parseCleanerInput(request.data);
  const now = Timestamp.now();
  const year = Number(manilaToday(now.toDate()).slice(0, 4));
  const firestore = db();
  const counterRef = firestore.collection(COLLECTIONS.counters).doc(counterDocId("sweeper", year));

  const cleaner = await firestore.runTransaction(async (tx) => {
    const same = await tx.get(
      firestore
        .collection(COLLECTIONS.sweeperCleaners)
        .where("fullNameKey", "==", input.fullNameKey)
        .where("status", "==", "active")
        .limit(1),
    );
    if (!same.empty) throw new HttpsError("already-exists", SWEEPER_MESSAGES.nameDuplicate, { fieldErrors: { fullName: SWEEPER_MESSAGES.nameDuplicate } });
    const counter = await tx.get(counterRef);
    const last = counter.exists ? ((counter.data() as CounterDoc).last ?? 0) : 0;
    if (last >= MAX_CLEANER_SEQUENCE) throw new HttpsError("resource-exhausted", "No more cleaner IDs are available for this year.");
    const id = formatCleanerId(year, last + 1);
    const doc: CleanerDoc = {
      id,
      fullName: input.fullName,
      fullNameKey: input.fullNameKey,
      status: "active",
      createdAt: now,
      createdBy: caller.uid,
      updatedAt: now,
      updatedBy: caller.uid,
      deactivatedAt: null,
      deactivatedBy: null,
    };
    tx.create(firestore.collection(COLLECTIONS.sweeperCleaners).doc(id), doc);
    tx.set(counterRef, { last: last + 1 } satisfies CounterDoc);
    return doc;
  });
  return toCleanerDto(cleaner);
});

