import { HttpsError } from "firebase-functions/v2/https";
import { activationState, hashToken, isTokenFormat, maskEmail } from "../lib/activation.js";
import { callable } from "../lib/callable.js";
import { hasAppRole, normalizeRoles } from "../lib/roles.js";
import type { AccountDoc, ActivationTokenDoc, CheckActivationDto } from "../lib/types.js";
import { isPlainObject } from "../lib/validation.js";
import { accountRef, activationInvalid, noAppRole, tokenRef } from "./store.js";

export function parseToken(data: unknown): string {
  if (!isPlainObject(data) || !isTokenFormat(data.token)) {
    throw new HttpsError("invalid-argument", "This isn't a CityPass activation link.");
  }
  return data.token;
}

export type ActivationChannel = "mobile" | "web";

/**
 * The optional `channel` of a `checkActivation` request: `"mobile"` (the app) or `"web"` (the
 * portal, the default when absent). Any other value is `invalid-argument`.
 */
export function parseChannel(data: unknown): ActivationChannel {
  const value = isPlainObject(data) ? data.channel : undefined;
  if (value === undefined || value === null) return "web";
  if (value === "mobile" || value === "web") return value;
  throw new HttpsError("invalid-argument", "Unknown activation channel.");
}

/**
 * Read-only preview of an activation token (no sign-in needed; the token is the credential).
 * Returns the account's name, email and roles so the user knows which account they are
 * activating. Unknown, used, revoked and expired tokens all fail the same way.
 *
 * `channel: "mobile"` (sent by the app) also refuses accounts without an app role with
 * `no-app-role`, after the token is validated. The web channel (the default) is unchanged: the same
 * link sets a portal password for every account.
 */
export const checkActivation = callable<{ token: string; channel?: ActivationChannel }, CheckActivationDto>(
  "checkActivation",
  async (request) => {
    const token = parseToken(request.data);
    const channel = parseChannel(request.data);
    const hash = hashToken(token);
    const tokenSnap = await tokenRef(hash).get();
    const tokenDoc = tokenSnap.exists ? (tokenSnap.data() as ActivationTokenDoc) : null;
    if (!tokenDoc) throw activationInvalid();
    const accountSnap = await accountRef(tokenDoc.uid).get();
    const account = accountSnap.exists ? (accountSnap.data() as AccountDoc) : null;
    if (!account || activationState(tokenDoc, account, hash, new Date()) !== "ok") throw activationInvalid();
    const roles = normalizeRoles(account.roles);
    if (channel === "mobile" && !hasAppRole(roles)) throw noAppRole();
    return {
      name: account.name,
      email: account.email,
      emailMasked: maskEmail(account.email),
      roles,
      expiresAt: tokenDoc.expiresAt.toDate().toISOString(),
    };
  },
);
