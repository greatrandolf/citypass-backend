import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { callable } from "../lib/callable.js";
import { COLLECTIONS } from "../lib/config.js";
import { db } from "../lib/firebase.js";
import { requireSweeperStaff } from "./access.js";
import { parseAssignmentInput, type AssignmentInput } from "./input.js";
import { assignmentsConflict, manilaToday } from "./schedule.js";
import { toAssignmentDto, type AssignmentDoc, type AssignmentDto, type CleanerDoc, type RouteDoc } from "./store.js";

export type CreateAssignmentRequest = Omit<AssignmentInput, "endDate"> & { endDate: string | null };

/**
 * Assigns a cleaner to a route on a recurring weekly schedule (Asia/Manila). In one transaction:
 * the cleaner must exist and be active (`failed-precondition` `cleaner-inactive`), the route must
 * exist, and no active assignment of the route (`route-conflict`) or of the cleaner
 * (`cleaner-conflict`) may overlap it (plan D7; `details.conflictId`). The route and cleaner docs get
 * `assignmentsVersion` bumped, so two concurrent conflicting calls serialize and only one succeeds.
 */
export const createSweeperAssignment = callable<CreateAssignmentRequest, AssignmentDto>("createSweeperAssignment", async (request) => {
  const caller = await requireSweeperStaff(request.auth);
  const now = Timestamp.now();
  const input = parseAssignmentInput(request.data, manilaToday(now.toDate()));
  const firestore = db();
  const cleanerRef = firestore.collection(COLLECTIONS.sweeperCleaners).doc(input.cleanerId);
  const routeRef = firestore.collection(COLLECTIONS.sweeperRoutes).doc(input.routeId);
  const assignments = firestore.collection(COLLECTIONS.sweeperAssignments);
  const ref = assignments.doc();

  const assignment = await firestore.runTransaction(async (tx) => {
    const [cleanerSnap, routeSnap] = await Promise.all([tx.get(cleanerRef), tx.get(routeRef)]);
    if (!cleanerSnap.exists) throw new HttpsError("not-found", "Cleaner not found.", { reason: "cleaner-not-found" });
    if (!routeSnap.exists) throw new HttpsError("not-found", "Route not found.", { reason: "route-not-found" });
    if ((cleanerSnap.data() as CleanerDoc).status !== "active") {
      throw new HttpsError("failed-precondition", "This cleaner is inactive.", { reason: "cleaner-inactive" });
    }
    const route = routeSnap.data() as RouteDoc;
    const [routeActive, cleanerActive] = await Promise.all([
      tx.get(assignments.where("routeId", "==", input.routeId).where("status", "==", "active")),
      tx.get(assignments.where("cleanerId", "==", input.cleanerId).where("status", "==", "active")),
    ]);
    const doc: AssignmentDoc = {
      id: ref.id,
      cleanerId: input.cleanerId,
      routeId: input.routeId,
      districtId: route.districtId,
      daysOfWeek: input.daysOfWeek,
      startMinute: input.startMinute,
      endMinute: input.endMinute,
      timezone: "Asia/Manila",
      startDate: input.startDate,
      endDate: input.endDate,
      status: "active",
      endedReason: null,
      createdAt: now,
      createdBy: caller.uid,
      endedAt: null,
      endedBy: null,
    };
    const routeConflict = routeActive.docs.find((d) => assignmentsConflict(doc, d.data() as AssignmentDoc));
    if (routeConflict) {
      throw new HttpsError("failed-precondition", "This route already has an assignment at that time.", { reason: "route-conflict", conflictId: routeConflict.id });
    }
    const cleanerConflict = cleanerActive.docs.find((d) => assignmentsConflict(doc, d.data() as AssignmentDoc));
    if (cleanerConflict) {
      throw new HttpsError("failed-precondition", "This cleaner already has an assignment at that time.", { reason: "cleaner-conflict", conflictId: cleanerConflict.id });
    }
    tx.create(ref, doc);
    tx.update(routeRef, { assignmentsVersion: FieldValue.increment(1) });
    tx.update(cleanerRef, { assignmentsVersion: FieldValue.increment(1) });
    return doc;
  });
  return toAssignmentDto(assignment);
});
