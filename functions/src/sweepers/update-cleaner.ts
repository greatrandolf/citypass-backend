import { Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { callable } from "../lib/callable.js";
import { COLLECTIONS } from "../lib/config.js";
import { db } from "../lib/firebase.js";
import { requireSweeperStaff } from "./access.js";
import { parseUpdateCleanerInput, SWEEPER_MESSAGES } from "./input.js";
import { toCleanerDto, type CleanerDoc, type CleanerDto } from "./store.js";

/** Renames a cleaner. Never changes `id` or `status`. Same-name rule as `createCleaner` (other active cleaners). */
export const updateCleaner = callable<{ cleanerId: string; fullName: string }, CleanerDto>("updateCleaner", async (request) => {
  const caller = await requireSweeperStaff(request.auth);
  const input = parseUpdateCleanerInput(request.data);
  const firestore = db();
  const ref = firestore.collection(COLLECTIONS.sweeperCleaners).doc(input.cleanerId);
  const now = Timestamp.now();

  const cleaner = await firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Cleaner not found.");
    const same = await tx.get(
      firestore
        .collection(COLLECTIONS.sweeperCleaners)
        .where("fullNameKey", "==", input.fullNameKey)
        .where("status", "==", "active")
        .limit(2),
    );
    if (same.docs.some((d) => d.id !== input.cleanerId)) {
      throw new HttpsError("already-exists", SWEEPER_MESSAGES.nameDuplicate, { fieldErrors: { fullName: SWEEPER_MESSAGES.nameDuplicate } });
    }
    const next: CleanerDoc = { ...(snap.data() as CleanerDoc), fullName: input.fullName, fullNameKey: input.fullNameKey, updatedAt: now, updatedBy: caller.uid };
    tx.update(ref, { fullName: next.fullName, fullNameKey: next.fullNameKey, updatedAt: now, updatedBy: caller.uid });
    return next;
  });
  return toCleanerDto(cleaner);
});
