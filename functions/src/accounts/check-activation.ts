import { HttpsError } from "firebase-functions/v2/https";
import { activationState, hashToken, isTokenFormat, maskEmail } from "../lib/activation.js";
import { callable } from "../lib/callable.js";
import { normalizeRoles } from "../lib/roles.js";
import type { AccountDoc, ActivationTokenDoc, CheckActivationDto } from "../lib/types.js";
import { isPlainObject } from "../lib/validation.js";
import { accountRef, activationInvalid, tokenRef } from "./store.js";

export function parseToken(data: unknown): string {
  if (!isPlainObject(data) || !isTokenFormat(data.token)) {
    throw new HttpsError("invalid-argument", "This isn't a CityPass activation link.");
  }
  return data.token;
}

/**
 * Read-only preview of an activation token (no sign-in needed; the token is the credential).
 * Returns the account's name, email and roles so the user knows which account they are
 * activating. Unknown, used, revoked and expired tokens all fail the same way.
 */
export const checkActivation = callable<{ token: string }, CheckActivationDto>("checkActivation", async (request) => {
  const token = parseToken(request.data);
  const hash = hashToken(token);
  const tokenSnap = await tokenRef(hash).get();
  const tokenDoc = tokenSnap.exists ? (tokenSnap.data() as ActivationTokenDoc) : null;
  if (!tokenDoc) throw activationInvalid();
  const accountSnap = await accountRef(tokenDoc.uid).get();
  const account = accountSnap.exists ? (accountSnap.data() as AccountDoc) : null;
  if (!account || activationState(tokenDoc, account, hash, new Date()) !== "ok") throw activationInvalid();
  return {
    name: account.name,
    email: account.email,
    emailMasked: maskEmail(account.email),
    roles: normalizeRoles(account.roles),
    expiresAt: tokenDoc.expiresAt.toDate().toISOString(),
  };
});
