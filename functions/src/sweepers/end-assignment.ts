import { Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { callable } from "../lib/callable.js";
import { COLLECTIONS } from "../lib/config.js";
import { db } from "../lib/firebase.js";
import { requireSweeperStaff } from "./access.js";
import { parseEndAssignmentInput } from "./input.js";
import { toAssignmentDto, type AssignmentDoc, type AssignmentDto } from "./store.js";

/**
 * Ends an assignment (plan D7: assignments are never edited or deleted). Changes only `status`,
 * `endedAt`, `endedBy` and `endedReason: 'ended-by-staff'`. `failed-precondition` `already-ended`.
 */
export const endSweeperAssignment = callable<{ assignmentId: string }, AssignmentDto>("endSweeperAssignment", async (request) => {
  const caller = await requireSweeperStaff(request.auth);
  const { assignmentId } = parseEndAssignmentInput(request.data);
  const firestore = db();
  const ref = firestore.collection(COLLECTIONS.sweeperAssignments).doc(assignmentId);
  const now = Timestamp.now();

  const assignment = await firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Assignment not found.");
    const current = snap.data() as AssignmentDoc;
    if (current.status !== "active") throw new HttpsError("failed-precondition", "This assignment has already ended.", { reason: "already-ended" });
    const patch = { status: "ended" as const, endedReason: "ended-by-staff" as const, endedAt: now, endedBy: caller.uid };
    tx.update(ref, patch);
    return { ...current, ...patch };
  });
  return toAssignmentDto(assignment);
});
