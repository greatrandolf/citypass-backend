/** AC45–AC47, AI1–AI5, VE3/VE5 (updateVendor) + QR verification: callables against the Auth/Firestore/Storage/Functions emulators. Synthetic data only. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import sharp from "sharp";
import { loadSigningKey, signQrToken } from "../../src/lib/qr-token.js";
import { formatIsoDate, manilaDate } from "../../src/lib/dates.js";
import {
  adminBucket,
  adminDb,
  clearAuth,
  clearFirestore,
  clientFor,
  closeAdmin,
  closeClients,
  createAssociation,
  createUser,
  devPrivateKeyPem,
  errorCode,
  expandedSuperAdmin,
  failure,
  ALL_ROLES,
  importRow,
  OTHER_ASSOCIATION,
  TEST_ASSOCIATION,
  vendorInput,
  type Client,
} from "./helpers.js";

type VendorDto = {
  id: string;
  fullName: string;
  photoPath: string | null;
  qrToken: string | null;
  status: string;
  expiryDate: string;
  source: string;
};
type RowRef = { sheet: string; row: number };
type ImportResult = {
  created: VendorDto[];
  skipped: (RowRef & {
    reason: string;
    fullName?: string;
    duplicateOf?: { id: string | null; fullName: string; sheet?: string; row?: number };
  })[];
  warnings: (RowRef & { message: string })[];
  associations: { code: string; name: string }[];
  sourceName: string;
  expiryDate: string;
};
type VerifyResult = {
  status: string;
  vendor?: Record<string, unknown> & { id: string };
  checkedAt: string;
  scanId: string;
  method?: string;
  printedId?: string;
  ownerStatus?: string;
  fieldChecks?: { field: string; status: string }[];
};
type ActionResult = { scanId: string; action: string; actionAt: string; reportPhoto?: boolean };

const DUPLICATE = "A vendor with the same details is already registered in this association";
const importRequest = (rows: unknown[], sourceName = "list.xlsx") => ({
  sourceName,
  associations: [TEST_ASSOCIATION, OTHER_ASSOCIATION],
  rows,
});

const YEAR = manilaDate(new Date()).year;
/** Yesterday in Asia/Manila as YYYY-MM-DD. */
const yesterday = () => formatIsoDate(manilaDate(new Date(Date.now() - 86_400_000)));
const id = (seq: number) => `CEB-VND-${YEAR}-${String(seq).padStart(4, "0")}`;

const clients: Client[] = [];
let officer: Client;
let inspector: Client;
let plain: Client;
let anon: Client;
let inactiveOfficer: Client;
let claimOnly: Client;
let superAdmin: Client;
let onlySuper: Client;

beforeAll(async () => {
  await clearAuth();
  await clearFirestore();
  await createUser("officer1", { officer: true }, { active: true });
  await createUser("inspector1", { inspector: true }, { active: true });
  await createUser("plain1", {}, null);
  await createUser("inactive1", { officer: true }, { active: false });
  await createUser("claimonly1", { officer: true }, null);
  // Amendment A (UA44): an expanded Super Admin, and an unexpanded { superAdmin } account.
  await expandedSuperAdmin("super1");
  await createUser("onlysuper1", { superAdmin: true }, { active: true, roles: ["superAdmin"] });
  officer = await clientFor("officer1");
  inspector = await clientFor("inspector1");
  plain = await clientFor("plain1");
  anon = await clientFor(null);
  inactiveOfficer = await clientFor("inactive1");
  claimOnly = await clientFor("claimonly1");
  superAdmin = await clientFor("super1");
  onlySuper = await clientFor("onlysuper1");
  clients.push(officer, inspector, plain, anon, inactiveOfficer, claimOnly, superAdmin, onlySuper);
});

afterAll(async () => {
  await closeClients(clients);
  await clearFirestore();
  await clearAuth();
  await closeAdmin();
});

async function resetData(): Promise<void> {
  const db = adminDb();
  for (const name of ["vendors", "counters", "scans", "associations"]) {
    const snap = await db.collection(name).get();
    await Promise.all(snap.docs.map((d) => d.ref.delete()));
  }
  await createAssociation(TEST_ASSOCIATION);
}

describe("AC45 authorization", () => {
  const calls: [string, unknown][] = [
    ["issueVendor", vendorInput(1)],
    ["importVendors", { sourceName: "a.xlsx", associations: [], rows: [] }],
    ["setVendorPhoto", { vendorId: id(1), photoPath: null }],
    ["getOfficerProfile", null],
    ["peekNextVendorId", null],
    ["regenerateVendorQr", { vendorId: id(1) }],
    ["updateVendor", { vendorId: id(1), patch: { fullName: "Test Vendor Zz" } }],
    ["setVendorStatus", { vendorId: id(1), active: false }],
    ["verifyPass", { token: "CP1.x.y" }],
    ["lookupPass", { vendorId: id(1) }],
    ["recordScanAction", { scanId: "missing-scan", action: "inspected" }],
  ];
  const scannerCalls = new Set(["verifyPass", "lookupPass", "recordScanAction"]);

  it.each(calls)("%s: unauthenticated without sign-in", async (name, data) => {
    expect(await errorCode(anon.call(name, data))).toBe("unauthenticated");
  });

  it.each(calls)("%s: permission-denied without the officer/inspector claim", async (name, data) => {
    expect(await errorCode(plain.call(name, data))).toBe("permission-denied");
  });

  it.each(calls)("%s: permission-denied for inactive officers or claim without officer doc", async (name, data) => {
    expect(await errorCode(inactiveOfficer.call(name, data))).toBe("permission-denied");
    expect(await errorCode(claimOnly.call(name, data))).toBe("permission-denied");
  });

  it("inspectors may only call the scanner callables (verifyPass, lookupPass, recordScanAction) and getOfficerProfile", async () => {
    // user-accounts-role-access: getOfficerProfile accepts any active staff role (portal routing).
    for (const [name, data] of calls.filter(([n]) => !scannerCalls.has(n) && n !== "getOfficerProfile")) {
      expect(await errorCode(inspector.call(name, data))).toBe("permission-denied");
    }
    expect((await inspector.call<VerifyResult>("verifyPass", { token: "CP1.x.y" })).status).toBe("tampered");
    expect((await inspector.call<VerifyResult>("lookupPass", { vendorId: id(1) })).status).toBe("not-registered");
    expect(await errorCode(inspector.call("recordScanAction", { scanId: "missing-scan", action: "inspected" }))).toBe(
      "not-found",
    );
    expect(await inspector.call<{ roles: string[] }>("getOfficerProfile")).toMatchObject({ roles: ["inspector"] });
  });

  it("officers get their profile", async () => {
    const profile = await officer.call<Record<string, unknown>>("getOfficerProfile");
    expect(profile).toMatchObject({
      uid: "officer1",
      name: "Test officer1",
      email: "officer1@example.test",
      desk: "Market Admin Desk",
      deskPrinter: "Fargo DTC1250e",
      active: true,
      roles: ["officer"],
    });
    expect(typeof profile.createdAt).toBe("string");
  });
});

describe("AC46 / AI4 issueVendor", () => {
  beforeEach(resetData);

  it("issues sequential IDs with the new fields and peekNextVendorId follows it", async () => {
    await adminDb().doc(`counters/vendor-${YEAR}`).set({ last: 421 });
    expect(await officer.call("peekNextVendorId")).toEqual({ id: id(422) });
    const input = vendorInput(1, { birthDate: "1990-02-03", civilStatus: "Single", registeredBarangay: "Test Barangay" });
    const v = await officer.call<VendorDto & Record<string, unknown>>("issueVendor", input);
    expect(v).toMatchObject({
      id: id(422),
      fullName: input.fullName,
      associationCode: "TVA",
      associationName: TEST_ASSOCIATION.name,
      businessType: "Dry goods",
      businessAddress: "Test Street 1",
      contactNumber: "09170005001",
      sex: "F",
      birthDate: "1990-02-03",
      civilStatus: "Single",
      birthPlace: null,
      residentialAddress: null,
      registeredBarangay: "Test Barangay",
      photoPath: null,
      source: "manual",
      status: "active",
    });
    expect(v).not.toHaveProperty("sector");
    expect(v).not.toHaveProperty("stall");
    expect(v.qrToken).toMatch(/^CP1\./);
    expect(await officer.call("peekNextVendorId")).toEqual({ id: id(423) });

    const stored = (await adminDb().doc(`vendors/${id(422)}`).get()).data()!;
    expect(stored).toMatchObject({ fullNameKey: input.fullName.toLowerCase(), associationCode: "TVA", issuedBy: "officer1" });
    expect(stored).not.toHaveProperty("stallKey");
    expect(stored.issuedAt).toBeInstanceOf(Timestamp);
    expect((await adminDb().doc(`counters/vendor-${YEAR}`).get()).data()).toEqual({ last: 422 });
  });

  it("stores the emergency contact (normalized) and keeps it out of verifyPass (AC7)", async () => {
    const v = await officer.call<VendorDto & Record<string, unknown>>(
      "issueVendor",
      vendorInput(3, {
        emergencyContactName: "  Testo   Contacta ",
        emergencyContactAddress: "Test Lane 3",
        emergencyContactNumber: "+63 918-000-1111",
      }),
    );
    expect(v).toMatchObject({
      emergencyContactName: "Testo Contacta",
      emergencyContactAddress: "Test Lane 3",
      emergencyContactNumber: "+639180001111",
    });
    const result = await inspector.call<VerifyResult>("verifyPass", { token: v.qrToken });
    expect(result.status).toBe("valid");
    expect(result.vendor).not.toHaveProperty("emergencyContactName");
    expect(result.vendor).not.toHaveProperty("emergencyContactAddress");
    expect(result.vendor).not.toHaveProperty("emergencyContactNumber");

    const updated = await officer.call<VendorDto & Record<string, unknown>>("updateVendor", {
      vendorId: v.id,
      patch: { emergencyContactName: "Other Contacta", emergencyContactNumber: null },
    });
    expect(updated).toMatchObject({
      emergencyContactName: "Other Contacta",
      emergencyContactAddress: "Test Lane 3",
      emergencyContactNumber: null,
    });
    expect(updated.qrToken).toBe(v.qrToken);
    expect(await errorCode(officer.call("updateVendor", { vendorId: v.id, patch: { emergencyContactNumber: "12345" } }))).toBe(
      "invalid-argument",
    );
  });

  it("accepts a vendor with only the required fields (contact optional)", async () => {
    const v = await officer.call<VendorDto & Record<string, unknown>>(
      "issueVendor",
      vendorInput(2, { contactNumber: "", sex: null }),
    );
    expect(v).toMatchObject({ contactNumber: null, sex: null, birthDate: null });
  });

  it("never hands out the same ID to parallel calls", async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => officer.call<VendorDto>("issueVendor", vendorInput(10 + i))),
    );
    const ids = results.map((r) => r.id).sort();
    expect(new Set(ids).size).toBe(6);
    expect(ids).toEqual([1, 2, 3, 4, 5, 6].map(id));
  });

  it("rejects duplicates (every detail the same, case/space-insensitive) with already-exists", async () => {
    await createAssociation(OTHER_ASSOCIATION);
    await officer.call("issueVendor", vendorInput(1));
    const dup = vendorInput(1, { fullName: `  ${vendorInput(1).fullName.toUpperCase()} `, businessAddress: "  TEST STREET 1 " });
    expect(await errorCode(officer.call("issueVendor", dup))).toBe("already-exists");
    // duplicate-all-details: one different detail (here the address) makes it another vendor.
    await expect(officer.call("issueVendor", vendorInput(1, { businessAddress: "Elsewhere" }))).resolves.toBeTruthy();
    // Same name in another association is not a duplicate.
    await expect(officer.call("issueVendor", vendorInput(1, { associationCode: "SVA" }))).resolves.toBeTruthy();
  });

  it("birth dates tell same-name vendors apart (blank equals only blank)", async () => {
    await officer.call("issueVendor", vendorInput(3, { birthDate: "1980-01-01" }));
    await expect(officer.call("issueVendor", vendorInput(3, { birthDate: "1981-01-01" }))).resolves.toBeTruthy();
    await expect(officer.call("issueVendor", vendorInput(3, { birthDate: null }))).resolves.toBeTruthy();
    expect(await errorCode(officer.call("issueVendor", vendorInput(3, { birthDate: "1980-01-01" })))).toBe("already-exists");
  });

  it("rejects concurrent duplicates: exactly one wins", async () => {
    const outcomes = await Promise.all([1, 2, 3].map(() => errorCode(officer.call("issueVendor", vendorInput(5)))));
    expect(outcomes.sort()).toEqual(["already-exists", "already-exists", "ok"]);
  });

  it.each([
    [{ fullName: "A" }],
    [{ fullName: "R2-D2" }],
    [{ associationCode: "" }],
    [{ associationCode: "NOPE" }],
    [{ businessType: "" }],
    [{ businessAddress: "" }],
    [{ contactNumber: "12345" }],
    [{ emergencyContactNumber: "12345" }],
    [{ emergencyContactName: "x".repeat(81) }],
    [{ sex: "X" }],
    [{ birthDate: "2999-01-01" }],
    [{ expiryDate: "2027-02-30" }],
    [{ expiryDate: "" }],
    [{ fullName: 42 }],
  ])("rejects invalid input %o with invalid-argument", async (patch) => {
    expect(await errorCode(officer.call("issueVendor", vendorInput(1, patch)))).toBe("invalid-argument");
    expect((await adminDb().collection("vendors").get()).size).toBe(0);
  });

  it("emulator testing aid: a past expiry is issued with a signed QR that verifies as expired", async () => {
    const expiryDate = yesterday();
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1, { expiryDate }));
    expect(v.expiryDate).toBe(expiryDate);
    expect(v.qrToken).toMatch(/^CP1\./);
    expect((await inspector.call<VerifyResult>("verifyPass", { token: v.qrToken })).status).toBe("expired");
  });

  it("returns resource-exhausted past 9999", async () => {
    await adminDb().doc(`counters/vendor-${YEAR}`).set({ last: 9999 });
    expect(await errorCode(officer.call("issueVendor", vendorInput(1)))).toBe("resource-exhausted");
    expect(await officer.call("peekNextVendorId")).toEqual({ id: null });
  });
});

/** ci-location-live-view AC6–AC7: the portal can no longer set a pin when issuing or importing. */
describe("live-view AC6 issueVendor refuses a pin", () => {
  beforeEach(resetData);

  it("a pin → invalid-argument with the field error; no vendor doc and the ID counter does not move", async () => {
    const next = await officer.call<{ id: string }>("peekNextVendorId");
    for (const businessLocation of ["10.2934,123.9012", "garbage", 123]) {
      const error = await failure(officer.call("issueVendor", vendorInput(1, { businessLocation })));
      expect(error.code).toBe("invalid-argument");
      expect(error.details).toEqual({ fieldErrors: { businessLocation: "The pin is set with CI Location in the app" } });
    }
    expect((await adminDb().collection("vendors").get()).size).toBe(0);
    expect(await officer.call("peekNextVendorId")).toEqual(next);
  });

  it("null, blank or left out → issued with no pin", async () => {
    const inputs = [vendorInput(1, { businessLocation: null }), vendorInput(2, { businessLocation: "" }), vendorInput(3)];
    for (const input of inputs) {
      const v = await officer.call<VendorDto & { businessLocation: string | null }>("issueVendor", input);
      expect(v.businessLocation).toBeNull();
      expect((await adminDb().doc(`vendors/${v.id}`).get()).get("businessLocation")).toBeNull();
    }
  });
});

describe("live-view AC7 importVendors drops a location silently", () => {
  beforeEach(resetData);

  const rows = (withPin: boolean) =>
    [
      importRow(1, { row: 4 }),
      importRow(2, { row: 5 }),
      importRow(3, { row: 6 }),
    ].map((row, i) => (withPin ? { ...row, businessLocation: ["10.2934,123.9012", "garbage", 123][i] } : row));
  const summary = (r: ImportResult) => ({
    created: r.created.map((v) => ({ id: v.id, fullName: v.fullName, source: v.source, businessLocation: (v as { businessLocation?: unknown }).businessLocation })),
    skipped: r.skipped,
    warnings: r.warnings,
    associations: r.associations,
    expiryDate: r.expiryDate,
  });

  it("rows with a valid pin, a malformed value or a number import like the same rows without the key", async () => {
    const withPin = await officer.call<ImportResult>("importVendors", importRequest(rows(true)));
    expect(withPin.created).toHaveLength(3);
    expect(withPin.skipped).toEqual([]);
    expect(withPin.warnings).toEqual([]);
    for (const v of withPin.created) {
      expect((await adminDb().doc(`vendors/${v.id}`).get()).get("businessLocation")).toBeNull();
    }
    await resetData();
    const without = await officer.call<ImportResult>("importVendors", importRequest(rows(false)));
    expect(summary(withPin)).toEqual(summary(without));
  });
});

describe("AC47 / AI1–AI3 importVendors", () => {
  beforeEach(resetData);

  it("creates vendors and associations, normalizes values, and reports skipped rows + warnings", async () => {
    await officer.call("issueVendor", vendorInput(1));
    const rows = [
      importRow(2, { row: 4 }),
      importRow(3, { row: 5, fullName: "" }),
      // Duplicate of the stored vendor: every detail the same (case/space-insensitive).
      importRow(1, {
        row: 6,
        fullName: vendorInput(1).fullName,
        businessAddress: "Test Street 1",
        contactNumber: vendorInput(1).contactNumber,
        birthDate: null,
        civilStatus: null,
        birthPlace: null,
        residentialAddress: null,
        registeredBarangay: null,
      }),
      importRow(4, { row: 7, contactNumber: "0917 - 000 - 0000" }),
      importRow(5, { row: 8, contactNumber: "N/A", birthDate: null }),
      importRow(4, { row: 9, contactNumber: "0917 - 000 - 0000" }), // duplicate of row 7 (every detail the same)
      importRow(6, { row: 10, contactNumber: "12345" }),
      importRow(2, { sheet: "Sheet2", row: 4, associationCode: "SVA" }), // other association: not a duplicate
    ];
    const before = new Date();
    const result = await officer.call<ImportResult>("importVendors", importRequest(rows));
    expect(result.sourceName).toBe("list.xlsx");
    expect(result.associations).toEqual([TEST_ASSOCIATION, OTHER_ASSOCIATION]);
    expect(result.created.map((v) => v.id)).toEqual([id(2), id(3), id(4), id(5), id(6)]);
    expect(result.created.every((v) => v.source === "import" && v.qrToken?.startsWith("CP1."))).toBe(true);
    // AI2: expiry = Manila import date + 1 year.
    const today = manilaDate(before);
    const expected = `${today.year + 1}-${String(today.month).padStart(2, "0")}-${String(today.day).padStart(2, "0")}`;
    expect(result.expiryDate).toBe(expected);
    expect(result.created.every((v) => v.expiryDate === expected)).toBe(true);
    expect(result.skipped).toEqual([
      { sheet: "Sheet1", row: 5, reason: "Enter the vendor's full name" },
      // duplicateOf: the stored vendor it matched...
      {
        sheet: "Sheet1",
        row: 6,
        reason: DUPLICATE,
        fullName: vendorInput(1).fullName,
        duplicateOf: { id: id(1), fullName: vendorInput(1).fullName },
      },
      // ...or the earlier row in the same file.
      {
        sheet: "Sheet1",
        row: 9,
        reason: DUPLICATE,
        fullName: importRow(4).fullName,
        duplicateOf: { id: null, fullName: importRow(4).fullName, sheet: "Sheet1", row: 7 },
      },
    ]);
    expect(result.warnings).toEqual([
      { sheet: "Sheet1", row: 10, message: "Contact number is not a PH mobile number — left empty" },
    ]);

    const stored = await adminDb().doc(`vendors/${id(3)}`).get();
    expect(stored.data()).toMatchObject({
      contactNumber: "09170000000",
      importName: "list.xlsx",
      associationName: TEST_ASSOCIATION.name,
      expiryDate: expected,
    });
    expect((await adminDb().doc(`vendors/${id(4)}`).get()).data()).toMatchObject({ contactNumber: null, birthDate: null });
    expect((await adminDb().doc(`vendors/${id(5)}`).get()).get("contactNumber")).toBeNull();
    expect((await adminDb().doc(`vendors/${id(6)}`).get()).get("associationName")).toBe(OTHER_ASSOCIATION.name);
    const associationDocs = await adminDb().collection("associations").get();
    expect(associationDocs.docs.map((d) => d.id).sort()).toEqual(["SVA", "TVA"]);
  });

  it("re-importing the same rows adds no vendors (AI3)", async () => {
    const rows = [importRow(1), importRow(2), importRow(3, { birthDate: null })];
    const first = await officer.call<ImportResult>("importVendors", importRequest(rows));
    expect(first.created).toHaveLength(3);
    const again = await officer.call<ImportResult>("importVendors", importRequest(rows));
    expect(again.created).toEqual([]);
    expect(again.skipped.map((s) => s.reason)).toEqual([DUPLICATE, DUPLICATE, DUPLICATE]);
    // Each duplicate points at the stored vendor it matched.
    expect(again.skipped.map((s) => s.duplicateOf?.id)).toEqual(first.created.map((v) => v.id));
    expect((await adminDb().collection("vendors").get()).size).toBe(3);
  });

  it("a mixed re-import adds only the new rows and keeps stored vendors unchanged (AC1/AC2)", async () => {
    const first = await officer.call<ImportResult>("importVendors", importRequest([importRow(1), importRow(2)]));
    const before = (await adminDb().collection("vendors").get()).docs.map((d) => d.data());
    const again = await officer.call<ImportResult>(
      "importVendors",
      importRequest([importRow(1), importRow(2), importRow(3), importRow(3, { row: 20 })]),
    );
    expect(again.created.map((v) => v.id)).toEqual([id(3)]);
    expect(again.skipped).toEqual([
      expect.objectContaining({ row: 4, duplicateOf: { id: first.created[0].id, fullName: importRow(1).fullName } }),
      expect.objectContaining({ row: 5, duplicateOf: { id: first.created[1].id, fullName: importRow(2).fullName } }),
      expect.objectContaining({
        row: 20,
        fullName: importRow(3).fullName,
        duplicateOf: { id: null, fullName: importRow(3).fullName, sheet: "Sheet1", row: 6 },
      }),
    ]);
    const after = await adminDb().collection("vendors").get();
    expect(after.size).toBe(3);
    for (const doc of before) {
      expect((await adminDb().doc(`vendors/${doc.id as string}`).get()).data()).toEqual(doc);
    }
  });

  it("imports 500 rows across several transactions", async () => {
    const rows = Array.from({ length: 500 }, (_, i) => importRow(i));
    const result = await officer.call<ImportResult>("importVendors", importRequest(rows, "big.xlsx"));
    expect(result.created).toHaveLength(500);
    expect(result.skipped).toEqual([]);
    expect(new Set(result.created.map((v) => v.id)).size).toBe(500);
    expect((await adminDb().doc(`counters/vendor-${YEAR}`).get()).get("last")).toBe(500);
  }, 120_000);

  it("rejects more than 500 rows with invalid-argument and creates nothing", async () => {
    const rows = Array.from({ length: 501 }, (_, i) => importRow(i));
    expect(await errorCode(officer.call("importVendors", importRequest(rows, "huge.xlsx")))).toBe("invalid-argument");
    expect((await adminDb().collection("vendors").get()).size).toBe(0);
  });

  it("skips rows once the sequence is exhausted", async () => {
    await adminDb().doc(`counters/vendor-${YEAR}`).set({ last: 9998 });
    const result = await officer.call<ImportResult>("importVendors", importRequest([importRow(1), importRow(2)]));
    expect(result.created.map((v) => v.id)).toEqual([id(9999)]);
    expect(result.skipped).toEqual([{ sheet: "Sheet1", row: 5, reason: "No more vendor IDs are available for this year" }]);
  });
});

describe("setVendorPhoto", () => {
  beforeEach(resetData);

  it("sets photoPath only when the Storage object exists under vendor-photos/{id}/", async () => {
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    const path = `vendor-photos/${v.id}/photo.jpg`;
    expect(await errorCode(officer.call("setVendorPhoto", { vendorId: v.id, photoPath: path }))).toBe("not-found");
    await adminBucket().file(path).save(Buffer.from([0xff, 0xd8, 0xff]), { contentType: "image/jpeg" });
    const updated = await officer.call<VendorDto>("setVendorPhoto", { vendorId: v.id, photoPath: path });
    expect(updated.photoPath).toBe(path);
    expect((await adminDb().doc(`vendors/${v.id}`).get()).get("photoPath")).toBe(path);
    const cleared = await officer.call<VendorDto>("setVendorPhoto", { vendorId: v.id, photoPath: null });
    expect(cleared.photoPath).toBeNull();
  });

  it("validates IDs and paths", async () => {
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    expect(await errorCode(officer.call("setVendorPhoto", { vendorId: "bad", photoPath: null }))).toBe("invalid-argument");
    expect(
      await errorCode(officer.call("setVendorPhoto", { vendorId: v.id, photoPath: "vendor-photos/CEB-VND-2020-0001/a.jpg" })),
    ).toBe("invalid-argument");
    expect(await errorCode(officer.call("setVendorPhoto", { vendorId: id(9000), photoPath: null }))).toBe("not-found");
  });
});

describe("verifyPass + regenerateVendorQr", () => {
  beforeEach(resetData);
  const key = () => loadSigningKey(devPrivateKeyPem());

  async function scans(): Promise<{ status: string; tokenId: string | null; scannedBy: string; method?: string }[]> {
    const snap = await adminDb().collection("scans").get();
    return snap.docs.map((d) => d.data() as { status: string; tokenId: string | null; scannedBy: string; method?: string });
  }

  it("returns the scanId of the scans/{id} doc it writes (method qr)", async () => {
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    const result = await inspector.call<VerifyResult>("verifyPass", { token: v.qrToken });
    expect(typeof result.scanId).toBe("string");
    const doc = await adminDb().doc(`scans/${result.scanId}`).get();
    expect(doc.data()).toMatchObject({ tokenId: v.id, status: "valid", method: "qr", scannedBy: "inspector1" });
    // Tampered checks get a scan doc too.
    const tampered = await inspector.call<VerifyResult>("verifyPass", { token: "garbage" });
    expect((await adminDb().doc(`scans/${tampered.scanId}`).get()).data()).toMatchObject({
      tokenId: null,
      status: "tampered",
      method: "qr",
    });
  });

  it("valid, then mismatch after regeneration; the new token is valid", async () => {
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    const first = await inspector.call<VerifyResult>("verifyPass", { token: v.qrToken });
    expect(first.status).toBe("valid");
    expect(first.vendor).toMatchObject({ id: v.id, fullName: v.fullName, photoPath: null });
    expect(Number.isNaN(Date.parse(first.checkedAt))).toBe(false);

    const regenerated = await officer.call<VendorDto>("regenerateVendorQr", { vendorId: v.id });
    expect(regenerated.qrToken).not.toBe(v.qrToken);
    expect((await officer.call<VerifyResult>("verifyPass", { token: v.qrToken })).status).toBe("mismatch");
    expect((await officer.call<VerifyResult>("verifyPass", { token: regenerated.qrToken })).status).toBe("valid");

    const audit = await scans();
    expect(audit).toHaveLength(3);
    expect(audit.map((s) => s.status).sort()).toEqual(["mismatch", "valid", "valid"]);
    expect(audit.every((s) => s.tokenId === v.id)).toBe(true);
    expect(audit.map((s) => s.scannedBy).sort()).toEqual(["inspector1", "officer1", "officer1"]);
  });

  it("an imported vendor's QR verifies valid and the scanner sees only the summary (AI5)", async () => {
    const imported = await officer.call<ImportResult>(
      "importVendors",
      importRequest([
        importRow(1, {
          emergencyContactName: "CONTACTA, TESTO",
          emergencyContactAddress: "TEST LANE",
          emergencyContactNumber: "0918-000-1111",
        }),
      ]),
    );
    expect(imported.created[0]).toMatchObject({
      emergencyContactName: "CONTACTA, TESTO",
      emergencyContactAddress: "TEST LANE",
      emergencyContactNumber: "09180001111",
    });
    const v = imported.created[0];
    const result = await inspector.call<VerifyResult>("verifyPass", { token: v.qrToken });
    expect(result.status).toBe("valid");
    expect(result.vendor).toEqual({
      id: v.id,
      fullName: v.fullName,
      associationName: TEST_ASSOCIATION.name,
      businessType: "DRY GOODS",
      expiryDate: v.expiryDate,
      photoPath: null,
    });
    for (const field of ["birthDate", "contactNumber", "residentialAddress", "businessAddress", "sex", "civilStatus"]) {
      expect(result.vendor).not.toHaveProperty(field);
    }
  });

  it("tampered: flipped signature byte, edited payload, wrong key, garbage", async () => {
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    const [p, pl, sig] = v.qrToken!.split(".");
    const bytes = Buffer.from(sig, "base64url");
    bytes[5] ^= 0x80;
    const { privateKey } = generateKeyPairSync("ed25519");
    const other = loadSigningKey(privateKey.export({ type: "pkcs8", format: "pem" }).toString());
    const payload = JSON.parse(Buffer.from(pl, "base64url").toString("utf8"));
    payload.exp = "2099-12-31";
    const tokens = [
      `${p}.${pl}.${bytes.toString("base64url")}`,
      `${p}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${sig}`,
      signQrToken(other, { id: v.id, exp: payload.exp }),
      "not a token",
      42,
    ];
    for (const token of tokens) {
      const result = await inspector.call<VerifyResult>("verifyPass", { token });
      expect(result.status).toBe("tampered");
      expect(result.vendor).toBeUndefined();
    }
    expect((await scans()).every((s) => s.status === "tampered" && s.tokenId === null)).toBe(true);
  });

  it("not-registered: genuine signature but no vendor doc", async () => {
    const token = signQrToken(key(), { id: id(7777), exp: "2030-01-01" });
    const result = await inspector.call<VerifyResult>("verifyPass", { token });
    expect(result).toMatchObject({ status: "not-registered" });
    expect(result.vendor).toBeUndefined();
  });

  it("revoked: vendor status revoked", async () => {
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    await adminDb().doc(`vendors/${v.id}`).update({ status: "revoked" });
    expect((await inspector.call<VerifyResult>("verifyPass", { token: v.qrToken })).status).toBe("revoked");
  });

  it("mismatch: token expiry differs from the stored doc", async () => {
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    await adminDb().doc(`vendors/${v.id}`).update({ expiryDate: "2031-01-01" });
    expect((await inspector.call<VerifyResult>("verifyPass", { token: v.qrToken })).status).toBe("mismatch");
  });

  it("expired: signed token and doc agree but expiry is before today (Asia/Manila)", async () => {
    const vid = id(8000);
    const token = signQrToken(key(), { id: vid, exp: "2020-01-31" });
    await adminDb().doc(`vendors/${vid}`).set({
      id: vid,
      fullName: "Old Vendor",
      fullNameKey: "old vendor",
      associationCode: TEST_ASSOCIATION.code,
      associationName: TEST_ASSOCIATION.name,
      businessType: "Dry goods",
      businessAddress: "Test Street",
      contactNumber: null,
      sex: null,
      birthDate: null,
      civilStatus: null,
      birthPlace: null,
      residentialAddress: null,
      registeredBarangay: null,
      expiryDate: "2020-01-31",
      photoPath: null,
      issuedAt: Timestamp.now(),
      issuedBy: "officer1",
      source: "manual",
      status: "active",
      qrToken: token,
    });
    const result = await inspector.call<VerifyResult>("verifyPass", { token });
    expect(result.status).toBe("expired");
    expect(result.vendor?.id).toBe(vid);
  });
});

describe("getPublicPass (qr-public-page AC8–AC10)", () => {
  beforeEach(resetData);

  const FIELDS = ["associationName", "businessType", "expiryDate", "fullName", "id", "photo", "status"];
  const NOT_FOUND = { code: "not-found", message: "This code is not valid or has been replaced." };
  type PublicPass = { id: string; status: string; photo: string | null };

  it("without sign-in: the seven public fields, the live status and the re-encoded photo; no scan doc", async () => {
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    const open = () => anon.call<PublicPass>("getPublicPass", { token: v.qrToken });
    const first = await open();
    expect(Object.keys(first).sort()).toEqual(FIELDS);
    expect(first).toMatchObject({ id: v.id, fullName: v.fullName, expiryDate: v.expiryDate, status: "valid", photo: null });

    const photoPath = `vendor-photos/${v.id}/photo.jpg`;
    const original = await sharp({ create: { width: 900, height: 600, channels: 3, background: "#336699" } })
      .withExif({ IFD3: { GPSLatitudeRef: "N", GPSLatitude: "10/1 18/1 0/1" } })
      .jpeg()
      .toBuffer();
    await adminBucket().file(photoPath).save(original, { contentType: "image/jpeg" });
    await officer.call("setVendorPhoto", { vendorId: v.id, photoPath });
    const { photo } = await open();
    const metadata = await sharp(Buffer.from((photo ?? "").split(",")[1], "base64")).metadata();
    expect(metadata).toMatchObject({ format: "jpeg", width: 480, height: 320 });
    expect(metadata.exif).toBeUndefined();

    await adminDb().doc(`vendors/${v.id}`).update({ expiryDate: yesterday() });
    expect((await open()).status).toBe("expired");
    await adminDb().doc(`vendors/${v.id}`).update({ status: "revoked" });
    expect((await open()).status).toBe("revoked");
    expect((await adminDb().collection("scans").get()).size).toBe(0);
  });

  it("every token that opens nothing fails the same way; verifyPass still records a full link as tampered (AC3)", async () => {
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    const replaced = v.qrToken;
    const current = (await officer.call<VendorDto>("regenerateVendorQr", { vendorId: v.id })).qrToken ?? "";
    const unknown = signQrToken(loadSigningKey(devPrivateKeyPem()), { id: id(9000), exp: v.expiryDate });
    const tokens = [undefined, 42, "", "x".repeat(2000), current.replace(/^CP1\../, "CP1.f"), unknown, replaced];
    for (const token of tokens) {
      expect(await failure(anon.call("getPublicPass", { token }))).toMatchObject(NOT_FOUND);
    }
    const link = `https://example.test/v#${current}`;
    expect((await inspector.call<VerifyResult>("verifyPass", { token: link })).status).toBe("tampered");
  });
});

describe("verifyPass with a printed Vendor ID (printed-id-match)", () => {
  beforeEach(resetData);
  const key = () => loadSigningKey(devPrivateKeyPem());
  const scanDoc = async (scanId: string) => (await adminDb().doc(`scans/${scanId}`).get()).data();

  it("matching printed ID (any case) gives today's result and records printedId", async () => {
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    const result = await inspector.call<VerifyResult>("verifyPass", { token: v.qrToken, printedId: ` ${v.id.toLowerCase()} ` });
    expect(result).toMatchObject({ status: "valid", printedId: v.id });
    expect(result.ownerStatus).toBeUndefined();
    expect(await scanDoc(result.scanId)).toMatchObject({ tokenId: v.id, status: "valid", method: "qr", printedId: v.id });
  });

  it("id-mismatch: a registered QR with a different printed ID returns the QR owner's summary", async () => {
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    const printed = id(4321);
    const result = await inspector.call<VerifyResult>("verifyPass", { token: v.qrToken, printedId: printed });
    expect(result).toMatchObject({ status: "id-mismatch", printedId: printed, ownerStatus: "valid" });
    expect(result.vendor).toEqual({
      id: v.id,
      fullName: v.fullName,
      associationName: TEST_ASSOCIATION.name,
      businessType: "Dry goods",
      expiryDate: v.expiryDate,
      photoPath: null,
    });
    for (const field of ["birthDate", "contactNumber", "residentialAddress", "businessAddress", "emergencyContactName", "qrToken"]) {
      expect(result.vendor).not.toHaveProperty(field);
    }
    expect(await scanDoc(result.scanId)).toMatchObject({
      tokenId: v.id,
      status: "id-mismatch",
      method: "qr",
      printedId: printed,
      scannedBy: "inspector1",
    });
    // The owner's revoked status is reported with the mismatch.
    await adminDb().doc(`vendors/${v.id}`).update({ status: "revoked" });
    const revoked = await inspector.call<VerifyResult>("verifyPass", { token: v.qrToken, printedId: printed });
    expect(revoked).toMatchObject({ status: "id-mismatch", ownerStatus: "revoked" });
  });

  it("not-registered when the printed ID differs and the QR's vendor has no doc", async () => {
    const token = signQrToken(key(), { id: id(7777), exp: "2030-01-01" });
    const result = await inspector.call<VerifyResult>("verifyPass", { token, printedId: id(7778) });
    expect(result).toMatchObject({ status: "not-registered", printedId: id(7778) });
    expect(result.vendor).toBeUndefined();
    expect(await scanDoc(result.scanId)).toMatchObject({ tokenId: id(7777), status: "not-registered", printedId: id(7778) });
  });

  it("a tampered QR stays tampered with a printed ID; no printedId records null", async () => {
    const withId = await inspector.call<VerifyResult>("verifyPass", { token: "garbage", printedId: id(1) });
    expect(withId.status).toBe("tampered");
    expect(await scanDoc(withId.scanId)).toMatchObject({ tokenId: null, status: "tampered", printedId: id(1) });
    const without = await inspector.call<VerifyResult>("verifyPass", { token: "garbage" });
    expect(without.printedId).toBeUndefined();
    expect(await scanDoc(without.scanId)).toMatchObject({ status: "tampered", method: "qr", printedId: null });
  });

  it("a malformed printedId is invalid-argument and writes no scan doc", async () => {
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    for (const printedId of ["", "CEB-VND-2026-0000", "CEB-VND-26-1", 7]) {
      expect(await errorCode(inspector.call("verifyPass", { token: v.qrToken, printedId }))).toBe("invalid-argument");
    }
    expect((await adminDb().collection("scans").get()).size).toBe(0);
  });

  it("recordScanAction: reported fits id-mismatch; inspected / renewal-flagged do not", async () => {
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    const scan = await inspector.call<VerifyResult>("verifyPass", { token: v.qrToken, printedId: id(4321) });
    expect(scan.status).toBe("id-mismatch");
    for (const action of ["inspected", "renewal-flagged"]) {
      expect(await errorCode(inspector.call("recordScanAction", { scanId: scan.scanId, action }))).toBe("failed-precondition");
    }
    expect((await inspector.call<ActionResult>("recordScanAction", { scanId: scan.scanId, action: "reported" })).action).toBe(
      "reported",
    );
  });
});

describe("verifyPass with card details read by OCR (printed-id-match Amendment A)", () => {
  beforeEach(resetData);
  const scanDoc = async (scanId: string) => (await adminDb().doc(`scans/${scanId}`).get()).data();
  const cardOf = (v: VendorDto) => ({
    // OCR read every 0 as O, in lower case.
    vendorId: v.id.replace(/0/g, "O").toLowerCase(),
    fullName: v.fullName.toUpperCase(),
    associationName: TEST_ASSOCIATION.name,
    businessType: "DRY GOODS",
    expiryDate: v.expiryDate,
  });

  it("a matching card (OCR digit swaps, upper case) gives valid with fieldChecks; the doc stores field + status only", async () => {
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    const result = await inspector.call<VerifyResult>("verifyPass", { token: v.qrToken, printed: cardOf(v) });
    expect(result).toMatchObject({ status: "valid", printedId: v.id });
    expect(result.fieldChecks).toEqual([
      { field: "vendorId", status: "match" },
      { field: "fullName", status: "match" },
      { field: "associationName", status: "match" },
      { field: "businessType", status: "match" },
      { field: "expiryDate", status: "match" },
    ]);
    const doc = await scanDoc(result.scanId);
    expect(doc).toMatchObject({ status: "valid", method: "qr", printedId: v.id, fieldChecks: result.fieldChecks });
    expect(JSON.stringify(doc)).not.toContain(TEST_ASSOCIATION.name);
  });

  it("a card whose name belongs to another vendor gives id-mismatch with the owner and per-field checks", async () => {
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    const result = await inspector.call<VerifyResult>("verifyPass", {
      token: v.qrToken,
      printed: { vendorId: v.id, fullName: "SAMPLEVENDOR, ZULU Q.", businessType: "FISH" },
    });
    expect(result).toMatchObject({ status: "id-mismatch", ownerStatus: "valid", printedId: v.id });
    expect(result.vendor?.id).toBe(v.id);
    expect(result.fieldChecks?.map((c) => c.status)).toEqual(["match", "mismatch", "unread", "mismatch", "unread"]);
    expect(await scanDoc(result.scanId)).toMatchObject({ status: "id-mismatch", fieldChecks: result.fieldChecks });
  });

  it("oversize or invalid printed fields are invalid-argument and write no scan doc", async () => {
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    for (const printed of [
      { vendorId: v.id, fullName: "A".repeat(201) },
      { vendorId: v.id, expiryDate: "next year" },
      { vendorId: "CEB-VND-26-1" },
      "not an object",
    ]) {
      expect(await errorCode(inspector.call("verifyPass", { token: v.qrToken, printed }))).toBe("invalid-argument");
    }
    expect((await adminDb().collection("scans").get()).size).toBe(0);
  });

  it("only printedId, or no printed data, behaves as before (fieldChecks null in the doc)", async () => {
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    const typed = await inspector.call<VerifyResult>("verifyPass", { token: v.qrToken, printedId: v.id });
    expect(typed.status).toBe("valid");
    expect(typed.fieldChecks).toBeUndefined();
    expect(await scanDoc(typed.scanId)).toMatchObject({ printedId: v.id, fieldChecks: null });
    const none = await inspector.call<VerifyResult>("verifyPass", { token: v.qrToken });
    expect(none.status).toBe("valid");
    expect(none.fieldChecks).toBeUndefined();
    expect(await scanDoc(none.scanId)).toMatchObject({ printedId: null, fieldChecks: null });
  });
});

describe("VE3 / VE5 updateVendor", () => {
  beforeEach(resetData);

  it("persists edits, keeps id/issuedAt/source, records updatedAt/updatedBy", async () => {
    await createAssociation(OTHER_ASSOCIATION);
    const v = await officer.call<VendorDto & Record<string, unknown>>("issueVendor", vendorInput(1));
    const before = (await adminDb().doc(`vendors/${v.id}`).get()).data()!;
    const updated = await officer.call<VendorDto & Record<string, unknown>>("updateVendor", {
      vendorId: v.id,
      patch: {
        fullName: "Test Vendor Renamed",
        associationCode: OTHER_ASSOCIATION.code,
        businessType: "Candles",
        contactNumber: null,
        civilStatus: "Single",
      },
    });
    expect(updated).toMatchObject({
      id: v.id,
      fullName: "Test Vendor Renamed",
      associationCode: OTHER_ASSOCIATION.code,
      associationName: OTHER_ASSOCIATION.name,
      businessType: "Candles",
      contactNumber: null,
      civilStatus: "Single",
      source: "manual",
      issuedAt: v.issuedAt,
      expiryDate: v.expiryDate,
      qrToken: v.qrToken,
    });
    const stored = (await adminDb().doc(`vendors/${v.id}`).get()).data()!;
    expect(stored).toMatchObject({
      fullName: "Test Vendor Renamed",
      fullNameKey: "test vendor renamed",
      associationCode: OTHER_ASSOCIATION.code,
      contactNumber: null,
      updatedBy: "officer1",
      issuedBy: "officer1",
      source: "manual",
    });
    expect(stored.updatedAt).toBeInstanceOf(Timestamp);
    expect((stored.issuedAt as Timestamp).isEqual(before.issuedAt as Timestamp)).toBe(true);
    // The unchanged-expiry token still verifies.
    expect((await inspector.call<VerifyResult>("verifyPass", { token: v.qrToken })).status).toBe("valid");
  });

  it("invalid input returns field errors and saves nothing", async () => {
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    let details: unknown;
    try {
      await officer.call("updateVendor", { vendorId: v.id, patch: { fullName: "", contactNumber: "12345", expiryDate: "2020-13-01" } });
    } catch (error) {
      expect(String((error as { code?: string }).code)).toBe("functions/invalid-argument");
      details = (error as { details?: unknown }).details;
    }
    expect(details).toEqual({
      fieldErrors: {
        fullName: "Enter the vendor's full name",
        contactNumber: "Enter a PH mobile number (09XXXXXXXXX or +639XXXXXXXXX)",
        expiryDate: "Enter a real date as YYYY-MM-DD",
      },
    });
    expect((await adminDb().doc(`vendors/${v.id}`).get()).get("fullName")).toBe(v.fullName);
    for (const patch of [{ id: id(5) }, { source: "import" }, { issuedAt: "2020-01-01" }, {}]) {
      expect(await errorCode(officer.call("updateVendor", { vendorId: v.id, patch }))).toBe("invalid-argument");
    }
    expect(
      await errorCode(officer.call("updateVendor", { vendorId: v.id, patch: { associationCode: "NOPE" } })),
    ).toBe("invalid-argument");
  });

  it("rejects a name that duplicates ANOTHER vendor; keeping its own name is fine", async () => {
    const a = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    const b = await officer.call<VendorDto>("issueVendor", vendorInput(2));
    // duplicate-all-details: a duplicate only when every detail then matches the other vendor.
    // ci-location-live-view: the address is locked in the portal, so b's address is seeded to match a's.
    await adminDb().doc(`vendors/${b.id}`).update({ businessAddress: "Test Street 1" });
    expect(
      await errorCode(officer.call("updateVendor", { vendorId: b.id, patch: { fullName: a.fullName.toUpperCase() } })),
    ).toBe("already-exists");
    expect((await adminDb().doc(`vendors/${b.id}`).get()).get("fullName")).toBe(b.fullName);
    // Its own name and its own (unchanged) address are fine.
    const same = await officer.call<VendorDto>("updateVendor", {
      vendorId: a.id,
      patch: { fullName: a.fullName, businessAddress: "Test Street 1" },
    });
    expect(same.fullName).toBe(a.fullName);
  });

  it("not-found for an unknown vendor", async () => {
    expect(await errorCode(officer.call("updateVendor", { vendorId: id(9000), patch: { fullName: "Test Vendor Q" } }))).toBe(
      "not-found",
    );
  });

  it("changing the expiry re-signs the QR: new token valid, old token mismatch", async () => {
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    const newExpiry = new Date(Date.now() + 2 * 365 * 86_400_000).toISOString().slice(0, 10);
    const updated = await officer.call<VendorDto>("updateVendor", { vendorId: v.id, patch: { expiryDate: newExpiry } });
    expect(updated.expiryDate).toBe(newExpiry);
    expect(updated.qrToken).not.toBe(v.qrToken);
    expect((await adminDb().doc(`vendors/${v.id}`).get()).get("qrToken")).toBe(updated.qrToken);
    expect((await inspector.call<VerifyResult>("verifyPass", { token: updated.qrToken })).status).toBe("valid");
    expect((await inspector.call<VerifyResult>("verifyPass", { token: v.qrToken })).status).toBe("mismatch");
  });

  it("emulator testing aid: a past expiry is saved and re-signed; the new token verifies as expired", async () => {
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    const expiryDate = yesterday();
    const updated = await officer.call<VendorDto>("updateVendor", { vendorId: v.id, patch: { expiryDate } });
    expect(updated.expiryDate).toBe(expiryDate);
    expect(updated.qrToken).not.toBe(v.qrToken);
    expect((await inspector.call<VerifyResult>("verifyPass", { token: updated.qrToken })).status).toBe("expired");
  });
});

/** Writes a vendor doc directly (synthetic), e.g. with a past expiry the callables would reject. */
async function seedVendor(vid: string, patch: Record<string, unknown> = {}): Promise<void> {
  await adminDb()
    .doc(`vendors/${vid}`)
    .set({
      id: vid,
      fullName: "Seeded Vendor",
      fullNameKey: "seeded vendor",
      associationCode: TEST_ASSOCIATION.code,
      associationName: TEST_ASSOCIATION.name,
      businessType: "Dry goods",
      businessAddress: "Test Street",
      contactNumber: "09170005001",
      sex: "F",
      birthDate: "1980-01-31",
      civilStatus: null,
      birthPlace: null,
      residentialAddress: "Test Road",
      registeredBarangay: null,
      expiryDate: "2030-01-31",
      photoPath: null,
      issuedAt: Timestamp.now(),
      issuedBy: "officer1",
      source: "manual",
      status: "active",
      qrToken: null,
      ...patch,
    });
}

describe("lookupPass (manual Vendor ID check)", () => {
  beforeEach(resetData);

  it("valid: returns the scanner-safe summary, scanId and method, and writes a manual scan doc", async () => {
    const v = await officer.call<VendorDto>("issueVendor", vendorInput(1));
    const result = await inspector.call<VerifyResult>("lookupPass", { vendorId: v.id });
    expect(result).toMatchObject({ status: "valid", method: "manual" });
    expect(result.vendor).toEqual({
      id: v.id,
      fullName: v.fullName,
      associationName: TEST_ASSOCIATION.name,
      businessType: "Dry goods",
      expiryDate: v.expiryDate,
      photoPath: null,
    });
    expect(Number.isNaN(Date.parse(result.checkedAt))).toBe(false);
    const doc = await adminDb().doc(`scans/${result.scanId}`).get();
    expect(doc.data()).toMatchObject({ tokenId: v.id, status: "valid", method: "manual", scannedBy: "inspector1" });
  });

  it("expired: expiry before today in Manila", async () => {
    await seedVendor(id(8100), { expiryDate: yesterday() });
    const result = await inspector.call<VerifyResult>("lookupPass", { vendorId: id(8100) });
    expect(result.status).toBe("expired");
    expect(result.vendor?.expiryDate).toBe(yesterday());
  });

  it("valid on the expiry day itself", async () => {
    await seedVendor(id(8101), { expiryDate: formatIsoDate(manilaDate(new Date())) });
    expect((await officer.call<VerifyResult>("lookupPass", { vendorId: id(8101) })).status).toBe("valid");
  });

  it("revoked", async () => {
    await seedVendor(id(8102), { status: "revoked" });
    expect((await inspector.call<VerifyResult>("lookupPass", { vendorId: id(8102) })).status).toBe("revoked");
  });

  it("not-registered: no vendor summary, scan doc keeps the typed ID", async () => {
    const result = await inspector.call<VerifyResult>("lookupPass", { vendorId: id(9999) });
    expect(result.status).toBe("not-registered");
    expect(result.vendor).toBeUndefined();
    expect((await adminDb().doc(`scans/${result.scanId}`).get()).data()).toMatchObject({
      tokenId: id(9999),
      method: "manual",
    });
  });

  it("never returns private fields", async () => {
    await seedVendor(id(8103));
    const result = await inspector.call<VerifyResult>("lookupPass", { vendorId: id(8103) });
    for (const field of ["birthDate", "contactNumber", "residentialAddress", "businessAddress", "sex", "qrToken"]) {
      expect(result.vendor).not.toHaveProperty(field);
    }
  });

  it("invalid-argument for a malformed ID, and writes no scan doc", async () => {
    for (const data of [{ vendorId: "CEB-VND-26-1" }, { vendorId: "" }, { vendorId: 7 }, null]) {
      expect(await errorCode(inspector.call("lookupPass", data))).toBe("invalid-argument");
    }
    expect((await adminDb().collection("scans").get()).size).toBe(0);
  });
});

describe("recordScanAction", () => {
  beforeEach(resetData);

  async function lookup(client: Client, vendorId: string): Promise<VerifyResult> {
    return client.call<VerifyResult>("lookupPass", { vendorId });
  }

  it("valid scan: inspected once; the second call is failed-precondition", async () => {
    await seedVendor(id(8200));
    const scan = await lookup(inspector, id(8200));
    const recorded = await inspector.call<ActionResult>("recordScanAction", { scanId: scan.scanId, action: "inspected" });
    expect(recorded).toMatchObject({ scanId: scan.scanId, action: "inspected" });
    expect(Number.isNaN(Date.parse(recorded.actionAt))).toBe(false);
    const doc = (await adminDb().doc(`scans/${scan.scanId}`).get()).data();
    expect(doc).toMatchObject({ action: "inspected", actionBy: "inspector1" });
    expect(doc?.actionAt).toBeInstanceOf(Timestamp);

    expect(await errorCode(inspector.call("recordScanAction", { scanId: scan.scanId, action: "inspected" }))).toBe(
      "failed-precondition",
    );
    // The first action stays.
    expect((await adminDb().doc(`scans/${scan.scanId}`).get()).data()?.actionAt).toEqual(doc?.actionAt);
  });

  it("only the scanner may record (permission-denied for another staff member)", async () => {
    await seedVendor(id(8201));
    const scan = await lookup(inspector, id(8201));
    expect(await errorCode(officer.call("recordScanAction", { scanId: scan.scanId, action: "inspected" }))).toBe(
      "permission-denied",
    );
    expect((await adminDb().doc(`scans/${scan.scanId}`).get()).data()?.action).toBeUndefined();
  });

  it("the action must fit the status", async () => {
    await seedVendor(id(8202), { expiryDate: yesterday() });
    await seedVendor(id(8203));
    const expired = await lookup(inspector, id(8202));
    const valid = await lookup(inspector, id(8203));
    const missing = await lookup(inspector, id(9998));
    const tampered = await inspector.call<VerifyResult>("verifyPass", { token: "garbage" });

    expect(await errorCode(inspector.call("recordScanAction", { scanId: expired.scanId, action: "inspected" }))).toBe(
      "failed-precondition",
    );
    expect(await errorCode(inspector.call("recordScanAction", { scanId: valid.scanId, action: "reported" }))).toBe(
      "failed-precondition",
    );
    expect(await errorCode(inspector.call("recordScanAction", { scanId: missing.scanId, action: "renewal-flagged" }))).toBe(
      "failed-precondition",
    );

    expect((await inspector.call<ActionResult>("recordScanAction", { scanId: expired.scanId, action: "renewal-flagged" })).action).toBe(
      "renewal-flagged",
    );
    expect((await inspector.call<ActionResult>("recordScanAction", { scanId: missing.scanId, action: "reported" })).action).toBe(
      "reported",
    );
    expect((await inspector.call<ActionResult>("recordScanAction", { scanId: tampered.scanId, action: "reported" })).action).toBe(
      "reported",
    );
  });

  it("not-found for an unknown scan; invalid-argument for bad input", async () => {
    expect(await errorCode(inspector.call("recordScanAction", { scanId: "nope", action: "inspected" }))).toBe("not-found");
    for (const data of [{ scanId: "a/b", action: "inspected" }, { scanId: "x", action: "approve" }, null]) {
      expect(await errorCode(inspector.call("recordScanAction", data))).toBe("invalid-argument");
    }
  });

  it("concurrent calls: exactly one wins", async () => {
    await seedVendor(id(8204));
    const scan = await lookup(inspector, id(8204));
    const codes = await Promise.all(
      [1, 2, 3].map(() => errorCode(inspector.call("recordScanAction", { scanId: scan.scanId, action: "inspected" }))),
    );
    expect(codes.filter((c) => c === "ok")).toHaveLength(1);
    expect(codes.filter((c) => c === "failed-precondition")).toHaveLength(2);
  });
});

/** scan-report-photo (Amendment A1): the photo sent as base64 in the report call. Synthetic bytes only. */
describe("recordScanAction with a report photo (scan-report-photo AC13)", () => {
  beforeEach(resetData);

  const MAX = 2 * 1024 * 1024;
  const jpeg = (size: number) => {
    const bytes = Buffer.alloc(size, 0x22);
    bytes.set([0xff, 0xd8, 0xff]);
    return bytes;
  };
  const photo = (bytes: Buffer, contentType = "image/jpeg") => ({ contentType, data: bytes.toString("base64") });
  /** Every report-photo object of a scan (fix cycle 1, D4: one object per request, `{requestId}.jpg`). */
  const filesOf = async (scanId: string) => (await adminBucket().getFiles({ prefix: `scan-reports/${scanId}/` }))[0];
  /** The object linked by the scan doc (`reportPhotoPath`), or a never-existing name when none is linked. */
  const fileOf = async (scanId: string) => {
    const path = (await adminDb().doc(`scans/${scanId}`).get()).data()?.reportPhotoPath;
    return adminBucket().file(typeof path === "string" ? path : `scan-reports/${scanId}/none.jpg`);
  };

  async function notRegisteredScan(seq: number): Promise<VerifyResult> {
    const scan = await inspector.call<VerifyResult>("lookupPass", { vendorId: id(seq) });
    expect(scan.status).toBe("not-registered");
    return scan;
  }

  it("stores the JPEG at scan-reports/{scanId}/{requestId}.jpg and links it with the action", async () => {
    const scan = await notRegisteredScan(9101);
    const bytes = jpeg(4096);
    const result = await inspector.call<ActionResult>("recordScanAction", {
      scanId: scan.scanId,
      action: "reported",
      reportPhoto: photo(bytes),
    });
    expect(result).toMatchObject({ scanId: scan.scanId, action: "reported", reportPhoto: true });
    const doc = (await adminDb().doc(`scans/${scan.scanId}`).get()).data();
    expect(doc).toMatchObject({ action: "reported", actionBy: "inspector1" });
    expect(doc?.reportPhotoPath).toMatch(new RegExp(`^scan-reports/${scan.scanId}/[0-9a-f-]{36}\\.jpg$`));
    const [metadata] = await (await fileOf(scan.scanId)).getMetadata();
    expect(metadata.contentType).toBe("image/jpeg");
    expect(Number(metadata.size)).toBe(bytes.length);
    const [stored] = await (await fileOf(scan.scanId)).download();
    expect(Buffer.compare(stored, bytes)).toBe(0);

    // A second report is already recorded, and the linked photo is not replaced.
    expect(
      await errorCode(inspector.call("recordScanAction", { scanId: scan.scanId, action: "reported", reportPhoto: photo(jpeg(10)) })),
    ).toBe("failed-precondition");
    expect(Number((await (await fileOf(scan.scanId)).getMetadata())[0].size)).toBe(bytes.length);
    expect((await filesOf(scan.scanId)).map((f) => f.name)).toEqual([doc?.reportPhotoPath]);
  });

  // Fix cycle 1, D4: concurrent reports never overwrite the linked photo, and losers leave no orphan.
  it("concurrent reports with different photos: one wins, its own bytes stay linked, no other object is left", async () => {
    for (const seq of [9111, 9112, 9113, 9114]) {
      const scan = await notRegisteredScan(seq);
      const sent = [1, 2, 3, 4].map((n) => jpeg(2048 + n * 512));
      const codes = await Promise.all(
        sent.map((bytes) => errorCode(inspector.call("recordScanAction", { scanId: scan.scanId, action: "reported", reportPhoto: photo(bytes) }))),
      );
      expect(codes.filter((c) => c === "ok")).toHaveLength(1);
      expect(codes.filter((c) => c === "failed-precondition")).toHaveLength(3);
      const winner = sent[codes.indexOf("ok")];
      const [stored] = await (await fileOf(scan.scanId)).download();
      expect(stored.length).toBe(winner.length);
      expect(Buffer.compare(stored, winner)).toBe(0);
      const linked = (await adminDb().doc(`scans/${scan.scanId}`).get()).data()?.reportPhotoPath;
      expect((await filesOf(scan.scanId)).map((f) => f.name)).toEqual([linked]);
    }
  });

  it("a 2 MB photo is accepted", async () => {
    const scan = await notRegisteredScan(9102);
    const result = await inspector.call<ActionResult>("recordScanAction", { scanId: scan.scanId, action: "reported", reportPhoto: photo(jpeg(MAX)) });
    expect(result.reportPhoto).toBe(true);
  });

  it.each([
    ["not a JPEG (PNG bytes)", () => photo(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
    ["over 2 MB", () => photo(jpeg(MAX + 1))],
    ["not base64", () => ({ contentType: "image/jpeg", data: "@@@@" })],
    ["empty", () => ({ contentType: "image/jpeg", data: "" })],
  ])("rejects a photo that is %s: failed-precondition / report-photo-invalid, nothing written", async (_, make) => {
    const scan = await notRegisteredScan(9103);
    const result = await failure(inspector.call("recordScanAction", { scanId: scan.scanId, action: "reported", reportPhoto: make() }));
    expect(result.code).toBe("failed-precondition");
    expect(result.details).toEqual({ reason: "report-photo-invalid" });
    expect((await adminDb().doc(`scans/${scan.scanId}`).get()).data()?.action).toBeUndefined();
    expect(await filesOf(scan.scanId)).toEqual([]);
    // The scan stays unreported: a retry with a good photo (or none) still works.
    expect((await inspector.call<ActionResult>("recordScanAction", { scanId: scan.scanId, action: "reported" })).action).toBe("reported");
  });

  it("invalid-argument for a bad shape, a PNG content type, or a non-reported action", async () => {
    await seedVendor(id(8210));
    const valid = await inspector.call<VerifyResult>("lookupPass", { vendorId: id(8210) });
    const scan = await notRegisteredScan(9104);
    for (const reportPhoto of [true, "abc", { contentType: "image/png", data: jpeg(10).toString("base64") }, { contentType: "image/jpeg" }]) {
      expect(await errorCode(inspector.call("recordScanAction", { scanId: scan.scanId, action: "reported", reportPhoto }))).toBe(
        "invalid-argument",
      );
    }
    expect(
      await errorCode(inspector.call("recordScanAction", { scanId: valid.scanId, action: "inspected", reportPhoto: photo(jpeg(10)) })),
    ).toBe("invalid-argument");
    expect((await adminDb().doc(`scans/${valid.scanId}`).get()).data()?.action).toBeUndefined();
  });

  it("checks ownership and status before the photo: another user's scan is permission-denied, nothing stored", async () => {
    const scan = await notRegisteredScan(9105);
    // Even an invalid photo gives permission-denied: the photo is never looked at for someone else's scan.
    expect(
      await errorCode(officer.call("recordScanAction", { scanId: scan.scanId, action: "reported", reportPhoto: { contentType: "image/jpeg", data: "@@@@" } })),
    ).toBe("permission-denied");
    expect(await errorCode(officer.call("recordScanAction", { scanId: scan.scanId, action: "reported", reportPhoto: photo(jpeg(10)) }))).toBe(
      "permission-denied",
    );
    expect(await filesOf(scan.scanId)).toEqual([]);

    await seedVendor(id(8211));
    const valid = await inspector.call<VerifyResult>("lookupPass", { vendorId: id(8211) });
    expect(await errorCode(inspector.call("recordScanAction", { scanId: valid.scanId, action: "reported", reportPhoto: photo(jpeg(10)) }))).toBe(
      "failed-precondition",
    );
    expect(await filesOf(valid.scanId)).toEqual([]);
    expect(await errorCode(inspector.call("recordScanAction", { scanId: "nope", action: "reported", reportPhoto: photo(jpeg(10)) }))).toBe(
      "not-found",
    );
  });

  it("without reportPhoto the report behaves as before (no reportPhotoPath, no reportPhoto flag)", async () => {
    const scan = await notRegisteredScan(9106);
    const result = await inspector.call<ActionResult>("recordScanAction", { scanId: scan.scanId, action: "reported" });
    expect(result).not.toHaveProperty("reportPhoto");
    expect((await adminDb().doc(`scans/${scan.scanId}`).get()).data()).not.toHaveProperty("reportPhotoPath");
  });
});

describe("UA44 a Super Admin passes every role check; superAdmin alone passes none", () => {
  beforeEach(resetData);

  it("an expanded Super Admin issues, edits and regenerates vendors, and scans like an inspector", async () => {
    expect(await errorCode(superAdmin.call("peekNextVendorId"))).toBe("ok");
    const v = await superAdmin.call<VendorDto>("issueVendor", vendorInput(40));
    expect((await superAdmin.call<VendorDto>("updateVendor", { vendorId: v.id, patch: { businessType: "Candles" } })).id).toBe(v.id);
    const regenerated = await superAdmin.call<VendorDto>("regenerateVendorQr", { vendorId: v.id });
    const verified = await superAdmin.call<VerifyResult>("verifyPass", { token: regenerated.qrToken });
    expect(verified.status).toBe("valid");
    const looked = await superAdmin.call<VerifyResult>("lookupPass", { vendorId: v.id });
    expect(looked.status).toBe("valid");
    expect((await superAdmin.call<ActionResult>("recordScanAction", { scanId: looked.scanId, action: "inspected" })).action).toBe(
      "inspected",
    );
    expect((await superAdmin.call<{ roles: string[] }>("getOfficerProfile")).roles).toEqual(ALL_ROLES);
  });

  it("{ superAdmin } alone (not expanded) is denied on vendor, scan and account callables", async () => {
    const denied: [string, unknown][] = [
      ["issueVendor", vendorInput(41)],
      ["verifyPass", { token: "CP1.x.y" }],
      ["lookupPass", { vendorId: id(1) }],
      ["listAccounts", null],
      ["createAccount", { name: "QA Nobody", email: "qa-nobody@example.test", roles: ["ccto"] }],
      ["updateAccount", { uid: "officer1", name: "QA Renamed" }],
      ["setAccountActive", { uid: "officer1", active: false }],
      ["regenerateActivation", { uid: "officer1" }],
    ];
    for (const [name, data] of denied) expect(await errorCode(onlySuper.call(name, data))).toBe("permission-denied");
  });
});
