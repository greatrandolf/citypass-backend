import { getAuth } from "firebase-admin/auth";
import { Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { canGrant, canManage, outOfScope } from "../lib/account-scope.js";
import { requireAccountManager } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { db, loadOfficer } from "../lib/firebase.js";
import { claimsForAccount, expandRoles, normalizeRoles, TIER_ROLES } from "../lib/roles.js";
import { toAccountDto, type AccountDoc, type AccountDto } from "../lib/types.js";
import { parseUpdateAccount, type UpdateAccountInput } from "./input.js";
import { accountRef, currentDevice, readDevices, syncClaims, tierAudit } from "./store.js";

export const OWN_TIER_MESSAGE = "You can't remove your own administration access.";

/**
 * Renames an account and/or replaces its FULL role set (Amendment A; expanded for a Super Admin).
 * The target must be manageable by the caller and the new roles grantable (both read and checked
 * inside the transaction), even for a name-only change. Nobody can remove their own `admin` /
 * Super Admin tier. Removing any role (tiers included) revokes the user's refresh tokens; the doc-roles
 * check in `requireStaff` makes the removal effective at once. Unrelated claims are kept.
 */
export const updateAccount = callable<UpdateAccountInput, AccountDto>("updateAccount", async (request) => {
  const caller = await requireAccountManager(request.auth, loadOfficer);
  const input = parseUpdateAccount(request.data);
  const ref = accountRef(input.uid);
  const now = new Date();
  const at = Timestamp.fromDate(now);

  const outcome = await db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Account not found.");
    const devices = await readDevices(tx, input.uid);
    const current = snap.data() as AccountDoc;
    if (!canManage(caller.scope, current.roles)) throw outOfScope();
    const before = normalizeRoles(current.roles);
    const roles = input.roles ? expandRoles(input.roles) : before;
    if (input.roles && !canGrant(caller.scope, roles)) throw outOfScope();
    if (input.uid === caller.uid && TIER_ROLES.some((t) => before.includes(t) && !roles.includes(t))) {
      throw new HttpsError("failed-precondition", OWN_TIER_MESSAGE);
    }
    const changes: Partial<AccountDoc> = {
      ...(input.name ? { name: input.name } : {}),
      // A name-only change leaves `roles` alone (a legacy doc without `roles` must not get `[]`).
      ...(input.roles ? { roles } : {}),
      updatedAt: at,
      updatedBy: caller.uid,
      ...tierAudit(before, roles, caller.uid, at),
    };
    tx.update(ref, changes);
    const removed = before.some((r) => !roles.includes(r));
    return { doc: { ...current, ...changes } as AccountDoc, device: currentDevice(devices), removed };
  });

  if (input.name) await getAuth().updateUser(input.uid, { displayName: input.name });
  // Deactivated accounts keep no role claims; reactivation re-applies them from doc.roles.
  if (input.roles && outcome.doc.active === true) {
    const roles = expandRoles(outcome.doc.roles);
    await syncClaims(input.uid, (existing) => claimsForAccount(roles, existing));
    if (outcome.removed) await getAuth().revokeRefreshTokens(input.uid);
  }
  return toAccountDto(input.uid, outcome.doc, outcome.device, now);
});
