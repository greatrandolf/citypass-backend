/**
 * ci-location-live-view Addendum B5, B6, B7: `setVerifiedLocation` with an injected fake geocoder.
 * Firestore, Storage and the signing key are in-memory fakes; no test reaches the network (a global
 * `fetch` that fails the test guards it). Synthetic data only.
 */
import { generateKeyPairSync } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import type { CallableRequest } from "firebase-functions/v2/https";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReverseGeocoder } from "../../src/lib/reverse-geocode.js";
import type { VendorDoc } from "../../src/lib/types.js";
// vitest hoists the vi.mock calls below above these imports, so the function loads with the fakes.
import { setVerifiedLocation, setVerifiedLocationFor } from "../../src/vendors/set-verified-location.js";

const VID = "CEB-VND-2026-0207";

const fake = vi.hoisted(() => ({
  docs: {} as Record<string, Record<string, unknown>>,
  updates: [] as Record<string, unknown>[],
  history: [] as Record<string, unknown>[],
  /** Ordered events: photo write start/end, geocode start/end, transaction start/end. */
  events: [] as string[],
  /** Makes the next store photo writes fail. */
  photoWriteFails: false,
  token: "",
}));

vi.mock("firebase-functions/logger", () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn() }));

vi.mock("../../src/lib/firebase.js", () => {
  const vendorRef = (id: string) => ({
    id,
    async get() {
      const data = fake.docs[id];
      return { exists: !!data, data: () => data };
    },
    collection: () => ({ doc: () => ({ id: "history1", kind: "history" }) }),
  });
  const db = {
    collection: () => ({ doc: vendorRef }),
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      fake.events.push("tx:start");
      const updates: Record<string, unknown>[] = [];
      const history: Record<string, unknown>[] = [];
      const tx = {
        get: (ref: { get: () => Promise<unknown> }) => ref.get(),
        update: (_ref: unknown, changes: Record<string, unknown>) => updates.push(changes),
        create: (_ref: unknown, data: Record<string, unknown>) => history.push(data),
      };
      const result = await fn(tx);
      fake.updates.push(...updates);
      fake.history.push(...history);
      fake.events.push("tx:end");
      return result;
    },
  };
  return {
    db: () => db,
    loadOfficer: async () => ({ name: "Test Inspector", email: "i@example.test", desk: "D", deskPrinter: "P", active: true }),
  };
});

vi.mock("../../src/lib/secrets.js", async () => {
  const { buildKeyRing, loadSigningKey, signQrToken } = await import("../../src/lib/qr-token.js");
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = loadSigningKey(privateKey.export({ type: "pkcs8", format: "pem" }).toString());
  fake.token = signQrToken(key, { id: "CEB-VND-2026-0207", exp: "2099-01-01" });
  const ring = buildKeyRing(key);
  return { QR_SIGNING_PRIVATE_KEY: { name: "QR_SIGNING_PRIVATE_KEY" }, signingKey: () => key, keyRing: () => ring };
});

vi.mock("firebase-admin/storage", () => ({
  getStorage: () => ({
    bucket: () => ({
      file: () => ({
        save: async () => {
          fake.events.push("photo:start");
          if (fake.photoWriteFails) throw new Error("storage unavailable");
          fake.events.push("photo:end");
        },
        delete: async () => undefined,
      }),
    }),
  }),
}));

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64");
const STORED_ADDRESS = "Test Street 1, Test Barangay";

function stored(): VendorDoc {
  return {
    id: VID,
    fullName: "Test Vendor Alpha",
    fullNameKey: "test vendor alpha",
    associationCode: "TVA",
    associationName: "TEST VENDORS ASSOCIATION",
    businessType: "Dry goods",
    businessAddress: STORED_ADDRESS,
    contactNumber: "09170005001",
    sex: "F",
    birthDate: null,
    civilStatus: null,
    birthPlace: null,
    residentialAddress: null,
    registeredBarangay: null,
    expiryDate: "2099-01-01",
    photoPath: null,
    issuedAt: Timestamp.fromDate(new Date("2026-11-03T01:00:00Z")),
    issuedBy: "officer1",
    source: "manual",
    status: "active",
    qrToken: fake.token,
    businessLocation: null,
  };
}

function request(patch: Record<string, unknown> = {}, claims: Record<string, unknown> = { ciLocation: true }) {
  const uid = "inspector1";
  return {
    data: {
      token: fake.token,
      lat: 10.2934,
      lng: 123.9012,
      accuracyM: 12,
      storePhoto: { contentType: "image/jpeg", data: JPEG },
      expectedLocation: null,
      ...patch,
    },
    auth: { uid, rawToken: "t", token: { uid, ...claims } },
    rawRequest: {},
    acceptsStreaming: false,
  } as unknown as CallableRequest<never>;
}

/** A geocoder that records when it runs, relative to the transaction. */
function recording(answer: () => Promise<string | null>): ReverseGeocoder & { calls: number } {
  const geocoder = Object.assign(
    async () => {
      geocoder.calls += 1;
      fake.events.push("geocode:start");
      try {
        return await answer();
      } finally {
        fake.events.push("geocode:end");
      }
    },
    { calls: 0 },
  );
  return geocoder;
}

beforeAll(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("network access in a unit test");
  });
});
afterAll(() => vi.unstubAllGlobals());

beforeEach(async () => {
  // Load the mocked secrets (signs the token) before the stored vendor is built.
  await import("../../src/lib/secrets.js");
  fake.docs = { [VID]: stored() as unknown as Record<string, unknown> };
  fake.updates = [];
  fake.history = [];
  fake.events = [];
  fake.photoWriteFails = false;
});

describe("setVerifiedLocation role (ci-location-role D2)", () => {
  it("inspector alone is refused before any lookup or write; ciLocation passes", async () => {
    const geocoder = recording(async () => "12 Test Road");
    await expect(setVerifiedLocationFor(request({}, { inspector: true }), { geocoder })).rejects.toMatchObject({
      code: "permission-denied",
    });
    expect(geocoder.calls).toBe(0);
    expect(fake.events).toEqual([]);
    expect(fake.updates).toEqual([]);
    await expect(setVerifiedLocationFor(request(), { geocoder })).resolves.toMatchObject({ source: "on-site" });
  });
});

describe("setVerifiedLocation address lookup", () => {
  it("B5: a found address is written with addressSource lookup; the history keeps the previous address", async () => {
    const geocoder = recording(async () => "12 Test Road, Test Sitio, Cebu City");
    const result = await setVerifiedLocationFor(request(), { geocoder });
    expect(geocoder.calls).toBe(1);
    expect(fake.updates).toHaveLength(1);
    expect(fake.updates[0]).toMatchObject({
      businessLocation: "10.293400,123.901200",
      businessAddress: "12 Test Road, Test Sitio, Cebu City",
      locationVerification: { method: "on-site", addressSource: "lookup", accuracyM: 12 },
    });
    expect(fake.history).toEqual([
      expect.objectContaining({ method: "on-site", previous: null, next: "10.293400,123.901200", previousAddress: STORED_ADDRESS }),
    ]);
    expect(result).toMatchObject({ source: "on-site", location: { lat: 10.2934, lng: 123.9012 } });
    // The inspector's DTO still carries no address.
    expect(JSON.stringify(result)).not.toContain("Test Road");
  });

  it.each([
    ["fails", async () => Promise.reject(new Error("HTTP 503"))],
    ["times out", async () => Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }))],
    ["returns nothing", async () => null],
  ])("B6: when the lookup %s the location saves, the address is unchanged and addressSource is kept", async (_label, answer) => {
    const geocoder = recording(answer);
    await expect(setVerifiedLocationFor(request(), { geocoder })).resolves.toMatchObject({ source: "on-site" });
    expect(fake.updates).toHaveLength(1);
    expect(fake.updates[0]).not.toHaveProperty("businessAddress");
    expect(fake.updates[0]).toMatchObject({ businessLocation: "10.293400,123.901200", locationVerification: { addressSource: "kept" } });
    expect(fake.history[0]).toMatchObject({ previousAddress: STORED_ADDRESS });
  });

  it("B6: with the lookup off (null geocoder) the address is kept", async () => {
    await setVerifiedLocationFor(request(), { geocoder: null });
    expect(fake.updates[0]).not.toHaveProperty("businessAddress");
    expect(fake.updates[0]).toMatchObject({ locationVerification: { addressSource: "kept" } });
  });

  it("B7: the lookup starts after the photo is stored, settles before the transaction starts and is never called inside it", async () => {
    let release: (value: string) => void = () => undefined;
    const geocoder = recording(() => new Promise<string>((resolve) => (release = resolve)));
    const pending = setVerifiedLocationFor(request(), { geocoder });
    await vi.waitFor(() => expect(fake.events).toContain("geocode:start"));
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.events).not.toContain("tx:start");
    release("12 Test Road, Cebu City");
    await pending;
    expect(fake.events).toEqual(["photo:start", "photo:end", "geocode:start", "geocode:end", "tx:start", "tx:end"]);
    expect(geocoder.calls).toBe(1);
  });

  it("a failed store photo write spends no lookup (Nominatim 1 request/s policy)", async () => {
    fake.photoWriteFails = true;
    const geocoder = recording(async () => "12 Test Road, Cebu City");
    await expect(setVerifiedLocationFor(request(), { geocoder })).rejects.toMatchObject({ code: "unavailable" });
    expect(geocoder.calls).toBe(0);
    expect(fake.events).toEqual(["photo:start"]);
    expect(fake.updates).toEqual([]);
  });

  it("an invalid request or unknown vendor never calls the geocoder", async () => {
    const geocoder = recording(async () => "x");
    await expect(setVerifiedLocationFor(request({ lat: 35.68, lng: 139.69 }), { geocoder })).rejects.toMatchObject({
      code: "invalid-argument",
    });
    fake.docs = {};
    await expect(setVerifiedLocationFor(request(), { geocoder })).rejects.toMatchObject({ code: "not-found" });
    await expect(setVerifiedLocationFor(request({ storePhoto: { contentType: "image/jpeg", data: "AAAA" } }), { geocoder })).rejects.toBeTruthy();
    expect(geocoder.calls).toBe(0);
  });

  it("B8: the exported callable uses the environment's geocoder, which is off in tests (no network)", async () => {
    await setVerifiedLocation.run(request());
    expect(fake.updates[0]).not.toHaveProperty("businessAddress");
    expect(fake.updates[0]).toMatchObject({ locationVerification: { addressSource: "kept" } });
  });
});
