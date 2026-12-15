import { Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { canManage, outOfScope } from "../lib/account-scope.js";
import { requireAccountManager } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { db, loadOfficer } from "../lib/firebase.js";
import { toAccountDto, type AccountDoc, type AccountWithActivationDto } from "../lib/types.js";
import { parseUid } from "./input.js";
import { accountRef, currentDevice, issueActivation, readDevices } from "./store.js";

/**
 * Issues a new 24 h activation token for an account the caller may manage, and revokes the previous
 * one in the same transaction. Enrolled phones keep working until a mobile redemption replaces
 * them (Q3/Q4). Out of scope: `permission-denied` `out-of-scope`, and nothing is revoked.
 *
 * The link sets a web portal password for every account; it enrolls a phone (PIN) only for accounts
 * with an app role (ci-location-role Q1: the app channel refuses the others). The response has no QR,
 * so nothing is withheld here.
 */
export const regenerateActivation = callable<{ uid: string }, AccountWithActivationDto>(
  "regenerateActivation",
  async (request) => {
    const caller = await requireAccountManager(request.auth, loadOfficer);
    const uid = parseUid(request.data);
    const ref = accountRef(uid);
    const now = new Date();
    const result = await db().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HttpsError("not-found", "Account not found.");
      const devices = await readDevices(tx, uid);
      const current = snap.data() as AccountDoc;
      if (!canManage(caller.scope, current.roles)) throw outOfScope();
      if (current.active !== true) {
        throw new HttpsError("failed-precondition", "Reactivate this account before issuing a new activation.");
      }
      const { activation, dto } = issueActivation(tx, uid, caller.uid, now, current.activation);
      const changes = { activation, updatedAt: Timestamp.fromDate(now), updatedBy: caller.uid };
      tx.update(ref, changes);
      return { doc: { ...current, ...changes }, device: currentDevice(devices), activation: dto };
    });
    return { account: toAccountDto(uid, result.doc, result.device, now), activation: result.activation };
  },
);
