import { getAuth } from "firebase-admin/auth";
import { Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { callable } from "../lib/callable.js";
import { db } from "../lib/firebase.js";
import { hashDeviceSecret, hashPin, newDeviceId, newDeviceSecret, validatePin } from "../lib/pin.js";
import { normalizeRoles } from "../lib/roles.js";
import type { RedeemMobileDto, StaffDeviceDoc } from "../lib/types.js";
import { cleanText } from "../lib/validation.js";
import { parseToken } from "./check-activation.js";
import { consumeActivation, deviceRef, readDevices, readRedeemableActivation, revokeDevices } from "./store.js";

const MAX_LABEL = 80;

function deviceLabel(value: unknown): string {
  const label = typeof value === "string" ? cleanText(value).slice(0, MAX_LABEL) : "";
  return label || "Phone";
}

/**
 * Verifier activation (no sign-in needed): enrolls this phone for PIN sign-in. Stores
 * sha256(deviceSecret) and scrypt(pin), revokes the account's other phones (one phone per account),
 * consumes the token, and returns the device secret (once) plus a custom token to sign in with.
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

    const redeemed = await db().runTransaction(async (tx) => {
      const found = await readRedeemableActivation(tx, token, now);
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

    const customToken = await getAuth().createCustomToken(redeemed.uid);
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
