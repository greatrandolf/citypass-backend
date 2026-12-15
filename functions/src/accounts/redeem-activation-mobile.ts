import { Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { callable } from "../lib/callable.js";
import { db } from "../lib/firebase.js";
import { hashDeviceSecret, hashPin, newDeviceId, newDeviceSecret, validatePin } from "../lib/pin.js";
import { hasAppRole, normalizeRoles } from "../lib/roles.js";
import type { RedeemMobileDto, StaffDeviceDoc } from "../lib/types.js";
import { cleanText } from "../lib/validation.js";
import { parseToken } from "./check-activation.js";
import {
  activationInvalid,
  consumeActivation,
  deviceRef,
  noAppRole,
  peekActivation,
  readDevices,
  readRedeemableActivation,
  revokeDevices,
  signInTokenFor,
} from "./store.js";

const MAX_LABEL = 80;

function deviceLabel(value: unknown): string {
  const label = typeof value === "string" ? cleanText(value).slice(0, MAX_LABEL) : "";
  return label || "Phone";
}

/**
 * Verifier activation (no sign-in needed): enrolls this phone for PIN sign-in. Stores
 * sha256(deviceSecret) and scrypt(pin), revokes the account's other phones (one phone per account),
 * consumes the token, and returns the device secret (once) plus a custom token to sign in with.
 *
 * The custom token is created before anything is written: if it cannot be created (e.g. the
 * runtime service account lacks Token Creator, as on staging until 2026-12-13), the activation
 * stays unused and the inspector can try again with the same QR.
 *
 * Accounts without an app role (ci-location-role D4) are refused with `no-app-role` before the
 * custom token is created and again inside the transaction: nothing is written, the token stays
 * unused (it still sets a web password) and the account's phones are not revoked.
 */
export const redeemActivationMobile = callable<{ token: string; pin: string; deviceLabel?: string }, RedeemMobileDto>(
  "redeemActivationMobile",
  async (request) => {
    const token = parseToken(request.data);
    // parseToken has checked that the data is a plain object.
    const data = request.data as unknown as Record<string, unknown>;
    const rule = validatePin(data.pin);
    if (rule) throw new HttpsError("invalid-argument", "Choose a different PIN.", { fieldErrors: { pin: rule } });
    const label = deviceLabel(data.deviceLabel);
    const pinHash = await hashPin(data.pin as string);
    const deviceId = newDeviceId();
    const deviceSecret = newDeviceSecret();
    const now = new Date();

    const peeked = await peekActivation(token, now);
    if (!hasAppRole(normalizeRoles(peeked.account.roles))) throw noAppRole();
    const uid = peeked.uid;
    const customToken = await signInTokenFor(uid);

    const redeemed = await db().runTransaction(async (tx) => {
      const found = await readRedeemableActivation(tx, token, now);
      // The token cannot change owner, but never sign in as anyone other than the account redeemed.
      if (found.uid !== uid) throw activationInvalid();
      if (!hasAppRole(normalizeRoles(found.account.roles))) throw noAppRole();
      const devices = await readDevices(tx, found.uid);
      revokeDevices(tx, devices, now);
      const device: StaffDeviceDoc = {
        uid: found.uid,
        label,
        createdAt: Timestamp.fromDate(now),
        secretHash: hashDeviceSecret(deviceSecret),
        pinHash,
        failedAttempts: 0,
        status: "active",
        lastSignInAt: null,
        revokedAt: null,
      };
      tx.set(deviceRef(deviceId), device);
      return { uid: found.uid, account: consumeActivation(tx, found, "mobile", now) };
    });

    return {
      uid: redeemed.uid,
      deviceId,
      deviceSecret,
      customToken,
      name: redeemed.account.name,
      email: redeemed.account.email,
      roles: normalizeRoles(redeemed.account.roles),
    };
  },
);
