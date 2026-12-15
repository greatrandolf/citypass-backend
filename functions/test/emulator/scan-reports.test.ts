/** inspector-reports-log AC1–AC8: report note/location, the reports log callables and the investigation workflow, against the emulators. Synthetic data only. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import sharp from "sharp";
import {
  adminBucket,
  adminDb,
  clearAuth,
  clearFirestore,
  clientFor,
  closeAdmin,
  closeClients,
  createAssociation,
  createStaff,
  createUser,
  errorCode,
  expandedSuperAdmin,
  TEST_ASSOCIATION,
  type Client,
} from "./helpers.js";

type Summary = {
  scanId: string;
  scannedAt: string;
  reportedAt: string;
  status: string;
  checkedId: string | null;
  printedId: string | null;
  vendorName: string | null;
  reporter: { uid: string; name: string };
  notePreview: string | null;
  hasPhoto: boolean;
  hasLocation: boolean;
  investigationStatus: string;
};
type Detail = Summary & {
  method: string;
  note: string | null;
  location: { lat: number; lng: number; accuracyM: number | null } | null;
  fieldChecks: { field: string; status: string }[] | null;
  vendor: Record<string, unknown> | null;
  investigation: { status: string; updatedAt: string | null; updatedByName: string | null };
  notes: { at: string; byName: string; text: string; from: string | null; to: string | null }[];
};
type ListResult = { reports: Summary[]; truncated: boolean };
type VerifyResult = { status: string; scanId: string };

const VID = "CEB-VND-2026-7001";
const clients: Client[] = [];
let officer: Client;
let superAdmin: Client;
let inspector: Client;
let adminOnly: Client;
let sweeper: Client;
let inactive: Client;
let anon: Client;

beforeAll(async () => {
  await clearAuth();
  await clearFirestore();
  await createStaff("rofficer1", ["officer"]);
  await expandedSuperAdmin("rsuper1");
  await createStaff("rinspector1", ["inspector"]);
  await createStaff("radmin1", ["admin"]);
  await createStaff("rsweeper1", ["streetSweeper"]);
  await createUser("rinactive1", { officer: true }, { active: false, roles: ["officer"] });
  officer = await clientFor("rofficer1");
  superAdmin = await clientFor("rsuper1");
  inspector = await clientFor("rinspector1");
  adminOnly = await clientFor("radmin1");
  sweeper = await clientFor("rsweeper1");
  inactive = await clientFor("rinactive1");
  anon = await clientFor(null);
  clients.push(officer, superAdmin, inspector, adminOnly, sweeper, inactive, anon);
});

afterAll(async () => {
  await closeClients(clients);
  await clearFirestore();
  await clearAuth();
  await closeAdmin();
});

beforeEach(async () => {
  const db = adminDb();
  await db.recursiveDelete(db.collection("scans"));
  for (const name of ["vendors", "associations"]) {
    const snap = await db.collection(name).get();
    await Promise.all(snap.docs.map((d) => d.ref.delete()));
  }
  await createAssociation(TEST_ASSOCIATION);
});

/** A vendor with every private field filled in (so AC5 can prove none leaks). */
async function seedVendor(id = VID): Promise<void> {
  await adminDb()
    .doc(`vendors/${id}`)
    .set({
      id,
      fullName: "REPORTED, VENDOR A",
      fullNameKey: "reported, vendor a",
      associationCode: TEST_ASSOCIATION.code,
      associationName: TEST_ASSOCIATION.name,
      businessType: "Dry goods",
      businessAddress: "PRIVATE BUSINESS ADDRESS",
      contactNumber: "09170009999",
      sex: "F",
      birthDate: "1980-01-31",
      civilStatus: "SINGLE",
      birthPlace: "TEST TOWN",
      residentialAddress: "PRIVATE RESIDENTIAL ADDRESS",
      registeredBarangay: "TEST BARANGAY",
      emergencyContactName: "PRIVATE CONTACT",
      emergencyContactAddress: "PRIVATE CONTACT ADDRESS",
      emergencyContactNumber: "09170008888",
      expiryDate: "2030-01-31",
      photoPath: "vendor-photos/x/y.jpg",
      issuedAt: Timestamp.now(),
      issuedBy: "rofficer1",
      source: "manual",
      status: "active",
      qrToken: "CP1.private.token",
    });
}

/** Writes `scans/{id}` directly: a report scanned at `atIso`, by rinspector1 unless patched. */
async function seedReport(id: string, atIso: string, patch: Record<string, unknown> = {}): Promise<void> {
  const at = Timestamp.fromDate(new Date(atIso));
  await adminDb()
    .doc(`scans/${id}`)
    .set({
      tokenId: null,
      status: "not-registered",
      method: "manual",
      printedId: null,
      scannedBy: "rinspector1",
      at,
      action: "reported",
      actionBy: "rinspector1",
      actionAt: Timestamp.fromMillis(at.toMillis() + 60_000),
      ...patch,
    });
}

async function notRegisteredScan(seq: number): Promise<VerifyResult> {
  const scan = await inspector.call<VerifyResult>("lookupPass", { vendorId: `CEB-VND-2026-${String(seq).padStart(4, "0")}` });
  expect(scan.status).toBe("not-registered");
  return scan;
}

describe("AC1 recordScanAction with reportNote and reportLocation", () => {
  const location = { lat: 10.29361, lng: 123.90245, accuracyM: 12 };

  it("stores the trimmed note, the location and investigation new", async () => {
    const scan = await notRegisteredScan(7101);
    const result = await inspector.call<Record<string, unknown>>("recordScanAction", {
      scanId: scan.scanId,
      action: "reported",
      reportNote: "  Seen at stall 4  ",
      reportLocation: location,
    });
    expect(result).toMatchObject({ scanId: scan.scanId, action: "reported", note: true, location: true });
    const doc = (await adminDb().doc(`scans/${scan.scanId}`).get()).data();
    expect(doc?.reportNote).toBe("Seen at stall 4");
    expect(doc?.reportLocation).toEqual(location);
    expect(doc?.investigation).toMatchObject({ status: "new", updatedBy: "rinspector1" });
    expect(doc?.investigation.updatedAt).toEqual(doc?.actionAt);
  });

  it("invalid-argument and nothing written for a long note, inspected with extras, lat 91, accuracyM -1", async () => {
    const scan = await notRegisteredScan(7102);
    const bad: Record<string, unknown>[] = [
      { action: "reported", reportNote: "a".repeat(501) },
      { action: "inspected", reportNote: "x" },
      { action: "inspected", reportLocation: location },
      { action: "reported", reportLocation: { ...location, lat: 91 } },
      { action: "reported", reportLocation: { ...location, accuracyM: -1 } },
    ];
    for (const patch of bad) {
      expect(await errorCode(inspector.call("recordScanAction", { scanId: scan.scanId, ...patch }))).toBe("invalid-argument");
    }
    const doc = (await adminDb().doc(`scans/${scan.scanId}`).get()).data();
    expect(doc?.action).toBeUndefined();
    expect(doc).not.toHaveProperty("reportNote");
    expect(doc).not.toHaveProperty("investigation");
  });

  it("a report without the new fields has no note/location flags (old request shape)", async () => {
    const scan = await notRegisteredScan(7103);
    const result = await inspector.call<Record<string, unknown>>("recordScanAction", { scanId: scan.scanId, action: "reported" });
    expect(result).not.toHaveProperty("note");
    expect(result).not.toHaveProperty("location");
    const doc = (await adminDb().doc(`scans/${scan.scanId}`).get()).data();
    expect(doc).not.toHaveProperty("reportNote");
    expect(doc).not.toHaveProperty("reportLocation");
    expect(doc?.investigation?.status).toBe("new");
  });
});

describe("AC2 listScanReports access", () => {
  const range = { from: "2026-12-07", to: "2026-12-08" };

  it("officers and expanded Super Admins may list", async () => {
    expect(await errorCode(officer.call("listScanReports", range))).toBe("ok");
    expect(await errorCode(superAdmin.call("listScanReports", range))).toBe("ok");
  });

  it("inspector-only, admin-only, sweeper-only, deactivated officer and anonymous are denied (every report callable)", async () => {
    const calls: [string, unknown][] = [
      ["listScanReports", range],
      ["getScanReport", { scanId: "s1" }],
      ["getScanReportPhoto", { scanId: "s1", variant: "thumb" }],
      ["updateScanReport", { scanId: "s1", status: "investigating" }],
    ];
    for (const [name, data] of calls) {
      for (const client of [inspector, adminOnly, sweeper, inactive]) {
        expect(await errorCode(client.call(name, data))).toBe("permission-denied");
      }
      expect(await errorCode(anon.call(name, data))).toBe("unauthenticated");
    }
  });
});

describe("AC3 / AC4 / AC5 list content, order, limits and privacy", () => {
  it("returns only the reports in the Manila range, newest first, with joins and legacy as new", async () => {
    await seedVendor();
    await seedReport("r0900", "2026-12-08T09:00:00+08:00", { tokenId: VID, status: "mismatch", method: "qr" });
    await seedReport("r2359", "2026-12-07T23:59:00+08:00", { investigation: { status: "resolved", updatedAt: Timestamp.now(), updatedBy: "rofficer1" } });
    await seedReport("r0001", "2026-12-08T00:01:00+08:00", { reportNote: "Near the gate" });
    // Not in the log: an inspected scan, an unreported red scan, and reports outside the range.
    await adminDb().doc("scans/inspected").set({ tokenId: VID, status: "valid", scannedBy: "rinspector1", at: Timestamp.fromDate(new Date("2026-12-08T10:00:00+08:00")), action: "inspected" });
    await adminDb().doc("scans/unreported").set({ tokenId: null, status: "tampered", scannedBy: "rinspector1", at: Timestamp.fromDate(new Date("2026-12-08T10:00:00+08:00")) });
    await seedReport("before", "2026-12-06T23:59:59+08:00");
    await seedReport("after", "2026-12-09T00:00:00+08:00");

    const result = await officer.call<ListResult>("listScanReports", { from: "2026-12-07", to: "2026-12-08" });
    expect(result.truncated).toBe(false);
    expect(result.reports.map((r) => r.scanId)).toEqual(["r0900", "r0001", "r2359"]);
    const [first, second, third] = result.reports;
    expect(first).toMatchObject({ vendorName: "REPORTED, VENDOR A", checkedId: VID, status: "mismatch", investigationStatus: "new" });
    expect(first.reporter).toEqual({ uid: "rinspector1", name: "Test rinspector1" });
    expect(second).toMatchObject({ vendorName: null, notePreview: "Near the gate", hasPhoto: false, hasLocation: false, investigationStatus: "new" });
    expect(third.investigationStatus).toBe("resolved");
    expect(first.scannedAt).toBe("2026-12-08T01:00:00.000Z");
  });

  it("invalid-argument for a range over 31 days, from after to, or a malformed date", async () => {
    for (const data of [
      { from: "2026-11-07", to: "2026-12-08" },
      { from: "2026-12-09", to: "2026-12-08" },
      { from: "2026-12-32", to: "2026-12-08" },
      { from: "yesterday", to: "2026-12-08" },
      null,
    ]) {
      expect(await errorCode(officer.call("listScanReports", data))).toBe("invalid-argument");
    }
    expect(await errorCode(officer.call("listScanReports", { from: "2026-11-08", to: "2026-12-08" }))).toBe("ok");
  });

  it("501 reports in range: 500 returned, newest first, truncated", async () => {
    const db = adminDb();
    const base = new Date("2026-12-01T08:00:00+08:00").getTime();
    for (let chunk = 0; chunk < 501; chunk += 250) {
      const batch = db.batch();
      for (let i = chunk; i < Math.min(chunk + 250, 501); i++) {
        const at = Timestamp.fromMillis(base + i * 60_000);
        batch.set(db.doc(`scans/bulk${String(i).padStart(3, "0")}`), {
          tokenId: null,
          status: "tampered",
          scannedBy: "rinspector1",
          at,
          action: "reported",
          actionBy: "rinspector1",
          actionAt: at,
        });
      }
      await batch.commit();
    }
    const result = await officer.call<ListResult>("listScanReports", { from: "2026-12-01", to: "2026-12-01" });
    expect(result.reports).toHaveLength(500);
    expect(result.truncated).toBe(true);
    expect(result.reports[0].scanId).toBe("bulk500");
    expect(result.reports[499].scanId).toBe("bulk001");
  });

  it("no list or detail response contains private vendor fields, the photo path or photo bytes", async () => {
    await seedVendor();
    await seedReport("priv", "2026-12-08T09:00:00+08:00", {
      tokenId: VID,
      status: "revoked",
      reportPhotoPath: "scan-reports/priv/abc.jpg",
      reportNote: "note",
      reportLocation: { lat: 10.3, lng: 123.9, accuracyM: 5 },
    });
    const list = await officer.call<ListResult>("listScanReports", { from: "2026-12-08", to: "2026-12-08" });
    const detail = await officer.call<Detail>("getScanReport", { scanId: "priv" });
    const json = JSON.stringify([list, detail]);
    for (const key of [
      "birthDate",
      "businessAddress",
      "residentialAddress",
      "contactNumber",
      "emergencyContact",
      "qrToken",
      "reportPhotoPath",
      "photoPath",
      "PRIVATE",
      "CP1.private",
      "scan-reports/",
      "base64",
    ]) {
      expect(json).not.toContain(key);
    }
    expect(detail.vendor).toEqual({
      id: VID,
      fullName: "REPORTED, VENDOR A",
      associationName: TEST_ASSOCIATION.name,
      businessType: "Dry goods",
      expiryDate: "2030-01-31",
      status: "active",
      // ci-pending-status AC5: the seeded vendor has no on-site verification.
      locationVerified: false,
    });
  });
});

describe("AC6 getScanReport", () => {
  it("returns note, location, field checks, vendor, investigation and notes newest first", async () => {
    await seedVendor();
    await seedReport("full", "2026-12-08T09:00:00+08:00", {
      tokenId: VID,
      status: "id-mismatch",
      method: "qr",
      printedId: "CEB-VND-2026-0002",
      fieldChecks: [
        { field: "fullName", status: "match" },
        { field: "vendorId", status: "mismatch" },
      ],
      reportNote: "Card looks altered",
      reportLocation: { lat: 10.29361, lng: 123.90245, accuracyM: 12 },
      reportPhotoPath: "scan-reports/full/abc.jpg",
    });
    await officer.call("updateScanReport", { scanId: "full", status: "investigating", note: "Checking" });
    await officer.call("updateScanReport", { scanId: "full", note: "Called the association" });
    const detail = await officer.call<Detail>("getScanReport", { scanId: "full" });
    expect(detail).toMatchObject({
      scanId: "full",
      method: "qr",
      status: "id-mismatch",
      checkedId: VID,
      printedId: "CEB-VND-2026-0002",
      note: "Card looks altered",
      location: { lat: 10.29361, lng: 123.90245, accuracyM: 12 },
      hasPhoto: true,
      hasLocation: true,
      investigationStatus: "investigating",
      investigation: { status: "investigating", updatedByName: "Test rofficer1" },
    });
    expect(detail.fieldChecks).toHaveLength(2);
    expect(detail.notes.map((n) => [n.text, n.from, n.to, n.byName])).toEqual([
      ["Called the association", null, null, "Test rofficer1"],
      ["Checking", "new", "investigating", "Test rofficer1"],
    ]);
  });

  it("a legacy report: note/location null, no photo, investigation new", async () => {
    await seedReport("legacy", "2026-12-08T09:00:00+08:00");
    const detail = await officer.call<Detail>("getScanReport", { scanId: "legacy" });
    expect(detail).toMatchObject({
      note: null,
      location: null,
      hasPhoto: false,
      vendor: null,
      fieldChecks: null,
      investigation: { status: "new", updatedAt: null, updatedByName: null },
      notes: [],
    });
  });

  it("ci-pending-status AC5: vendor.locationVerified is false before an on-site verification and true after", async () => {
    await seedVendor();
    await seedReport("pending", "2026-12-08T09:00:00+08:00", { tokenId: VID, status: "valid", method: "qr" });
    const before = await officer.call<Detail>("getScanReport", { scanId: "pending" });
    expect(before.vendor).toMatchObject({ id: VID, status: "active", locationVerified: false });
    // A pin set in the portal (no verification) is still unverified.
    await adminDb().doc(`vendors/${VID}`).update({ businessLocation: "10.293400,123.901200" });
    expect((await officer.call<Detail>("getScanReport", { scanId: "pending" })).vendor).toMatchObject({ locationVerified: false });
    await adminDb()
      .doc(`vendors/${VID}`)
      .update({
        locationVerification: {
          method: "on-site",
          byUid: "rinspector1",
          byName: "Test rinspector1",
          at: Timestamp.now(),
          accuracyM: 12,
          photoPath: `ci-location-photos/${VID}/req1.jpg`,
        },
      });
    const after = await officer.call<Detail>("getScanReport", { scanId: "pending" });
    expect(after.vendor).toMatchObject({ id: VID, locationVerified: true });
    const json = JSON.stringify(after);
    for (const needle of ["businessLocation", "locationVerification", "ci-location-photos", "10.2934"]) {
      expect(json).not.toContain(needle);
    }
  });

  it("not-found for a missing or unreported scan; invalid-argument for a bad scanId", async () => {
    await adminDb().doc("scans/plain").set({ tokenId: null, status: "tampered", scannedBy: "rinspector1", at: Timestamp.now() });
    expect(await errorCode(officer.call("getScanReport", { scanId: "missing" }))).toBe("not-found");
    expect(await errorCode(officer.call("getScanReport", { scanId: "plain" }))).toBe("not-found");
    expect(await errorCode(officer.call("getScanReport", { scanId: "a/b" }))).toBe("invalid-argument");
  });
});

describe("AC7 getScanReportPhoto", () => {
  const decode = (uri: string) => Buffer.from(uri.replace(/^data:image\/jpeg;base64,/, ""), "base64");

  async function seedPhotoReport(id: string): Promise<void> {
    const path = `scan-reports/${id}/0b6f0c1e-7d0a-4a51-9c39-2f5d3c1b9e10.jpg`;
    const jpeg = await sharp({ create: { width: 2400, height: 1800, channels: 3, background: { r: 200, g: 80, b: 40 } } })
      .jpeg()
      .withExif({ IFD0: { Copyright: "synthetic" } })
      .toBuffer();
    await adminBucket().file(path).save(jpeg, { resumable: false, contentType: "image/jpeg" });
    await seedReport(id, "2026-12-08T09:00:00+08:00", { reportPhotoPath: path });
  }

  it("thumb ≤ 240 px and full ≤ 1600 px JPEG data URIs without EXIF", async () => {
    await seedPhotoReport("photo1");
    for (const [variant, px] of [
      ["thumb", 240],
      ["full", 1600],
    ] as const) {
      const { photo } = await officer.call<{ photo: string | null }>("getScanReportPhoto", { scanId: "photo1", variant });
      expect(photo?.startsWith("data:image/jpeg;base64,")).toBe(true);
      const meta = await sharp(decode(photo as string)).metadata();
      expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBe(px);
      expect(meta.exif).toBeUndefined();
      expect(meta.xmp).toBeUndefined();
    }
  });

  it("photo null for a report without one; not-found for an unreported scan; invalid-argument for a bad variant", async () => {
    await seedReport("nophoto", "2026-12-08T09:00:00+08:00");
    expect(await officer.call("getScanReportPhoto", { scanId: "nophoto", variant: "thumb" })).toEqual({ photo: null });
    expect(await errorCode(officer.call("getScanReportPhoto", { scanId: "missing", variant: "thumb" }))).toBe("not-found");
    expect(await errorCode(officer.call("getScanReportPhoto", { scanId: "nophoto", variant: "raw" }))).toBe("invalid-argument");
  });

  it("denied for inspector, admin-only and anonymous callers", async () => {
    await seedPhotoReport("photo2");
    expect(await errorCode(inspector.call("getScanReportPhoto", { scanId: "photo2", variant: "full" }))).toBe("permission-denied");
    expect(await errorCode(adminOnly.call("getScanReportPhoto", { scanId: "photo2", variant: "full" }))).toBe("permission-denied");
    expect(await errorCode(anon.call("getScanReportPhoto", { scanId: "photo2", variant: "full" }))).toBe("unauthenticated");
  });
});

describe("AC8 updateScanReport", () => {
  const notesOf = async (id: string) => (await adminDb().collection(`scans/${id}/investigationNotes`).get()).docs.map((d) => d.data());
  const statusOf = async (id: string) => (await adminDb().doc(`scans/${id}`).get()).data()?.investigation?.status;

  it("new → investigating → resolved → investigating, and new → resolved; one entry per change", async () => {
    await seedReport("t1", "2026-12-08T09:00:00+08:00");
    let detail = await officer.call<Detail>("updateScanReport", { scanId: "t1", status: "investigating" });
    expect(detail.investigationStatus).toBe("investigating");
    detail = await officer.call<Detail>("updateScanReport", { scanId: "t1", status: "resolved", note: "Vendor re-issued" });
    expect(detail.investigation).toMatchObject({ status: "resolved", updatedByName: "Test rofficer1" });
    detail = await superAdmin.call<Detail>("updateScanReport", { scanId: "t1", status: "investigating", note: "Reopened" });
    expect(detail.investigationStatus).toBe("investigating");
    const notes = await notesOf("t1");
    expect(notes).toHaveLength(3);
    for (const n of notes) {
      expect(n.at).toBeInstanceOf(Timestamp);
      expect(typeof n.by).toBe("string");
    }
    expect(notes.map((n) => `${n.from}>${n.to}`).sort()).toEqual(["investigating>resolved", "new>investigating", "resolved>investigating"]);

    await seedReport("t2", "2026-12-08T09:00:00+08:00", { investigation: { status: "new", updatedAt: Timestamp.now(), updatedBy: "rinspector1" } });
    await officer.call("updateScanReport", { scanId: "t2", status: "resolved", note: "Duplicate report" });
    expect(await statusOf("t2")).toBe("resolved");
    expect(await notesOf("t2")).toEqual([expect.objectContaining({ by: "rofficer1", from: "new", to: "resolved", text: "Duplicate report" })]);
  });

  it("rejects resolve without a note, a long note, an unknown status and a same-status call without a note; nothing written", async () => {
    await seedReport("t3", "2026-12-08T09:00:00+08:00", { investigation: { status: "investigating", updatedAt: Timestamp.now(), updatedBy: "rofficer1" } });
    for (const data of [
      { scanId: "t3", status: "resolved" },
      { scanId: "t3", status: "resolved", note: "a".repeat(1001) },
      { scanId: "t3", status: "closed", note: "x" },
      { scanId: "t3", status: "investigating" },
      { scanId: "t3", status: "new", note: "back" },
    ]) {
      expect(await errorCode(officer.call("updateScanReport", data))).toBe("invalid-argument");
    }
    expect(await notesOf("t3")).toEqual([]);
    expect(await statusOf("t3")).toBe("investigating");
  });

  it("a same-status call with a note appends a note-only entry", async () => {
    await seedReport("t4", "2026-12-08T09:00:00+08:00");
    await officer.call("updateScanReport", { scanId: "t4", status: "new", note: "Looked at the photo" });
    expect(await notesOf("t4")).toEqual([expect.objectContaining({ from: null, to: null, text: "Looked at the photo", by: "rofficer1" })]);
    expect(await statusOf("t4")).toBeUndefined();
  });

  it("not-found for missing or unreported scans; non-officers denied", async () => {
    await adminDb().doc("scans/plain2").set({ tokenId: null, status: "tampered", scannedBy: "rinspector1", at: Timestamp.now() });
    expect(await errorCode(officer.call("updateScanReport", { scanId: "missing", note: "x" }))).toBe("not-found");
    expect(await errorCode(officer.call("updateScanReport", { scanId: "plain2", note: "x" }))).toBe("not-found");
    await seedReport("t5", "2026-12-08T09:00:00+08:00");
    expect(await errorCode(inspector.call("updateScanReport", { scanId: "t5", status: "investigating" }))).toBe("permission-denied");
    expect(await notesOf("t5")).toEqual([]);
  });
});

describe("off-site-vending-report: the captured photo is added to a logged off-site report", () => {
  const offSite = { distanceM: 506, limitM: 300, designated: { lat: 10.2934, lng: 123.9012 } };

  it("its scanner adds the photo once; the report's time, status and investigation stay", async () => {
    await seedReport("offsite1", "2026-12-08T09:00:00+08:00", {
      status: "valid",
      method: "qr",
      offSite,
      investigation: { status: "new", updatedAt: Timestamp.now(), updatedBy: "rinspector1" },
    });
    const before = (await adminDb().doc("scans/offsite1").get()).data() as Record<string, Timestamp>;
    const jpeg = await sharp({ create: { width: 400, height: 300, channels: 3, background: { r: 30, g: 90, b: 160 } } }).jpeg().toBuffer();
    const reportPhoto = { contentType: "image/jpeg", data: jpeg.toString("base64") };

    // Without a photo there is nothing to add: already recorded.
    expect(await errorCode(inspector.call("recordScanAction", { scanId: "offsite1", action: "reported" }))).toBe("failed-precondition");
    // Only its scanner.
    expect(await errorCode(officer.call("recordScanAction", { scanId: "offsite1", action: "reported", reportPhoto }))).toBe("permission-denied");

    const result = await inspector.call<Record<string, unknown>>("recordScanAction", { scanId: "offsite1", action: "reported", reportPhoto });
    expect(result).toMatchObject({ scanId: "offsite1", action: "reported", reportPhoto: true, actionAt: before.actionAt.toDate().toISOString() });
    const after = (await adminDb().doc("scans/offsite1").get()).data() as Record<string, unknown>;
    expect(after.reportPhotoPath).toMatch(/^scan-reports\/offsite1\/.+\.jpg$/);
    expect((after.actionAt as Timestamp).isEqual(before.actionAt)).toBe(true);
    expect(after.investigation).toEqual(before.investigation);

    const report = await officer.call<{ hasPhoto: boolean; status: string }>("getScanReport", { scanId: "offsite1" });
    expect(report).toMatchObject({ hasPhoto: true, status: "off-site" });
    // Once only.
    expect(await errorCode(inspector.call("recordScanAction", { scanId: "offsite1", action: "reported", reportPhoto }))).toBe("failed-precondition");
  });
});
