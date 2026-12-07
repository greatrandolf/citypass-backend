import { Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { callable } from "../lib/callable.js";
import { COLLECTIONS } from "../lib/config.js";
import { db } from "../lib/firebase.js";
import { requireSweeperStaff } from "./access.js";
import { parseSetCleanerActiveInput } from "./input.js";
import { toCleanerDto, type CleanerDoc, type CleanerDto } from "./store.js";

export type SetCleanerActiveResult = { cleaner: CleanerDto; endedAssignmentIds: string[] };

/**
 * Deactivates or reactivates a cleaner (never deletes). Deactivation ends every `active` assignment
 * of the cleaner in the same transaction (`endedReason: 'cleaner-deactivated'`, plan D6), so their
 * routes show as unassigned at once. Reactivation does not restore ended assignments. Calling it
 * for the state the cleaner is already in changes nothing and returns `endedAssignmentIds: []`.
 */
export const setCleanerActive = callable<{ cleanerId: string; active: boolean }, SetCleanerActiveResult>("setCleanerActive", async (request) => {
  const caller = await requireSweeperStaff(request.auth);
  const { cleanerId, active } = parseSetCleanerActiveInput(request.data);
  const firestore = db();
  const ref = firestore.collection(COLLECTIONS.sweeperCleaners).doc(cleanerId);
  const now = Timestamp.now();

  return firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Cleaner not found.");
    const current = snap.data() as CleanerDoc;
    const wanted = active ? "active" : "inactive";
    if (current.status === wanted) return { cleaner: toCleanerDto(current), endedAssignmentIds: [] };

    if (active) {
      const next: CleanerDoc = { ...current, status: "active", deactivatedAt: null, deactivatedBy: null, updatedAt: now, updatedBy: caller.uid };
      tx.update(ref, { status: "active", deactivatedAt: null, deactivatedBy: null, updatedAt: now, updatedBy: caller.uid });
      return { cleaner: toCleanerDto(next), endedAssignmentIds: [] };
    }

    const assignments = await tx.get(
      firestore.collection(COLLECTIONS.sweeperAssignments).where("cleanerId", "==", cleanerId).where("status", "==", "active"),
    );
    const endedAssignmentIds = assignments.docs.map((d) => d.id).sort();
    for (const d of assignments.docs) {
      tx.update(d.ref, { status: "ended", endedReason: "cleaner-deactivated", endedAt: now, endedBy: caller.uid });
    }
    const next: CleanerDoc = { ...current, status: "inactive", deactivatedAt: now, deactivatedBy: caller.uid, updatedAt: now, updatedBy: caller.uid };
    tx.update(ref, { status: "inactive", deactivatedAt: now, deactivatedBy: caller.uid, updatedAt: now, updatedBy: caller.uid });
    return { cleaner: toCleanerDto(next), endedAssignmentIds };
  });
});
