/** Lazily initialized Admin SDK handles (initializeApp runs once in index.ts). */
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { COLLECTIONS } from "./config.js";
import type { OfficerLoader, OfficerRecord } from "./auth.js";

export function db(): Firestore {
  return getFirestore();
}

export const loadOfficer: OfficerLoader = async (uid) => {
  const snap = await db().collection(COLLECTIONS.officers).doc(uid).get();
  return snap.exists ? (snap.data() as OfficerRecord) : null;
};
