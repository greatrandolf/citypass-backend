import { Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { callable } from "../lib/callable.js";
import { COLLECTIONS } from "../lib/config.js";
import { db } from "../lib/firebase.js";
import { requireSweeperStaff } from "./access.js";
import type { Point } from "./geo.js";
import { parseDistrictInput, SWEEPER_MESSAGES } from "./input.js";
import { toDistrictDto, type DistrictDoc, type DistrictDto } from "./store.js";

export type SaveDistrictRequest = { districtId?: string; name: string; outline: Point[] };

/**
 * Creates (no `districtId`: auto ID) or updates a district's name and outline. Names are unique,
 * case-insensitively (`already-exists`, `fieldErrors.name`). Landmarks are kept on update and are
 * not editable in v2. There is no delete (plan D11).
 */
export const saveSweeperDistrict = callable<SaveDistrictRequest, DistrictDto>("saveSweeperDistrict", async (request) => {
  const caller = await requireSweeperStaff(request.auth);
  const input = parseDistrictInput(request.data);
  const firestore = db();
  const districts = firestore.collection(COLLECTIONS.sweeperDistricts);
  const ref = input.districtId ? districts.doc(input.districtId) : districts.doc();
  const now = Timestamp.now();

  const district = await firestore.runTransaction(async (tx) => {
    const existing = input.districtId ? await tx.get(ref) : null;
    if (existing && !existing.exists) throw new HttpsError("not-found", "District not found.");
    const same = await tx.get(districts.where("nameKey", "==", input.nameKey).limit(2));
    if (same.docs.some((d) => d.id !== ref.id)) {
      throw new HttpsError("already-exists", SWEEPER_MESSAGES.districtNameDuplicate, { fieldErrors: { name: SWEEPER_MESSAGES.districtNameDuplicate } });
    }
    if (existing) {
      const next: DistrictDoc = { ...(existing.data() as DistrictDoc), name: input.name, nameKey: input.nameKey, outline: input.outline, updatedAt: now, updatedBy: caller.uid };
      tx.update(ref, { name: input.name, nameKey: input.nameKey, outline: input.outline, updatedAt: now, updatedBy: caller.uid });
      return next;
    }
    const doc: DistrictDoc = {
      id: ref.id,
      name: input.name,
      nameKey: input.nameKey,
      outline: input.outline,
      landmarks: [],
      createdAt: now,
      createdBy: caller.uid,
      updatedAt: now,
      updatedBy: caller.uid,
    };
    tx.create(ref, doc);
    return doc;
  });
  return toDistrictDto(district);
});
