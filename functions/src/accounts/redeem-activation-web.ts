import { getAuth } from "firebase-admin/auth";
import { Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { callable } from "../lib/callable.js";
import { db } from "../lib/firebase.js";
import { validatePassword } from "../lib/password-policy.js";
import { normalizeRoles } from "../lib/roles.js";
import type { RedeemWebDto } from "../lib/types.js";
import { isPlainObject } from "../lib/validation.js";
import { parseToken } from "./check-activation.js";
import { accountRef, consumeActivation, readRedeemableActivation, tokenRef } from "./store.js";

/**
 * Web activation (no sign-in needed): checks the password policy, consumes the token in a
 * transaction (single use), then sets the password on the Auth user. On an already-activated
 * account this is a password reset (the admin's recovery path).
 */
export const redeemActivationWeb = callable<{ token: string; password: string }, RedeemWebDto>(
  "redeemActivationWeb",
  async (request) => {
    const token = parseToken(request.data);
    const password = isPlainObject(request.data) ? request.data.password : undefined;
    const now = new Date();
    const at = Timestamp.fromDate(now);

    const redeemed = await db().runTransaction(async (tx) => {
      const found = await readRedeemableActivation(tx, token, now);
      // The policy needs the account's email; throwing here aborts the transaction (token unused).
      const rule = validatePassword(password, found.account.email);
      if (rule) throw new HttpsError("invalid-argument", "Choose a stronger password.", { fieldErrors: { password: rule } });
      const previous = { activatedAt: found.account.activatedAt ?? null, passwordSetAt: found.account.passwordSetAt ?? null };
      const account = consumeActivation(tx, found, "web", now, { passwordSetAt: at });
      return { uid: found.uid, hash: found.hash, account, previous, activation: found.account.activation ?? null };
    });

    try {
      await getAuth().updateUser(redeemed.uid, { password: password as string, emailVerified: true, disabled: false });
    } catch (error) {
      // Give the token back so the user can retry; never log the password or token.
      logger.error("redeemActivationWeb: could not set the password", { uid: redeemed.uid, code: (error as { code?: string }).code });
      await db().runTransaction(async (tx) => {
        tx.update(tokenRef(redeemed.hash), { usedAt: null, usedVia: null });
        tx.update(accountRef(redeemed.uid), { activation: redeemed.activation, ...redeemed.previous });
      });
      throw new HttpsError("internal", "Your password could not be saved. Please try again.");
    }
    return { email: redeemed.account.email, roles: normalizeRoles(redeemed.account.roles) };
  },
);
