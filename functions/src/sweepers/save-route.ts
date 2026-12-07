import { Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { callable } from "../lib/callable.js";
import { COLLECTIONS } from "../lib/config.js";
import { db } from "../lib/firebase.js";
import { requireSweeperStaff } from "./access.js";
import type { Point } from "./geo.js";
import { parseRouteInput, SWEEPER_MESSAGES } from "./input.js";
import { toRouteDto, type RouteDoc, type RouteDto } from "./store.js";

export type SaveRouteRequest = { routeId?: string; districtId: string; number: number; label: string; street: string; polygon: Point[] };

/**
 * Creates (no `routeId`: auto ID) or updates a route. The polygon is stored as `{ lat, lng }` maps.
 * Route numbers are unique within a district (`already-exists`, `fieldErrors.number`). An existing
 * route cannot move to another district (`invalid-argument`). Saving keeps `lastCheckIn`.
 */
export const saveSweeperRoute = callable<SaveRouteRequest, RouteDto>("saveSweeperRoute", async (request) => {
  const caller = await requireSweeperStaff(request.auth);
  const input = parseRouteInput(request.data);
  const firestore = db();
  const routes = firestore.collection(COLLECTIONS.sweeperRoutes);
  const ref = input.routeId ? routes.doc(input.routeId) : routes.doc();
  const districtRef = firestore.collection(COLLECTIONS.sweeperDistricts).doc(input.districtId);
  const now = Timestamp.now();

  const route = await firestore.runTransaction(async (tx) => {
    const district = await tx.get(districtRef);
    if (!district.exists) throw new HttpsError("not-found", "District not found.");
    const existing = input.routeId ? await tx.get(ref) : null;
    if (existing && !existing.exists) throw new HttpsError("not-found", "Route not found.");
    if (existing && (existing.data() as RouteDoc).districtId !== input.districtId) {
      throw new HttpsError("invalid-argument", "A route cannot move to another district.", { fieldErrors: { districtId: "A route cannot move to another district." } });
    }
    const same = await tx.get(routes.where("districtId", "==", input.districtId).where("number", "==", input.number).limit(2));
    if (same.docs.some((d) => d.id !== ref.id)) {
      throw new HttpsError("already-exists", SWEEPER_MESSAGES.routeNumberDuplicate, { fieldErrors: { number: SWEEPER_MESSAGES.routeNumberDuplicate } });
    }
    const fields = { number: input.number, label: input.label, street: input.street, polygon: input.polygon, updatedAt: now, updatedBy: caller.uid };
    if (existing) {
      tx.update(ref, fields);
      return { ...(existing.data() as RouteDoc), ...fields };
    }
    const doc: RouteDoc = { id: ref.id, districtId: input.districtId, ...fields, createdAt: now, createdBy: caller.uid, lastCheckIn: null };
    tx.create(ref, doc);
    return doc;
  });
  return toRouteDto(route);
});
