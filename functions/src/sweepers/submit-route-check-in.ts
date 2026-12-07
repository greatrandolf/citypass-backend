import { Timestamp } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { callable } from "../lib/callable.js";
import { CHECK_IN_EARLY_MINUTES, CHECK_IN_PHOTO_MAX_BYTES, checkInPhotoPath, COLLECTIONS, MAX_CHECK_IN_ACCURACY_M } from "../lib/config.js";
import { db } from "../lib/firebase.js";
import { decodeJpegBase64 } from "../lib/jpeg.js";
import { requireSweeperStaff } from "./access.js";
import { parseCheckInInput, type CheckInInput } from "./input.js";
import { decideCheckIn } from "./schedule.js";
import { toCheckInDto, type AssignmentDoc, type CheckInDoc, type CheckInDto, type RouteDoc } from "./store.js";

export const CHECK_IN_MESSAGES = {
  routeNotFound: "Route not found.",
  photoInvalid: "The photo is not a JPEG of at most 2 MB.",
  lowAccuracy: `The location is not accurate enough (more than ${MAX_CHECK_IN_ACCURACY_M} m).`,
  noActiveShift: "This route has no shift in progress right now.",
  outsideRoute: "The location is not inside the route.",
  notOwner: "This check-in was submitted by another account.",
  photoSave: "The photo could not be saved. Please try again.",
} as const;

const reject = (reason: "low-accuracy" | "photo-invalid" | "no-active-shift" | "outside-route", message: string) =>
  new HttpsError("failed-precondition", message, { reason });

/** Thrown inside the transaction when the same `clientRequestId` was stored meanwhile. */
class AlreadyStored extends Error {}

/** Returns a stored check-in to its owner (`duplicate: true`); anyone else gets `not-owner`. */
function duplicateOf(doc: CheckInDoc, uid: string): CheckInDto {
  if (doc.submittedBy !== uid) throw new HttpsError("permission-denied", CHECK_IN_MESSAGES.notOwner, { reason: "not-owner" });
  return toCheckInDto(doc, true);
}

async function deletePhoto(path: string, routeId: string): Promise<void> {
  try {
    await getStorage().bucket().file(path).delete({ ignoreNotFound: true });
  } catch (error) {
    logger.warn("submitRouteCheckIn: unlinked photo not deleted", { routeId, error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * A street sweeper's route check-in (mobile contract in the feature plan): a JPEG photo plus a GPS
 * fix inside the route polygon, during an assignment occurrence (from 15 min before its start to its
 * end). The server clock is authoritative. Idempotent per `clientRequestId` (= the check-in ID).
 *
 * Order: auth, parse, duplicate lookup, accuracy, photo decode, route + active assignments,
 * `decideCheckIn` (polygon, then shift), photo upload (Admin SDK), then one transaction that decides
 * again with the same `now`, creates the check-in doc and sets `route.lastCheckIn`. When the
 * transaction fails, the uploaded object is deleted (best effort). Logs never carry coordinates or
 * photo data.
 */
export const submitRouteCheckIn = callable<CheckInInput, CheckInDto>(
  "submitRouteCheckIn",
  async (request) => {
    const caller = await requireSweeperStaff(request.auth);
    const input = parseCheckInInput(request.data);
    const firestore = db();
    const checkInRef = firestore.collection(COLLECTIONS.sweeperCheckIns).doc(input.clientRequestId);

    const stored = await checkInRef.get();
    if (stored.exists) return duplicateOf(stored.data() as CheckInDoc, caller.uid);

    if (input.location.accuracyM > MAX_CHECK_IN_ACCURACY_M) throw reject("low-accuracy", CHECK_IN_MESSAGES.lowAccuracy);
    const bytes = decodeJpegBase64(input.photo.data, CHECK_IN_PHOTO_MAX_BYTES);
    if (!bytes) throw reject("photo-invalid", CHECK_IN_MESSAGES.photoInvalid);

    const routeRef = firestore.collection(COLLECTIONS.sweeperRoutes).doc(input.routeId);
    const activeQuery = firestore.collection(COLLECTIONS.sweeperAssignments).where("routeId", "==", input.routeId).where("status", "==", "active");
    const routeSnap = await routeRef.get();
    if (!routeSnap.exists) throw new HttpsError("not-found", CHECK_IN_MESSAGES.routeNotFound, { reason: "route-not-found" });
    const route = routeSnap.data() as RouteDoc;
    const active = (await activeQuery.get()).docs.map((d) => d.data() as AssignmentDoc);
    const point = { lat: input.location.lat, lng: input.location.lng };
    const now = Timestamp.now();

    const first = decideCheckIn(route.polygon, active, point, now.toDate(), CHECK_IN_EARLY_MINUTES);
    if (!first.ok) {
      logger.info("submitRouteCheckIn rejected", { routeId: input.routeId, reason: first.reason, uid: caller.uid });
      throw reject(first.reason, first.reason === "outside-route" ? CHECK_IN_MESSAGES.outsideRoute : CHECK_IN_MESSAGES.noActiveShift);
    }

    const photoPath = checkInPhotoPath(input.routeId, input.clientRequestId);
    try {
      await getStorage()
        .bucket()
        .file(photoPath)
        .save(bytes, {
          resumable: false,
          contentType: "image/jpeg",
          metadata: { cacheControl: "private, max-age=0", metadata: { routeId: input.routeId, uploadedBy: caller.uid } },
        });
    } catch (error) {
      logger.error("submitRouteCheckIn: photo write failed", { routeId: input.routeId, uid: caller.uid, error: error instanceof Error ? error.message : String(error) });
      throw new HttpsError("unavailable", CHECK_IN_MESSAGES.photoSave);
    }

    let doc: CheckInDoc;
    try {
      doc = await firestore.runTransaction(async (tx) => {
        const [again, routeAgain, activeAgain] = await Promise.all([tx.get(checkInRef), tx.get(routeRef), tx.get(activeQuery)]);
        if (again.exists) throw new AlreadyStored();
        if (!routeAgain.exists) throw new HttpsError("not-found", CHECK_IN_MESSAGES.routeNotFound, { reason: "route-not-found" });
        const r = routeAgain.data() as RouteDoc;
        const decision = decideCheckIn(r.polygon, activeAgain.docs.map((d) => d.data() as AssignmentDoc), point, now.toDate(), CHECK_IN_EARLY_MINUTES);
        if (!decision.ok) {
          throw reject(decision.reason, decision.reason === "outside-route" ? CHECK_IN_MESSAGES.outsideRoute : CHECK_IN_MESSAGES.noActiveShift);
        }
        const { assignment, occurrence } = decision;
        const checkIn: CheckInDoc = {
          id: input.clientRequestId,
          routeId: input.routeId,
          districtId: r.districtId,
          assignmentId: assignment.id,
          cleanerId: assignment.cleanerId,
          occurrenceDate: occurrence.date,
          occurrenceStart: Timestamp.fromDate(occurrence.start),
          occurrenceEnd: Timestamp.fromDate(occurrence.end),
          location: { lat: input.location.lat, lng: input.location.lng, accuracyM: input.location.accuracyM },
          photoPath,
          capturedAt: input.capturedAt,
          receivedAt: now,
          submittedBy: caller.uid,
          rating: input.rating,
        };
        tx.create(checkInRef, checkIn);
        tx.update(routeRef, {
          lastCheckIn: {
            checkInId: checkIn.id,
            assignmentId: checkIn.assignmentId,
            cleanerId: checkIn.cleanerId,
            occurrenceDate: checkIn.occurrenceDate,
            occurrenceStart: checkIn.occurrenceStart,
            occurrenceEnd: checkIn.occurrenceEnd,
            at: now,
            rating: checkIn.rating,
          },
        });
        return checkIn;
      });
    } catch (error) {
      if (error instanceof AlreadyStored) {
        // A concurrent retry with the same ID won; the object at this path is the winner's.
        const winner = await checkInRef.get();
        if (winner.exists) return duplicateOf(winner.data() as CheckInDoc, caller.uid);
      }
      await deletePhoto(photoPath, input.routeId);
      throw error;
    }
    logger.info("submitRouteCheckIn accepted", { routeId: input.routeId, uid: caller.uid });
    return toCheckInDto(doc, false);
  },
  // Photos are up to 2 MB (about 2.7 MB of base64 in the request).
  { limits: { memory: "512MiB" } },
);
