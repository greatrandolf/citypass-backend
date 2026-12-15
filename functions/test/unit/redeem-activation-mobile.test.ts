/**
 * redeemActivationMobile creates the sign-in token before it writes anything: when the token
 * cannot be created (staging lacked Token Creator until 2026-12-13, and inspectors' activation QRs
 * were used up with no sign-in), the activation stays usable and no PIN or phone is saved.
 * Firestore and Auth are in-memory fakes. Synthetic data only.
 */
import { Timestamp } from "firebase-admin/firestore";
import type { CallableRequest } from "firebase-functions/v2/https";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hashToken } from "../../src/lib/activation.js";
// vitest hoists the vi.mock calls below above these imports, so the function loads with the fakes.
import { redeemActivationMobile } from "../../src/accounts/redeem-activation-mobile.js";

const TOKEN = "a".repeat(43);
const UID = "inspector-test-uid";

const fake = vi.hoisted(() => ({
  docs: {} as Record<string, Record<string, unknown>>,
  writes: [] as { kind: string; path: string }[],
  tokenError: null as Error | null,
  tokensCreated: [] as string[],
  authUsers: new Set<string>(),
}));

vi.mock("firebase-functions/logger", () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn() }));

vi.mock("firebase-admin/auth", () => ({
  getAuth: () => ({
    async getUser(uid: string) {
      if (!fake.authUsers.has(uid)) throw Object.assign(new Error("no user"), { code: "auth/user-not-found" });
      return { uid };
    },
    async createCustomToken(uid: string) {
      if (fake.tokenError) throw fake.tokenError;
      fake.tokensCreated.push(uid);
      return `custom-token-for-${uid}`;
    },
  }),
}));

vi.mock("../../src/lib/firebase.js", () => {
  const docRef = (collection: string, id: string) => ({
    id,
    path: `${collection}/${id}`,
    async get() {
      const data = fake.docs[`${collection}/${id}`];
      return { exists: !!data, data: () => data };
    },
  });
  const db = {
    collection: (collection: string) => ({
      doc: (id: string) => docRef(collection, id),
      where() {
        return { kind: "query" };
      },
    }),
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const pending: { kind: string; path: string }[] = [];
      const tx = {
        get: async (ref: { get?: () => Promise<unknown> }) => (ref.get ? ref.get() : { docs: [] }),
        set: (ref: { path: string }) => pending.push({ kind: "set", path: ref.path }),
        update: (ref: { path: string }) => pending.push({ kind: "update", path: ref.path }),
      };
      const result = await fn(tx);
      fake.writes.push(...pending);
      return result;
    },
  };
  return { db: () => db };
});

const call = (data: Record<string, unknown>) =>
  (redeemActivationMobile as unknown as { run: (r: CallableRequest) => Promise<unknown> }).run({
    data,
    rawRequest: {} as never,
    acceptsStreaming: false,
  } as CallableRequest);

beforeEach(() => {
  const hash = hashToken(TOKEN);
  const later = Timestamp.fromMillis(Date.now() + 86_400_000);
  fake.docs = {};
  fake.writes = [];
  fake.tokenError = null;
  fake.tokensCreated = [];
  fake.authUsers = new Set([UID]);
  const token = { uid: UID, createdAt: Timestamp.now(), createdBy: "officer", expiresAt: later, usedAt: null, usedVia: null, revokedAt: null };
  const account = { name: "Test Inspector", email: "inspector@example.test", roles: ["inspector"], active: true, activation: { tokenHash: hash, expiresAt: later } };
  fake.docs[`activationTokens/${hash}`] = token;
  fake.docs[`officers/${UID}`] = account;
});

describe("redeemActivationMobile token order", () => {
  it("writes nothing and keeps the activation usable when the sign-in token cannot be created", async () => {
    fake.tokenError = new Error("Permission 'iam.serviceAccounts.signBlob' denied");
    await expect(call({ token: TOKEN, pin: "735102" })).rejects.toThrow();
    expect(fake.writes).toEqual([]);
    // The same QR works once token creation works again.
    fake.tokenError = null;
    const result = (await call({ token: TOKEN, pin: "735102" })) as { uid: string; customToken: string };
    expect(result).toMatchObject({ uid: UID, customToken: `custom-token-for-${UID}` });
    expect(fake.writes.some((w) => w.kind === "update" && w.path.endsWith(hashToken(TOKEN)))).toBe(true);
  });

  it("an unknown activation fails before any sign-in token is created", async () => {
    await expect(call({ token: "b".repeat(43), pin: "735102" })).rejects.toMatchObject({ code: "failed-precondition" });
    expect(fake.tokensCreated).toEqual([]);
    expect(fake.writes).toEqual([]);
  });

  it("an account with no Auth user is refused clearly and the activation stays usable", async () => {
    fake.authUsers.clear();
    await expect(call({ token: TOKEN, pin: "735102" })).rejects.toMatchObject({
      code: "failed-precondition",
      details: { reason: "auth-user-missing" },
    });
    expect(fake.tokensCreated).toEqual([]);
    expect(fake.writes).toEqual([]);
  });
});

describe("redeemActivationMobile app-role check (ci-location-role AC8, AC11)", () => {
  it.each([[["officer"]], [["admin", "officer"]], [["superAdmin"]], [[]]])(
    "%j: no-app-role, no sign-in token, nothing written",
    async (roles) => {
      fake.docs[`officers/${UID}`] = { ...fake.docs[`officers/${UID}`], roles };
      await expect(call({ token: TOKEN, pin: "735102" })).rejects.toMatchObject({
        code: "failed-precondition",
        details: { reason: "no-app-role" },
      });
      expect(fake.tokensCreated).toEqual([]);
      expect(fake.writes).toEqual([]);
    },
  );

  it("a ciLocation-only account enrolls and gets its roles back", async () => {
    fake.docs[`officers/${UID}`] = { ...fake.docs[`officers/${UID}`], roles: ["ciLocation"] };
    await expect(call({ token: TOKEN, pin: "735102" })).resolves.toMatchObject({ uid: UID, roles: ["ciLocation"] });
    expect(fake.tokensCreated).toEqual([UID]);
  });

  it("an expired token for an account without an app role is still activation-invalid", async () => {
    const hash = hashToken(TOKEN);
    fake.docs[`officers/${UID}`] = { ...fake.docs[`officers/${UID}`], roles: ["officer"] };
    fake.docs[`activationTokens/${hash}`] = { ...fake.docs[`activationTokens/${hash}`], expiresAt: Timestamp.fromMillis(Date.now() - 1000) };
    await expect(call({ token: TOKEN, pin: "735102" })).rejects.toMatchObject({ details: { reason: "activation-invalid" } });
    expect(fake.tokensCreated).toEqual([]);
  });
});
