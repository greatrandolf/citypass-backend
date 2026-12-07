import { getAuth, type UserRecord } from "firebase-admin/auth";
import { Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { canGrant, outOfScope } from "../lib/account-scope.js";
import { requireAccountManager } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { DEFAULT_DESK, DEFAULT_DESK_PRINTER } from "../lib/config.js";
import { db, loadOfficer } from "../lib/firebase.js";
import { claimsForAccount, expandRoles } from "../lib/roles.js";
import { toAccountDto, type AccountDoc, type AccountWithActivationDto } from "../lib/types.js";
import { ACCOUNT_MESSAGES, parseCreateAccount, type CreateAccountInput } from "./input.js";
import { accountRef, issueActivation, syncClaims, tierAudit } from "./store.js";

function emailTaken(): HttpsError {
  return new HttpsError("already-exists", ACCOUNT_MESSAGES.emailTaken, { fieldErrors: { email: ACCOUNT_MESSAGES.emailTaken } });
}

/** The Auth user for `email`: an existing one is adopted (Q6), otherwise a password-less user is created. */
async function authUserFor(input: CreateAccountInput): Promise<UserRecord> {
  try {
    return await getAuth().getUserByEmail(input.email);
  } catch (error) {
    if ((error as { code?: string }).code !== "auth/user-not-found") throw error;
  }
  try {
    return await getAuth().createUser({ email: input.email, displayName: input.name, emailVerified: false, disabled: false });
  } catch (error) {
    // Created by someone else in between.
    if ((error as { code?: string }).code === "auth/email-already-exists") return getAuth().getUserByEmail(input.email);
    throw error;
  }
}

/**
 * Creates a staff account: a password-less Auth user (or the existing one for that email, Q6),
 * `officers/{uid}` with `createdVia: 'admin'`, the role claims, and a 24 h activation token, which
 * is returned once. `roles` is the full role set (expanded for a Super Admin); the caller must be
 * allowed to grant it, which is checked BEFORE any Auth user is created or adopted. An adopted
 * user's staff role claims are replaced by the requested set.
 */
export const createAccount = callable<CreateAccountInput, AccountWithActivationDto>("createAccount", async (request) => {
  const caller = await requireAccountManager(request.auth, loadOfficer);
  const input = parseCreateAccount(request.data);
  if (!canGrant(caller.scope, input.roles)) throw outOfScope();
  const roles = expandRoles(input.roles);
  const user = await authUserFor(input);
  const ref = accountRef(user.uid);
  const now = new Date();
  const at = Timestamp.fromDate(now);

  const result = await db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) throw emailTaken();
    const { activation, dto } = issueActivation(tx, user.uid, caller.uid, now, null);
    const doc: AccountDoc = {
      name: input.name,
      email: input.email,
      desk: DEFAULT_DESK,
      deskPrinter: DEFAULT_DESK_PRINTER,
      active: true,
      roles,
      createdAt: at,
      createdVia: "admin",
      createdBy: caller.uid,
      activatedAt: null,
      passwordSetAt: null,
      activation,
      deactivatedAt: null,
      deactivatedBy: null,
      ...tierAudit([], roles, caller.uid, at),
    };
    tx.set(ref, doc);
    return { doc, activation: dto };
  });

  await syncClaims(user.uid, (existing) => claimsForAccount(roles, existing));
  return { account: toAccountDto(user.uid, result.doc, null, now), activation: result.activation };
});
