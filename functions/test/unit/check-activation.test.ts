/**
 * ci-location-role AC7 (logic): `checkActivation`'s optional `channel`. The mobile channel (the app)
 * refuses accounts without an app role after the token is validated; the web channel (the portal,
 * the default) is unchanged. Firestore is an in-memory fake. Synthetic data only.
 */
import { Timestamp } from "firebase-admin/firestore";
import type { CallableRequest } from "firebase-functions/v2/https";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hashToken } from "../../src/lib/activation.js";
// vitest hoists the vi.mock calls below above these imports, so the function loads with the fakes.
import { checkActivation, parseChannel } from "../../src/accounts/check-activation.js";

const TOKEN = "c".repeat(43);
const UID = "account-test-uid";

const fake = vi.hoisted(() => ({ docs: {} as Record<string, Record<string, unknown>> }));

vi.mock("firebase-functions/logger", () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn() }));

vi.mock("../../src/lib/firebase.js", () => {
  const db = {
    collection: (collection: string) => ({
      doc: (id: string) => ({
        id,
        async get() {
          const data = fake.docs[`${collection}/${id}`];
          return { exists: !!data, data: () => data };
        },
      }),
    }),
  };
  return { db: () => db };
});

const call = (data: Record<string, unknown>) =>
  (checkActivation as unknown as { run: (r: CallableRequest) => Promise<unknown> }).run({
    data,
    rawRequest: {} as never,
    acceptsStreaming: false,
  } as CallableRequest);

function seed(roles: string[]) {
  const hash = hashToken(TOKEN);
  const later = Timestamp.fromMillis(Date.now() + 86_400_000);
  fake.docs = {
    [`activationTokens/${hash}`]: { uid: UID, createdAt: Timestamp.now(), createdBy: "sa", expiresAt: later, usedAt: null, usedVia: null, revokedAt: null },
    [`officers/${UID}`]: { name: "Test Account", email: "account@example.test", roles, active: true, activation: { tokenHash: hash, expiresAt: later } },
  };
}

beforeEach(() => seed(["officer"]));

describe("parseChannel", () => {
  it("defaults to web; accepts mobile and web; anything else is invalid-argument", () => {
    expect(parseChannel({ token: TOKEN })).toBe("web");
    expect(parseChannel({ token: TOKEN, channel: null })).toBe("web");
    expect(parseChannel({ token: TOKEN, channel: "web" })).toBe("web");
    expect(parseChannel({ token: TOKEN, channel: "mobile" })).toBe("mobile");
    for (const channel of ["x", "MOBILE", 1, true]) {
      expect(() => parseChannel({ token: TOKEN, channel })).toThrow(expect.objectContaining({ code: "invalid-argument" }));
    }
  });
});

describe("checkActivation channel (AC7)", () => {
  it("an officer-only account previews on the web channel (default or explicit)", async () => {
    await expect(call({ token: TOKEN })).resolves.toMatchObject({ roles: ["officer"] });
    await expect(call({ token: TOKEN, channel: "web" })).resolves.toMatchObject({ roles: ["officer"] });
  });

  it("an officer-only account is no-app-role on the mobile channel", async () => {
    await expect(call({ token: TOKEN, channel: "mobile" })).rejects.toMatchObject({
      code: "failed-precondition",
      details: { reason: "no-app-role" },
    });
  });

  it("a ciLocation-only account previews on the mobile channel", async () => {
    seed(["ciLocation"]);
    await expect(call({ token: TOKEN, channel: "mobile" })).resolves.toMatchObject({ roles: ["ciLocation"] });
  });

  it("an unknown token is activation-invalid on both channels; a bad channel is invalid-argument", async () => {
    for (const channel of ["web", "mobile"]) {
      await expect(call({ token: "d".repeat(43), channel })).rejects.toMatchObject({ details: { reason: "activation-invalid" } });
    }
    await expect(call({ token: TOKEN, channel: "x" })).rejects.toMatchObject({ code: "invalid-argument" });
  });
});
