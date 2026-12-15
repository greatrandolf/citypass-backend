/** setVendorStatus (vendor-deactivate AC6): deactivate / restore a vendor. Synthetic data only. */
import { generateKeyPairSync } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import type { CallableRequest } from "firebase-functions/v2/https";
import { describe, expect, it } from "vitest";
import type { OfficerRecord } from "../../src/lib/auth.js";
import { buildKeyRing, loadSigningKey, signQrToken } from "../../src/lib/qr-token.js";
import type { VendorDoc } from "../../src/lib/types.js";
import { decideLookup } from "../../src/vendors/lookup-pass.js";
import {
  parseSetVendorStatusRequest,
  setVendorStatusFor,
  vendorStatusChanges,
  type SetVendorStatusDeps,
  type VendorStatusChanges,
} from "../../src/vendors/set-vendor-status.js";
import { decidePass } from "../../src/vendors/verify-pass.js";

type Auth = CallableRequest["auth"];

const now = new Date("2026-11-25T03:00:00Z");
const later = new Date("2026-11-26T03:00:00Z");
const VID = "CEB-VND-2026-0136";
const { privateKey } = generateKeyPairSync("ed25519");
const key = loadSigningKey(privateKey.export({ type: "pkcs8", format: "pem" }).toString());
const ring = buildKeyRing(key);
const token = signQrToken(key, { id: VID, exp: "2027-11-25" }, now);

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
  expiryDate: "2027-11-25",
  photoPath: null,
  issuedAt: Timestamp.fromDate(new Date("2026-11-03T01:00:00Z")),
  issuedBy: "officer1",
  source: "manual",
  status: "active",
  qrToken: token,
};

const officerRecord: OfficerRecord = { name: "Test Officer", email: "o@example.test", desk: "D", deskPrinter: "P", active: true };

function auth(claims: Record<string, unknown>, uid = "officer2"): Auth {
  // Only `uid` and `token` claims are read by the guard.
  return { uid, rawToken: "t", token: { uid, ...claims } as unknown as NonNullable<Auth>["token"] };
}
const officer = auth({ officer: true });

/** In-memory vendors collection with a transaction that applies updates on success. */
function memoryDeps(docs: Record<string, VendorDoc>, record: OfficerRecord | null = officerRecord) {
  const writes: { id: string; changes: VendorStatusChanges }[] = [];
  const deps: SetVendorStatusDeps = {
    loadOfficer: async () => record,
    async transact(fn) {
      const pending: { id: string; changes: VendorStatusChanges }[] = [];
      const result = await fn({
        get: async (id) => docs[id] ?? null,
        update: (id, changes) => pending.push({ id, changes }),
      });
      for (const w of pending) {
        docs[w.id] = { ...docs[w.id], ...w.changes };
        writes.push(w);
      }
      return result;
    },
  };
  return { deps, writes, docs };
}

async function codeOf(p: Promise<unknown> | (() => unknown)): Promise<string | undefined> {
  try {
    await (typeof p === "function" ? p() : p);
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe("parseSetVendorStatusRequest", () => {
  it("accepts a vendor ID and a boolean", () => {
    expect(parseSetVendorStatusRequest({ vendorId: VID, active: false })).toEqual({ vendorId: VID, active: false });
    expect(parseSetVendorStatusRequest({ vendorId: VID, active: true })).toEqual({ vendorId: VID, active: true });
  });

  it.each([
    ["no data", null],
    ["array", []],
    ["bad id", { vendorId: "nope", active: false }],
    ["missing id", { active: false }],
    ["missing active", { vendorId: VID }],
    ["string active", { vendorId: VID, active: "false" }],
    ["numeric active", { vendorId: VID, active: 0 }],
  ])("rejects %s with invalid-argument", async (_label, data) => {
    expect(await codeOf(() => parseSetVendorStatusRequest(data))).toBe("invalid-argument");
  });
});

describe("vendorStatusChanges", () => {
  it("deactivate sets revoked and the audit fields", () => {
    const at = Timestamp.fromDate(now);
    expect(vendorStatusChanges(false, "u1", now)).toEqual({
      status: "revoked",
      deactivatedAt: at,
      deactivatedBy: "u1",
      updatedAt: at,
      updatedBy: "u1",
    });
  });

  it("restore sets active and clears the deactivation audit", () => {
    expect(vendorStatusChanges(true, "u1", now)).toMatchObject({
      status: "active",
      deactivatedAt: null,
      deactivatedBy: null,
      updatedBy: "u1",
    });
  });
});

describe("setVendorStatusFor", () => {
  it("officers only: unauthenticated, missing claim, inactive officer doc", async () => {
    const { deps, writes } = memoryDeps({ [VID]: { ...stored } });
    const data = { vendorId: VID, active: false };
    expect(await codeOf(setVendorStatusFor({ auth: undefined, data }, deps, now))).toBe("unauthenticated");
    expect(await codeOf(setVendorStatusFor({ auth: auth({}), data }, deps, now))).toBe("permission-denied");
    expect(await codeOf(setVendorStatusFor({ auth: auth({ inspector: true }), data }, deps, now))).toBe(
      "permission-denied",
    );
    const inactive = memoryDeps({ [VID]: { ...stored } }, { ...officerRecord, active: false });
    expect(await codeOf(setVendorStatusFor({ auth: officer, data }, inactive.deps, now))).toBe("permission-denied");
    expect(writes).toHaveLength(0);
    expect(inactive.writes).toHaveLength(0);
  });

  it("validates input before reading", async () => {
    const { deps, writes } = memoryDeps({ [VID]: { ...stored } });
    expect(await codeOf(setVendorStatusFor({ auth: officer, data: { vendorId: VID } }, deps, now))).toBe(
      "invalid-argument",
    );
    expect(writes).toHaveLength(0);
  });

  it("not-found for an unknown vendor", async () => {
    const { deps, writes } = memoryDeps({});
    expect(await codeOf(setVendorStatusFor({ auth: officer, data: { vendorId: VID, active: false } }, deps, now))).toBe(
      "not-found",
    );
    expect(writes).toHaveLength(0);
  });

  it("deactivates, then restores, leaving the QR token and expiry untouched", async () => {
    const { deps, docs } = memoryDeps({ [VID]: { ...stored } });
    const off = await setVendorStatusFor({ auth: officer, data: { vendorId: VID, active: false } }, deps, now);
    expect(off).toMatchObject({ id: VID, status: "revoked", qrToken: token, expiryDate: "2027-11-25" });
    expect(docs[VID]).toMatchObject({ status: "revoked", deactivatedBy: "officer2", updatedBy: "officer2" });
    expect(docs[VID].deactivatedAt?.toDate()).toEqual(now);

    const on = await setVendorStatusFor({ auth: officer, data: { vendorId: VID, active: true } }, deps, later);
    expect(on).toMatchObject({ id: VID, status: "active", qrToken: token, expiryDate: "2027-11-25" });
    expect(docs[VID]).toMatchObject({ status: "active", deactivatedAt: null, deactivatedBy: null });
    expect(docs[VID].updatedAt?.toDate()).toEqual(later);
    expect(docs[VID].fullName).toBe(stored.fullName);
  });

  it("is idempotent: setting the current state succeeds without writing", async () => {
    const { deps, writes, docs } = memoryDeps({ [VID]: { ...stored } });
    const same = await setVendorStatusFor({ auth: officer, data: { vendorId: VID, active: true } }, deps, now);
    expect(same.status).toBe("active");
    expect(writes).toHaveLength(0);

    await setVendorStatusFor({ auth: officer, data: { vendorId: VID, active: false } }, deps, now);
    const again = await setVendorStatusFor({ auth: officer, data: { vendorId: VID, active: false } }, deps, later);
    expect(again.status).toBe("revoked");
    expect(writes).toHaveLength(1);
    expect(docs[VID].deactivatedAt?.toDate()).toEqual(now);
  });

  it("a deactivated vendor's QR verifies as revoked; restored, the same card verifies as valid", async () => {
    const { deps, docs } = memoryDeps({ [VID]: { ...stored } });
    const load = async (id: string) => docs[id] ?? null;
    expect((await decidePass(token, ring, load, now)).status).toBe("valid");

    await setVendorStatusFor({ auth: officer, data: { vendorId: VID, active: false } }, deps, now);
    expect((await decidePass(token, ring, load, now)).status).toBe("revoked");
    expect((await decideLookup(VID, load, now)).status).toBe("revoked");

    await setVendorStatusFor({ auth: officer, data: { vendorId: VID, active: true } }, deps, now);
    expect((await decidePass(token, ring, load, now)).status).toBe("valid");
    expect((await decideLookup(VID, load, now)).status).toBe("valid");
  });
});
