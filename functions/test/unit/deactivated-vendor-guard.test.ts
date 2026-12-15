/**
 * Amendment E (AC17): updateVendor, setVendorPhoto and regenerateVendorQr reject a deactivated
 * vendor with `failed-precondition` and write nothing. Firestore, Storage and the signing key are
 * replaced by in-memory fakes. Synthetic data only.
 */
import { generateKeyPairSync } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import type { CallableRequest } from "firebase-functions/v2/https";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { VendorDoc } from "../../src/lib/types.js";
// vitest hoists the vi.mock calls below above these imports, so the functions load with the fakes.
import { regenerateVendorQr } from "../../src/vendors/regenerate-vendor-qr.js";
import { setVendorPhoto } from "../../src/vendors/set-vendor-photo.js";
import { DEACTIVATED_EDIT_MESSAGE, assertVendorEditable } from "../../src/vendors/set-vendor-status.js";
import { updateVendor } from "../../src/vendors/update-vendor.js";

const VID = "CEB-VND-2026-0136";

const fake = vi.hoisted(() => ({
  docs: {} as Record<string, Record<string, unknown>>,
  writes: [] as { id: string; changes: Record<string, unknown> }[],
  storageChecks: 0,
  /** Runs during the Storage existence check (between the first read and the transaction). */
  onStorageCheck: null as null | (() => void),
}));

vi.mock("firebase-functions/logger", () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn() }));

vi.mock("../../src/lib/firebase.js", () => {
  const docRef = (id: string) => ({
    id,
    async get() {
      const data = fake.docs[id];
      return { exists: !!data, data: () => data };
    },
    async update(changes: Record<string, unknown>) {
      fake.writes.push({ id, changes });
    },
  });
  const db = {
    collection: () => ({
      doc: docRef,
      // Duplicate-check query: no other vendors.
      where() {
        return this;
      },
      limit() {
        return this;
      },
    }),
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const pending: { id: string; changes: Record<string, unknown> }[] = [];
      const tx = {
        get: async (ref: { id?: string; get?: () => Promise<unknown> }) =>
          ref.get ? ref.get() : { docs: [], empty: true },
        update: (ref: { id: string }, changes: Record<string, unknown>) => pending.push({ id: ref.id, changes }),
      };
      const result = await fn(tx);
      fake.writes.push(...pending);
      return result;
    },
  };
  return {
    db: () => db,
    loadOfficer: async () => ({ name: "Test Officer", email: "o@example.test", desk: "D", deskPrinter: "P", active: true }),
  };
});

vi.mock("../../src/lib/secrets.js", async () => {
  const { loadSigningKey } = await import("../../src/lib/qr-token.js");
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = loadSigningKey(privateKey.export({ type: "pkcs8", format: "pem" }).toString());
  return { QR_SIGNING_PRIVATE_KEY: { name: "QR_SIGNING_PRIVATE_KEY" }, signingKey: () => key };
});

vi.mock("firebase-admin/storage", () => ({
  getStorage: () => ({
    bucket: () => ({
      file: () => ({
        exists: async () => {
          fake.storageChecks += 1;
          fake.onStorageCheck?.();
          return [true];
        },
      }),
    }),
  }),
}));

const stored: VendorDoc = {
  id: VID,
  fullName: "Test Vendor Alpha",
  fullNameKey: "test vendor alpha",
  associationCode: "TVA",
  associationName: "TEST VENDORS ASSOCIATION",
  businessType: "Dry goods",
  businessAddress: "Test Street 1",
  contactNumber: "09170005001",
  sex: "F",
  birthDate: null,
  civilStatus: null,
  birthPlace: null,
  residentialAddress: null,
  registeredBarangay: null,
  expiryDate: "2099-11-25",
  photoPath: null,
  issuedAt: Timestamp.fromDate(new Date("2026-11-03T01:00:00Z")),
  issuedBy: "officer1",
  source: "manual",
  status: "active",
  qrToken: null,
};

function request<T>(data: T): CallableRequest<T> {
  const uid = "officer2";
  return {
    data,
    auth: { uid, rawToken: "t", token: { uid, officer: true } },
    rawRequest: {},
    acceptsStreaming: false,
  } as unknown as CallableRequest<T>;
}

async function failure(p: Promise<unknown>): Promise<{ code?: string; message?: string } | undefined> {
  try {
    await p;
    return undefined;
  } catch (error) {
    return error as { code?: string; message?: string };
  }
}

const photoPath = `vendor-photos/${VID}/photo.jpg`;
const calls = {
  updateVendor: () => updateVendor.run(request({ vendorId: VID, patch: { businessType: "Fish" } })),
  setVendorPhoto: () => setVendorPhoto.run(request({ vendorId: VID, photoPath })),
  clearVendorPhoto: () => setVendorPhoto.run(request({ vendorId: VID, photoPath: null })),
  regenerateVendorQr: () => regenerateVendorQr.run(request({ vendorId: VID })),
};

beforeEach(() => {
  fake.docs = {};
  fake.writes = [];
  fake.storageChecks = 0;
  fake.onStorageCheck = null;
});

describe("assertVendorEditable", () => {
  it("passes active vendors and rejects deactivated ones", () => {
    expect(() => assertVendorEditable({ status: "active" })).not.toThrow();
    expect(() => assertVendorEditable({ status: "revoked" })).toThrow(DEACTIVATED_EDIT_MESSAGE);
  });
});

describe("deactivated vendors cannot be edited (AC17)", () => {
  it.each(Object.entries(calls))("%s: failed-precondition, nothing written", async (_name, call) => {
    fake.docs[VID] = { ...stored, status: "revoked" };
    const error = await failure(call());
    expect(error).toMatchObject({ code: "failed-precondition", message: DEACTIVATED_EDIT_MESSAGE });
    expect(fake.writes).toHaveLength(0);
    expect(fake.storageChecks).toBe(0);
    expect(fake.docs[VID]).toMatchObject({ status: "revoked", businessType: "Dry goods", qrToken: null });
  });

  it.each(Object.entries(calls))("%s: an active vendor is still written", async (_name, call) => {
    fake.docs[VID] = { ...stored };
    expect(await failure(call())).toBeUndefined();
    expect(fake.writes).toHaveLength(1);
    expect(fake.writes[0].id).toBe(VID);
  });
});

describe("setVendorPhoto: deactivation racing the photo write", () => {
  it("re-checks the status in the transaction and writes nothing", async () => {
    fake.docs[VID] = { ...stored };
    // The vendor is deactivated after the first read, while Storage is being checked.
    fake.onStorageCheck = () => {
      fake.docs[VID] = { ...fake.docs[VID], status: "revoked" };
    };
    const error = await failure(calls.setVendorPhoto());
    expect(fake.storageChecks).toBe(1);
    expect(error).toMatchObject({ code: "failed-precondition", message: DEACTIVATED_EDIT_MESSAGE });
    expect(fake.writes).toHaveLength(0);
    expect(fake.docs[VID]).toMatchObject({ status: "revoked", photoPath: null });
  });
});
