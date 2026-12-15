import { Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { callable } from "../lib/callable.js";
import { db } from "../lib/firebase.js";
import {
  afterFailedAttempt,
  attemptsLeft,
  DEVICE_ID_FORMAT,
  DEVICE_SECRET_FORMAT,
  secretMatches,
  validatePin,
  verifyPin,
} from "../lib/pin.js";
import { hasAppRole, normalizeRoles } from "../lib/roles.js";
import type { AccountDoc, SignInWithPinDto, StaffDeviceDoc } from "../lib/types.js";
import { isPlainObject } from "../lib/validation.js";
import { accountRef, deviceRef, noAppRole, signInTokenFor } from "./store.js";

export type SignInWithPinRequest = { deviceId: string; deviceSecret: string; pin: string };

const NOT_ENROLLED = "This phone is no longer set up. Ask your administrator for a new activation QR.";
const LOCKED = "Too many wrong PINs. Ask your administrator for a new activation QR.";

function parseRequest(data: unknown): SignInWithPinRequest {
  if (
    !isPlainObject(data) ||
    typeof data.deviceId !== "string" ||
    !DEVICE_ID_FORMAT.test(data.deviceId) ||
    typeof data.deviceSecret !== "string" ||
    !DEVICE_SECRET_FORMAT.test(data.deviceSecret) ||
    typeof data.pin !== "string" ||
    !/^[0-9]{6}$/.test(data.pin)
  ) {
    throw new HttpsError("invalid-argument", "Enter your 6-digit PIN.");
  }
  return { deviceId: data.deviceId, deviceSecret: data.deviceSecret, pin: data.pin };
}

type Outcome =
  | { kind: "ok"; uid: string }
  | { kind: "not-enrolled" }
  | { kind: "locked" }
  | { kind: "wrong"; left: number }
  | { kind: "no-app-role" };

/**
 * Daily Verifier sign-in with the device secret + PIN (no sign-in needed). The attempt counter is
 * updated in a transaction; the 5th consecutive wrong PIN locks the phone until an admin
 * regenerates the activation. Unknown/revoked devices, a bad secret or an inactive account are all
 * `device-not-enrolled` and never change a counter.
 *
 * A correct PIN for an account that no longer holds an app role (ci-location-role Q6) resets the
 * counter but issues no token: `failed-precondition` `no-app-role`. `lastSignInAt` is not set and the
 * device stays enrolled, so the phone signs in again once a role is granted back. A legacy doc
 * without `roles` counts as having no app role.
 */
export const signInWithPin = callable<SignInWithPinRequest, SignInWithPinDto>("signInWithPin", async (request) => {
  const input = parseRequest(request.data);
  const now = new Date();

  const outcome = await db().runTransaction<Outcome>(async (tx) => {
    const ref = deviceRef(input.deviceId);
    const snap = await tx.get(ref);
    const device = snap.exists ? (snap.data() as StaffDeviceDoc) : null;
    if (!device || !secretMatches(input.deviceSecret, device.secretHash) || device.status === "revoked") {
      return { kind: "not-enrolled" };
    }
    const accountSnap = await tx.get(accountRef(device.uid));
    const account = accountSnap.exists ? (accountSnap.data() as AccountDoc) : null;
    if (!account || account.active !== true) return { kind: "not-enrolled" };
    if (device.status === "locked") return { kind: "locked" };
    // A weak PIN (e.g. 000000) can never have been enrolled, so it only counts as wrong.
    const ok = validatePin(input.pin) === null && (await verifyPin(input.pin, device.pinHash));
    if (ok) {
      if (!hasAppRole(normalizeRoles(account.roles))) {
        tx.update(ref, { failedAttempts: 0 });
        return { kind: "no-app-role" };
      }
      tx.update(ref, { failedAttempts: 0, lastSignInAt: Timestamp.fromDate(now) });
      return { kind: "ok", uid: device.uid };
    }
    const next = afterFailedAttempt(device);
    tx.update(ref, next);
    return next.status === "locked" ? { kind: "locked" } : { kind: "wrong", left: attemptsLeft(next.failedAttempts) };
  });

  switch (outcome.kind) {
    case "ok":
      return { customToken: await signInTokenFor(outcome.uid) };
    case "wrong":
      throw new HttpsError("permission-denied", "Incorrect PIN.", { reason: "wrong-pin", attemptsLeft: outcome.left });
    case "locked":
      throw new HttpsError("failed-precondition", LOCKED, { reason: "device-locked" });
    case "not-enrolled":
      throw new HttpsError("failed-precondition", NOT_ENROLLED, { reason: "device-not-enrolled" });
    case "no-app-role":
      throw noAppRole();
  }
});
