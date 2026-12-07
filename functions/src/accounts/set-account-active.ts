import { getAuth } from "firebase-admin/auth";
import { Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { canManage, outOfScope } from "../lib/account-scope.js";
import { requireAccountManager } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { db, loadOfficer } from "../lib/firebase.js";
import { claimsForAccount, expandRoles, withoutRoleClaims } from "../lib/roles.js";
import { toAccountDto, type AccountDoc, type AccountDto } from "../lib/types.js";
import { parseSetActive } from "./input.js";
import { accountRef, currentDevice, readDevices, revokeDevices, syncClaims, tokenRef } from "./store.js";

/**
 * Deactivates or reactivates an account the caller may manage (`out-of-scope` otherwise, for both
 * directions, with no write).
 * Deactivate: `active: false`, Auth user disabled, refresh tokens revoked, role claims removed
 * (doc.roles kept), enrolled phones revoked, live activation token revoked.
 * Reactivate: re-enables the user and re-applies the claims from doc.roles (expanded, so a Super
 * Admin gets every role back). Nobody can deactivate their own account.
 */
export const setAccountActive = callable<{ uid: string; active: boolean }, AccountDto>("setAccountActive", async (request) => {
  const caller = await requireAccountManager(request.auth, loadOfficer);
  const { uid, active } = parseSetActive(request.data);
  if (!active && uid === caller.uid) {
    throw new HttpsError("failed-precondition", "You can't deactivate your own account.");
  }
  const ref = accountRef(uid);
  const now = new Date();
  const at = Timestamp.fromDate(now);

  const outcome = await db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Account not found.");
    const devices = await readDevices(tx, uid);
    const current = snap.data() as AccountDoc;
    if (!canManage(caller.scope, current.roles)) throw outOfScope();
    if (active) {
      const changes = { active: true, deactivatedAt: null, deactivatedBy: null, updatedAt: at, updatedBy: caller.uid };
      tx.update(ref, changes);
      return { doc: { ...current, ...changes }, device: currentDevice(devices) };
    }
    if (current.activation?.tokenHash) tx.set(tokenRef(current.activation.tokenHash), { revokedAt: at }, { merge: true });
    revokeDevices(tx, devices, now);
    const changes = {
      active: false,
      activation: null,
      deactivatedAt: at,
      deactivatedBy: caller.uid,
      updatedAt: at,
      updatedBy: caller.uid,
    };
    tx.update(ref, changes);
    return { doc: { ...current, ...changes }, device: null };
  });

  if (active) {
    await getAuth().updateUser(uid, { disabled: false });
    await syncClaims(uid, (existing) => claimsForAccount(expandRoles(outcome.doc.roles), existing));
  } else {
    await getAuth().updateUser(uid, { disabled: true });
    await syncClaims(uid, withoutRoleClaims);
    await getAuth().revokeRefreshTokens(uid);
  }
  return toAccountDto(uid, outcome.doc, outcome.device, now);
});
