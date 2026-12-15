/**
 * ci-location-role AC9 / AC11 (logic): a correct PIN for an account with no app role resets the
 * counter, keeps the device enrolled and never creates a sign-in token. Firestore and Auth are
 * in-memory fakes. Synthetic data only.
 */
import type { CallableRequest } from "firebase-functions/v2/https";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashDeviceSecret, hashPin, newDeviceId, newDeviceSecret } from "../../src/lib/pin.js";
// vitest hoists the vi.mock calls below above these imports, so the function loads with the fakes.
import { signInWithPin } from "../../src/accounts/sign-in-with-pin.js";

const UID = "pin-test-uid";
const PIN = "735102";
const DEVICE_ID = newDeviceId();
const SECRET = newDeviceSecret();

const fake = vi.hoisted(() => ({
  docs: {} as Record<string, Record<string, unknown>>,
  updates: [] as { path: string; changes: Record<string, unknown> }[],
  tokensCreated: [] as string[],
}));

vi.mock("firebase-functions/logger", () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn() }));

vi.mock("firebase-admin/auth", () => ({
  getAuth: () => ({
    async getUser(uid: string) {
      return { uid };
    },
    async createCustomToken(uid: string) {
      fake.tokensCreated.push(uid);
      return `custom-token-for-${uid}`;
    },
  }),
}));

vi.mock("../../src/lib/firebase.js", () => {
  const docRef = (collection: string, id: string) => ({
    path: `${collection}/${id}`,
    async get() {
      const data = fake.docs[`${collection}/${id}`];
      return { exists: !!data, data: () => data };
    },
  });
  const db = {
    collection: (collection: string) => ({ doc: (id: string) => docRef(collection, id) }),
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const tx = {
        get: (ref: { get: () => Promise<unknown> }) => ref.get(),
        update: (ref: { path: string }, changes: Record<string, unknown>) => {
          fake.updates.push({ path: ref.path, changes });
          Object.assign(fake.docs[ref.path], changes);
        },
      };
      return fn(tx);
    },
  };
  return { db: () => db };
});

const call = (pin: string) =>
  (signInWithPin as unknown as { run: (r: CallableRequest) => Promise<unknown> }).run({
    data: { deviceId: DEVICE_ID, deviceSecret: SECRET, pin },
    rawRequest: {} as never,
    acceptsStreaming: false,
  } as CallableRequest);

let pinHash = "";
beforeAll(async () => {
  pinHash = await hashPin(PIN);
});

function seed(roles: string[] | undefined) {
  fake.docs = {
    [`staffDevices/${DEVICE_ID}`]: {
      uid: UID,
      label: "Phone",
      secretHash: hashDeviceSecret(SECRET),
      pinHash,
      failedAttempts: 2,
      status: "active",
      lastSignInAt: null,
      revokedAt: null,
    },
    [`officers/${UID}`]: { name: "Test", email: "t@example.test", active: true, ...(roles ? { roles } : {}) },
  };
  fake.updates = [];
  fake.tokensCreated = [];
}

beforeEach(() => seed(["officer"]));

describe("signInWithPin app-role check (ci-location-role AC9, AC11)", () => {
  it.each([[["officer"]], [["admin"]], [["superAdmin"]], [undefined]])(
    "roles %j: a correct PIN is no-app-role, the counter resets, no token, device stays active",
    async (roles) => {
      seed(roles);
      await expect(call(PIN)).rejects.toMatchObject({ code: "failed-precondition", details: { reason: "no-app-role" } });
      expect(fake.tokensCreated).toEqual([]);
      const device = fake.docs[`staffDevices/${DEVICE_ID}`];
      expect(device).toMatchObject({ failedAttempts: 0, status: "active", lastSignInAt: null });
    },
  );

  it("a wrong PIN still counts and is wrong-pin (the role state is never revealed)", async () => {
    await expect(call("918273")).rejects.toMatchObject({ code: "permission-denied", details: { reason: "wrong-pin" } });
    expect(fake.docs[`staffDevices/${DEVICE_ID}`]).toMatchObject({ failedAttempts: 3 });
    expect(fake.tokensCreated).toEqual([]);
  });

  it("once ciLocation is granted again the same PIN signs in", async () => {
    await expect(call(PIN)).rejects.toMatchObject({ details: { reason: "no-app-role" } });
    (fake.docs[`officers/${UID}`] as { roles: string[] }).roles = ["officer", "ciLocation"];
    await expect(call(PIN)).resolves.toEqual({ customToken: `custom-token-for-${UID}` });
    expect(fake.tokensCreated).toEqual([UID]);
  });
});
