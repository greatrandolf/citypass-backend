/** Shared Firestore/Auth updates for the account callables: claims, activation tokens, devices. */
import { getAuth } from "firebase-admin/auth";
import { Timestamp, type DocumentReference, type Transaction } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import {
  ACTIVATION_INVALID_MESSAGE,
  ACTIVATION_INVALID_REASON,
  activationState,
  hashToken,
  newActivationToken,
} from "../lib/activation.js";
import { ACTIVATION_TTL_MS, COLLECTIONS } from "../lib/config.js";
import { db } from "../lib/firebase.js";
import {
  NO_APP_ROLE_MESSAGE,
  NO_APP_ROLE_REASON,
  TIER_ROLES,
  type AccountRole,
  type Claims,
} from "../lib/roles.js";
import type {
  AccountActivation,
  AccountDoc,
  ActivationDto,
  ActivationTokenDoc,
  StaffDeviceDoc,
} from "../lib/types.js";

export const accountRef = (uid: string) => db().collection(COLLECTIONS.officers).doc(uid) as DocumentReference<AccountDoc>;
export const tokenRef = (hash: string) =>
  db().collection(COLLECTIONS.activationTokens).doc(hash) as DocumentReference<ActivationTokenDoc>;
export const deviceRef = (id: string) => db().collection(COLLECTIONS.staffDevices).doc(id) as DocumentReference<StaffDeviceDoc>;

/** One error for unknown, used, revoked and expired tokens; `details.reason` is the only hint. */
export function activationInvalid(): HttpsError {
  return new HttpsError("failed-precondition", ACTIVATION_INVALID_MESSAGE, { reason: ACTIVATION_INVALID_REASON });
}

/** An account without an app role on the app channel (ci-location-role D4). */
export function noAppRole(): HttpsError {
  return new HttpsError("failed-precondition", NO_APP_ROLE_MESSAGE, { reason: NO_APP_ROLE_REASON });
}

/**
 * Audit fields for a role change: `adminGrantedBy` / `adminGrantedAt` when `after` adds a tier role
 * (TIER_ROLES) that `before` did not have; nothing otherwise.
 */
export function tierAudit(
  before: readonly AccountRole[],
  after: readonly AccountRole[],
  by: string,
  at: Timestamp,
): Pick<AccountDoc, "adminGrantedBy" | "adminGrantedAt"> {
  const added = TIER_ROLES.some((role) => after.includes(role) && !before.includes(role));
  return added ? { adminGrantedBy: by, adminGrantedAt: at } : {};
}

/** Merges role claims into the user's existing claims with `update` (which keeps unrelated keys). */
export async function syncClaims(uid: string, update: (existing: Claims) => Claims): Promise<void> {
  const user = await getAuth().getUser(uid);
  await getAuth().setCustomUserClaims(uid, update((user.customClaims ?? {}) as Claims));
}

/**
 * Issues a new activation token inside `tx`: writes `activationTokens/{hash}` and revokes the
 * account's previous live token (if any). The caller writes the returned `activation` field onto
 * the account doc in the same transaction. All reads must already be done (Firestore rule).
 */
export function issueActivation(
  tx: Transaction,
  uid: string,
  by: string,
  now: Date,
  previous: AccountActivation | null | undefined,
): { activation: AccountActivation; dto: ActivationDto } {
  const token = newActivationToken();
  const tokenHash = hashToken(token);
  const createdAt = Timestamp.fromDate(now);
  const expiresAt = Timestamp.fromMillis(now.getTime() + ACTIVATION_TTL_MS);
  if (previous?.tokenHash) {
    // The previous token doc was written with the activation field, so it exists; merge is safe.
    tx.set(tokenRef(previous.tokenHash), { revokedAt: createdAt }, { merge: true });
  }
  tx.set(tokenRef(tokenHash), {
    uid,
    createdAt,
    createdBy: by,
    expiresAt,
    usedAt: null,
    usedVia: null,
    revokedAt: null,
  });
  return {
    activation: { tokenHash, expiresAt, createdAt, createdBy: by },
    dto: { token, expiresAt: expiresAt.toDate().toISOString() },
  };
}

/** Reads the account's devices inside `tx` (all reads before writes). */
export async function readDevices(tx: Transaction, uid: string) {
  const snap = await tx.get(db().collection(COLLECTIONS.staffDevices).where("uid", "==", uid));
  return snap.docs.map((d) => ({ id: d.id, ref: d.ref as DocumentReference<StaffDeviceDoc>, data: d.data() as StaffDeviceDoc }));
}

/** Marks every non-revoked device in `devices` (except `keepId`) as revoked. */
export function revokeDevices(
  tx: Transaction,
  devices: Awaited<ReturnType<typeof readDevices>>,
  now: Date,
  keepId?: string,
): void {
  for (const device of devices) {
    if (device.id === keepId || device.data.status === "revoked") continue;
    tx.update(device.ref, { status: "revoked", revokedAt: Timestamp.fromDate(now) });
  }
}

/** The account's current (non-revoked) device: the newest active or locked one. */
export function currentDevice(devices: readonly { data: StaffDeviceDoc }[]): StaffDeviceDoc | null {
  const live = devices.map((d) => d.data).filter((d) => d.status !== "revoked");
  live.sort((a, b) => b.createdAt.toMillis() - a.createdAt.toMillis());
  return live[0] ?? null;
}

/** Live device per uid for the account list (one query over non-revoked devices). */
export async function currentDevicesByUid(): Promise<Map<string, StaffDeviceDoc>> {
  const snap = await db().collection(COLLECTIONS.staffDevices).where("status", "in", ["active", "locked"]).get();
  const byUid = new Map<string, StaffDeviceDoc>();
  for (const doc of snap.docs) {
    const device = doc.data() as StaffDeviceDoc;
    const seen = byUid.get(device.uid);
    if (!seen || seen.createdAt.toMillis() < device.createdAt.toMillis()) byUid.set(device.uid, device);
  }
  return byUid;
}

/**
 * Reads and checks an activation token inside `tx` (all reads first). Throws the single
 * `activation-invalid` error for unknown, used, revoked or expired tokens and inactive accounts.
 */
export async function readRedeemableActivation(tx: Transaction, token: string, now: Date) {
  const hash = hashToken(token);
  const tokenSnap = await tx.get(tokenRef(hash));
  const tokenDoc = tokenSnap.exists ? (tokenSnap.data() as ActivationTokenDoc) : null;
  if (!tokenDoc) throw activationInvalid();
  const accountSnap = await tx.get(accountRef(tokenDoc.uid));
  const account = accountSnap.exists ? (accountSnap.data() as AccountDoc) : null;
  if (activationState(tokenDoc, account, hash, now) !== "ok" || !account) throw activationInvalid();
  return { hash, uid: tokenDoc.uid, account };
}

/** Shown when an account has no Firebase Auth user to sign in as. */
export const SIGN_IN_USER_MISSING = "This account can't sign in yet. Ask an administrator to check it in Accounts.";

/**
 * A custom token for `uid`, only when its Firebase Auth user exists. `createCustomToken` alone
 * succeeds for any uid, and signing in with it would then create a bare user with no role claims
 * (the app then says "not authorized" after the activation was already used).
 */
export async function signInTokenFor(uid: string): Promise<string> {
  try {
    await getAuth().getUser(uid);
  } catch (error) {
    if ((error as { code?: string }).code === "auth/user-not-found") {
      throw new HttpsError("failed-precondition", SIGN_IN_USER_MISSING, { reason: "auth-user-missing" });
    }
    throw error;
  }
  return getAuth().createCustomToken(uid);
}

/**
 * The account an activation token is for (outside a transaction, nothing written), so a sign-in
 * token can be created before the activation is consumed and the app-role check can run before it.
 * Unknown, used, revoked and expired tokens fail with the single `activation-invalid` error; the
 * transaction checks the token again.
 */
export async function peekActivation(token: string, now: Date): Promise<{ uid: string; account: AccountDoc }> {
  const hash = hashToken(token);
  const snap = await tokenRef(hash).get();
  const doc = snap.exists ? (snap.data() as ActivationTokenDoc) : null;
  if (!doc) throw activationInvalid();
  const accountSnap = await accountRef(doc.uid).get();
  const account = accountSnap.exists ? (accountSnap.data() as AccountDoc) : null;
  if (!account || activationState(doc, account, hash, now) !== "ok") throw activationInvalid();
  return { uid: doc.uid, account };
}

/** Writes the redemption: token used (single use) and the account's activation cleared. */
export function consumeActivation(
  tx: Transaction,
  redeemed: { hash: string; uid: string; account: AccountDoc },
  via: "web" | "mobile",
  now: Date,
  extra: Partial<AccountDoc> = {},
): AccountDoc {
  const at = Timestamp.fromDate(now);
  tx.update(tokenRef(redeemed.hash), { usedAt: at, usedVia: via });
  const changes: Partial<AccountDoc> = {
    activation: null,
    ...(redeemed.account.activatedAt ? {} : { activatedAt: at }),
    ...extra,
  };
  tx.update(accountRef(redeemed.uid), changes);
  return { ...redeemed.account, ...changes };
}
