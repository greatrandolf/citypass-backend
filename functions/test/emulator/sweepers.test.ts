/**
 * Street Sweepers v2 callables against the Auth/Firestore/Storage/Functions emulators: AC-1, AC-6
 * to AC-8, AC-10, AC-13, AC-19, AC-21, AC-26 to AC-28. Synthetic data only (fictional names, test
 * squares in Cebu City). The functions use the real clock, so schedules are built relative to now.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import { addDays, manilaToday, weekdayOf } from "../../src/sweepers/schedule.js";
import {
  adminBucket,
  adminDb,
  clearAuth,
  clearFirestore,
  clientFor,
  closeAdmin,
  closeClients,
  createStaff,
  createUser,
  expandedSuperAdmin,
  failure,
  type Client,
} from "./helpers.js";

type Pt = { lat: number; lng: number };
type CleanerDto = { id: string; fullName: string; status: string; deactivatedAt: string | null };
type AssignmentDto = { id: string; cleanerId: string; routeId: string; districtId: string; status: string; endedReason: string | null; endedAt: string | null; daysOfWeek: number[] };
type RouteDto = { id: string; districtId: string; number: number; polygon: Pt[]; lastCheckIn: Record<string, string> | null };
type DistrictDto = { id: string; name: string; outline: Pt[] };
type CheckInDto = {
  checkInId: string;
  routeId: string;
  assignmentId: string;
  cleanerId: string;
  occurrence: { date: string; start: string; end: string };
  receivedAt: string;
  duplicate: boolean;
};

/** A ~110 m square near downtown Cebu, offset by `k` steps so shapes never overlap. */
const square = (k = 0): Pt[] => {
  const lat = 10.3 + k * 0.002;
  return [
    { lat, lng: 123.89 },
    { lat, lng: 123.891 },
    { lat: lat + 0.001, lng: 123.891 },
    { lat: lat + 0.001, lng: 123.89 },
  ];
};
const center = (k = 0): Pt => ({ lat: 10.3 + k * 0.002 + 0.0005, lng: 123.8905 });
const bigSquare = (k = 0): Pt[] => square(k).map((p) => ({ lat: 10.3 + (p.lat - 10.3) * 5, lng: 123.89 + (p.lng - 123.89) * 5 }));

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]).toString("base64");
const TODAY = () => manilaToday(new Date());
const YEAR = () => Number(TODAY().slice(0, 4));
const cid = (n: number) => `CEB-SWP-${YEAR()}-${String(n).padStart(4, "0")}`;
const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];

const clients: Client[] = [];
let sweeper: Client;
let adminSweeper: Client;
let superAdmin: Client;
let otherSweeper: Client;
const denied: [string, Client][] = [];
let anon: Client;

beforeAll(async () => {
  await clearAuth();
  await clearFirestore();
  await createStaff("sw1", ["streetSweeper"]);
  await createStaff("sw2", ["streetSweeper"]);
  await createStaff("asw1", ["streetSweeper", "admin"]);
  await expandedSuperAdmin("sa1");
  await createStaff("off1", ["officer"]);
  await createStaff("insp1", ["inspector"]);
  await createStaff("ccto1", ["ccto"]);
  await createStaff("av1", ["admin", "officer", "inspector"]);
  await createUser("isw1", { streetSweeper: true }, { active: false, roles: ["streetSweeper"] });
  await createUser("dsw1", { streetSweeper: true }, { active: true, roles: ["officer"] });
  sweeper = await clientFor("sw1");
  otherSweeper = await clientFor("sw2");
  adminSweeper = await clientFor("asw1");
  superAdmin = await clientFor("sa1");
  anon = await clientFor(null);
  for (const uid of ["off1", "insp1", "ccto1", "av1", "isw1", "dsw1"]) denied.push([uid, await clientFor(uid)]);
  clients.push(sweeper, otherSweeper, adminSweeper, superAdmin, anon, ...denied.map(([, c]) => c));
});

afterAll(async () => {
  await closeClients(clients);
  await clearFirestore();
  await clearAuth();
  await closeAdmin();
});

const SWEEPER_COLLECTIONS = ["sweeperCleaners", "sweeperDistricts", "sweeperRoutes", "sweeperAssignments", "sweeperCheckIns", "counters"];

async function resetData(): Promise<void> {
  const db = adminDb();
  for (const name of SWEEPER_COLLECTIONS) {
    const snap = await db.collection(name).get();
    await Promise.all(snap.docs.map((d) => d.ref.delete()));
  }
  const [files] = await adminBucket().getFiles({ prefix: "sweeper-check-ins/" });
  await Promise.all(files.map((f) => f.delete({ ignoreNotFound: true })));
}

/** A district `td` with routes `r0`, `r1`, … written directly (what saveSweeper* would store). */
async function seedArea(routes = 2): Promise<void> {
  const db = adminDb();
  const now = Timestamp.now();
  const audit = { createdAt: now, createdBy: "test", updatedAt: now, updatedBy: "test" };
  await db.doc("sweeperDistricts/td").set({ id: "td", name: "Test District", nameKey: "test district", outline: bigSquare(), landmarks: [], ...audit });
  for (let k = 0; k < routes; k++) {
    await db.doc(`sweeperRoutes/r${k}`).set({ id: `r${k}`, districtId: "td", number: k + 1, label: `Test Route ${k + 1}`, street: "", polygon: square(k), lastCheckIn: null, ...audit });
  }
}

const createCleaner = (name: string, c: Client = sweeper) => c.call<CleanerDto>("createCleaner", { fullName: name });
const assignment = (patch: Record<string, unknown> = {}) => ({
  cleanerId: cid(1),
  routeId: "r0",
  daysOfWeek: [1, 2, 3, 4, 5],
  startMinute: 240,
  endMinute: 480,
  startDate: TODAY(),
  endDate: null,
  ...patch,
});
const assign = (patch: Record<string, unknown> = {}, c: Client = sweeper) => c.call<AssignmentDto>("createSweeperAssignment", assignment(patch));
const checkIn = (patch: Record<string, unknown> = {}, c: Client = sweeper) =>
  c.call<CheckInDto>("submitRouteCheckIn", {
    clientRequestId: randomUUID(),
    routeId: "r0",
    location: { ...center(0), accuracyM: 10 },
    photo: { contentType: "image/jpeg", data: JPEG },
    ...patch,
  });

describe("AC-1 auth matrix", () => {
  beforeEach(async () => {
    await resetData();
    await seedArea();
  });

  const CALLS: [string, unknown][] = [
    ["createCleaner", { fullName: "SAMPLE, ALPHA" }],
    ["updateCleaner", { cleanerId: "CEB-SWP-2026-0001", fullName: "SAMPLE, ALPHA" }],
    ["setCleanerActive", { cleanerId: "CEB-SWP-2026-0001", active: false }],
    ["saveSweeperDistrict", { name: "Other District", outline: bigSquare(3) }],
    ["saveSweeperRoute", { districtId: "td", number: 9, label: "Test Route", street: "", polygon: square(5) }],
    ["createSweeperAssignment", assignment()],
    ["endSweeperAssignment", { assignmentId: "a1" }],
    ["submitRouteCheckIn", { clientRequestId: randomUUID(), routeId: "r0", location: { ...center(0), accuracyM: 10 }, photo: { contentType: "image/jpeg", data: JPEG } }],
  ];

  it.each(CALLS)("%s: anonymous is unauthenticated, vendor/ccto/admin-only/inactive/demoted are permission-denied", async (name, data) => {
    expect((await failure(anon.call(name, data))).code).toBe("unauthenticated");
    for (const [uid, c] of denied) {
      expect([uid, (await failure(c.call(name, data))).code]).toEqual([uid, "permission-denied"]);
    }
    expect(await adminDb().collection("sweeperCleaners").count().get().then((s) => s.data().count)).toBe(0);
  });

  it("streetSweeper, admin + streetSweeper and an expanded Super Admin create cleaners", async () => {
    expect((await createCleaner("SAMPLE, ALPHA", sweeper)).id).toBe(cid(1));
    expect((await createCleaner("SAMPLE, BRAVO", adminSweeper)).id).toBe(cid(2));
    expect((await createCleaner("SAMPLE, CHARLIE", superAdmin)).id).toBe(cid(3));
  });
});

describe("cleaners (AC-6, AC-7, AC-8, AC-10)", () => {
  beforeEach(async () => {
    await resetData();
    await seedArea(3);
  });

  it("AC-6 creates sequential IDs and rejects an active duplicate name (any case/spacing)", async () => {
    const a = await createCleaner("SAMPLE, ALPHA");
    expect(a).toMatchObject({ id: cid(1), fullName: "SAMPLE, ALPHA", status: "active", deactivatedAt: null });
    expect((await createCleaner("SAMPLE, BRAVO")).id).toBe(cid(2));
    const dup = await failure(createCleaner("  sample,   alpha "));
    expect(dup.code).toBe("already-exists");
    expect(dup.details?.fieldErrors).toEqual({ fullName: "An active cleaner with this name already exists" });
    const bad = await failure(createCleaner("SAMPLE 7"));
    expect(bad.code).toBe("invalid-argument");
    expect(bad.details?.fieldErrors).toEqual({ fullName: "Use letters, spaces, and . , ' - only" });
    expect((await adminDb().doc(`counters/sweeper-${YEAR()}`).get()).data()).toEqual({ last: 2 });
  });

  it("AC-7 renames without touching id or status; unknown ID is not-found", async () => {
    await createCleaner("SAMPLE, ALPHA");
    await createCleaner("SAMPLE, BRAVO");
    const before = (await adminDb().doc(`sweeperCleaners/${cid(1)}`).get()).data()!;
    const updated = await sweeper.call<CleanerDto>("updateCleaner", { cleanerId: cid(1), fullName: "SAMPLE, ALPHA ONE" });
    expect(updated).toMatchObject({ id: cid(1), fullName: "SAMPLE, ALPHA ONE", status: "active" });
    const after = (await adminDb().doc(`sweeperCleaners/${cid(1)}`).get()).data()!;
    expect(after.fullNameKey).toBe("sample, alpha one");
    expect(after.id).toBe(cid(1));
    expect(after.updatedAt.toMillis()).toBeGreaterThanOrEqual(before.updatedAt.toMillis());
    expect((await failure(sweeper.call("updateCleaner", { cleanerId: cid(2), fullName: "sample, alpha one" }))).code).toBe("already-exists");
    expect((await failure(sweeper.call("updateCleaner", { cleanerId: cid(9), fullName: "SAMPLE, ZULU" }))).code).toBe("not-found");
  });

  it("AC-8 deactivation ends exactly the active assignments, atomically and idempotently; reactivation restores nothing", async () => {
    await createCleaner("SAMPLE, ALPHA");
    const a1 = await assign({ routeId: "r0" });
    const a2 = await assign({ routeId: "r1", startMinute: 600, endMinute: 720 });
    const a3 = await assign({ routeId: "r2", daysOfWeek: [6] });
    await sweeper.call("endSweeperAssignment", { assignmentId: a3.id });

    const result = await sweeper.call<{ cleaner: CleanerDto; endedAssignmentIds: string[] }>("setCleanerActive", { cleanerId: cid(1), active: false });
    expect([...result.endedAssignmentIds].sort()).toEqual([a1.id, a2.id].sort());
    expect(result.cleaner.status).toBe("inactive");
    for (const id of [a1.id, a2.id]) {
      const doc = (await adminDb().doc(`sweeperAssignments/${id}`).get()).data()!;
      expect(doc).toMatchObject({ status: "ended", endedReason: "cleaner-deactivated", endedBy: "sw1" });
      expect(doc.endedAt).toBeTruthy();
    }
    expect((await adminDb().doc(`sweeperAssignments/${a3.id}`).get()).data()?.endedReason).toBe("ended-by-staff");
    const cleaner = (await adminDb().doc(`sweeperCleaners/${cid(1)}`).get()).data()!;
    expect(cleaner.status).toBe("inactive");
    expect(cleaner.deactivatedAt).toBeTruthy();
    expect(cleaner.deactivatedBy).toBe("sw1");

    const again = await sweeper.call<{ endedAssignmentIds: string[] }>("setCleanerActive", { cleanerId: cid(1), active: false });
    expect(again.endedAssignmentIds).toEqual([]);

    // AC-10: an inactive cleaner cannot be assigned.
    const inactive = await failure(assign({ routeId: "r2" }));
    expect(inactive).toMatchObject({ code: "failed-precondition", details: { reason: "cleaner-inactive" } });

    const back = await sweeper.call<{ cleaner: CleanerDto; endedAssignmentIds: string[] }>("setCleanerActive", { cleanerId: cid(1), active: true });
    expect(back.cleaner).toMatchObject({ status: "active", deactivatedAt: null });
    expect((await adminDb().doc(`sweeperAssignments/${a1.id}`).get()).data()?.status).toBe("ended");
    expect((await failure(sweeper.call("setCleanerActive", { cleanerId: cid(7), active: false }))).code).toBe("not-found");
  });
});

describe("districts and routes (AC-13)", () => {
  beforeEach(async () => {
    await resetData();
    await seedArea(1);
  });

  it("creates a district with an auto ID, updates it, and rejects a duplicate name", async () => {
    const d = await sweeper.call<DistrictDto>("saveSweeperDistrict", { name: "North District", outline: bigSquare(4) });
    expect(d.id).toMatch(/^[A-Za-z0-9]{20}$/);
    const updated = await sweeper.call<DistrictDto>("saveSweeperDistrict", { districtId: d.id, name: "North District 2", outline: bigSquare(5) });
    expect(updated).toMatchObject({ id: d.id, name: "North District 2", outline: bigSquare(5) });
    const dup = await failure(sweeper.call("saveSweeperDistrict", { name: "test DISTRICT", outline: bigSquare(6) }));
    expect(dup.code).toBe("already-exists");
    expect(dup.details?.fieldErrors).toEqual({ name: "A district with this name already exists" });
    expect((await failure(sweeper.call("saveSweeperDistrict", { districtId: "nope", name: "X District", outline: bigSquare(6) }))).code).toBe("not-found");
  });

  it("stores polygons as {lat,lng} maps, enforces unique numbers per district, keeps the district and lastCheckIn", async () => {
    const r = await sweeper.call<RouteDto>("saveSweeperRoute", { districtId: "td", number: 17, label: "Test Route", street: "Test St.", polygon: square(3) });
    const stored = (await adminDb().doc(`sweeperRoutes/${r.id}`).get()).data()!;
    expect(stored.polygon).toEqual(square(3));
    expect(stored.lastCheckIn).toBeNull();
    expect(r).toMatchObject({ districtId: "td", number: 17, polygon: square(3), lastCheckIn: null });

    const dup = await failure(sweeper.call("saveSweeperRoute", { districtId: "td", number: 1, label: "Dup Route", street: "", polygon: square(4) }));
    expect(dup.code).toBe("already-exists");
    expect(dup.details?.fieldErrors).toEqual({ number: "This route number is already used in this district" });

    const other = await sweeper.call<DistrictDto>("saveSweeperDistrict", { name: "Other District", outline: bigSquare(8) });
    expect((await sweeper.call<RouteDto>("saveSweeperRoute", { districtId: other.id, number: 1, label: "Other Route", street: "", polygon: square(9) })).number).toBe(1);

    const move = await failure(sweeper.call("saveSweeperRoute", { routeId: "r0", districtId: other.id, number: 5, label: "Moved", street: "", polygon: square(0) }));
    expect(move.code).toBe("invalid-argument");

    const last = { checkInId: "c1", assignmentId: "a1", cleanerId: cid(1), occurrenceDate: TODAY(), occurrenceStart: Timestamp.now(), occurrenceEnd: Timestamp.now(), at: Timestamp.now() };
    await adminDb().doc("sweeperRoutes/r0").update({ lastCheckIn: last });
    const edited = await sweeper.call<RouteDto>("saveSweeperRoute", { routeId: "r0", districtId: "td", number: 1, label: "Renamed Route", street: "", polygon: square(10) });
    expect(edited.lastCheckIn?.checkInId).toBe("c1");
    expect((await adminDb().doc("sweeperRoutes/r0").get()).data()?.lastCheckIn.checkInId).toBe("c1");

    const bow = await failure(sweeper.call("saveSweeperRoute", { districtId: "td", number: 30, label: "Bow Tie", street: "", polygon: [square(0)[0], square(0)[2], square(0)[1], square(0)[3]] }));
    expect(bow.details?.fieldErrors).toEqual({ polygon: "The shape must not cross itself." });
    expect((await failure(sweeper.call("saveSweeperRoute", { districtId: "nope", number: 31, label: "No District", street: "", polygon: square(11) }))).code).toBe("not-found");
  });
});

describe("assignments (AC-19, AC-21)", () => {
  beforeEach(async () => {
    await resetData();
    await seedArea(2);
    await createCleaner("SAMPLE, ALPHA");
    await createCleaner("SAMPLE, BRAVO");
  });

  it("rejects route and cleaner conflicts with their reason and conflictId", async () => {
    const first = await assign();
    expect(first).toMatchObject({ routeId: "r0", districtId: "td", status: "active", daysOfWeek: [1, 2, 3, 4, 5] });
    const route = await failure(assign({ cleanerId: cid(2), daysOfWeek: [3], startMinute: 420, endMinute: 540 }));
    expect(route).toMatchObject({ code: "failed-precondition", details: { reason: "route-conflict", conflictId: first.id } });
    const cleaner = await failure(assign({ routeId: "r1", startMinute: 300, endMinute: 360 }));
    expect(cleaner).toMatchObject({ code: "failed-precondition", details: { reason: "cleaner-conflict", conflictId: first.id } });
    // Not conflicting: another weekday, or touching times.
    await assign({ cleanerId: cid(2), daysOfWeek: [6] });
    await assign({ startMinute: 480, endMinute: 720 });
    expect((await failure(assign({ cleanerId: cid(9) }))).code).toBe("not-found");
    expect((await failure(assign({ routeId: "nope" }))).code).toBe("not-found");
    const past = await failure(assign({ startDate: addDays(TODAY(), -1) }));
    expect(past.details?.fieldErrors).toEqual({ startDate: "Start date cannot be before today" });
  });

  it("two parallel mutually conflicting calls: exactly one succeeds", async () => {
    const results = await Promise.all([
      failure(assign({ cleanerId: cid(1) }, sweeper)),
      failure(assign({ cleanerId: cid(2) }, otherSweeper)),
    ]);
    expect(results.filter((r) => r.code === "ok")).toHaveLength(1);
    expect(results.filter((r) => r.code === "failed-precondition" && r.details?.reason === "route-conflict")).toHaveLength(1);
    const active = await adminDb().collection("sweeperAssignments").where("status", "==", "active").get();
    expect(active.size).toBe(1);
  });

  it("AC-21 ends an assignment once; unknown ID is not-found", async () => {
    const a = await assign();
    const ended = await sweeper.call<AssignmentDto>("endSweeperAssignment", { assignmentId: a.id });
    expect(ended).toMatchObject({ status: "ended", endedReason: "ended-by-staff" });
    expect(ended.endedAt).toBeTruthy();
    const doc = (await adminDb().doc(`sweeperAssignments/${a.id}`).get()).data()!;
    expect(doc).toMatchObject({ status: "ended", endedReason: "ended-by-staff", endedBy: "sw1" });
    expect(await failure(sweeper.call("endSweeperAssignment", { assignmentId: a.id }))).toMatchObject({
      code: "failed-precondition",
      details: { reason: "already-ended" },
    });
    expect((await failure(sweeper.call("endSweeperAssignment", { assignmentId: "missing" }))).code).toBe("not-found");
  });
});

describe("check-ins (AC-26, AC-27, AC-28)", () => {
  beforeEach(async () => {
    await resetData();
    await seedArea(3);
    await createCleaner("SAMPLE, ALPHA");
  });

  const checkInDocs = async () => (await adminDb().collection("sweeperCheckIns").get()).size;
  const photoFiles = async () => (await adminBucket().getFiles({ prefix: "sweeper-check-ins/" }))[0];

  it("AC-26 accepts an in-polygon check-in during an all-day occurrence", async () => {
    const a = await assign({ daysOfWeek: ALL_DAYS, startMinute: 0, endMinute: 1440 });
    const id = randomUUID();
    const before = Date.now();
    const res = await checkIn({ clientRequestId: id });
    expect(res).toMatchObject({ checkInId: id, routeId: "r0", assignmentId: a.id, cleanerId: cid(1), duplicate: false });
    expect(res.occurrence.date).toBe(manilaToday(new Date(Date.parse(res.receivedAt))));
    expect(Math.abs(Date.parse(res.receivedAt) - before)).toBeLessThan(10_000);

    const doc = (await adminDb().doc(`sweeperCheckIns/${id}`).get()).data()!;
    expect(doc.location).toEqual({ ...center(0), accuracyM: 10 });
    expect(doc.photoPath).toBe(`sweeper-check-ins/r0/${id}.jpg`);
    expect(doc.submittedBy).toBe("sw1");
    const [meta] = await adminBucket().file(doc.photoPath).getMetadata();
    expect(meta.contentType).toBe("image/jpeg");

    const route = (await adminDb().doc("sweeperRoutes/r0").get()).data()!;
    expect(route.lastCheckIn).toMatchObject({ checkInId: id, assignmentId: a.id, cleanerId: cid(1), occurrenceDate: res.occurrence.date });
    expect(route.lastCheckIn.at.toDate().toISOString()).toBe(res.receivedAt);
  });

  it("AC-27 rejections leave no check-in doc and no photo object", async () => {
    await assign({ daysOfWeek: ALL_DAYS, startMinute: 0, endMinute: 1440 });
    const tomorrow = weekdayOf(addDays(TODAY(), 1));
    await createCleaner("SAMPLE, BRAVO");
    await assign({ cleanerId: cid(2), routeId: "r1", daysOfWeek: [tomorrow] });
    const reason = async (patch: Record<string, unknown>) => {
      const f = await failure(checkIn(patch));
      return `${f.code} ${String(f.details?.reason)}`;
    };
    const outside = { lat: center(0).lat + 0.0045, lng: center(0).lng };
    expect(await reason({ location: { ...outside, accuracyM: 10 } })).toBe("failed-precondition outside-route");
    expect(await reason({ location: { ...center(0), accuracyM: 51 } })).toBe("failed-precondition low-accuracy");
    expect(await reason({ routeId: "r1", location: { ...center(1), accuracyM: 10 } })).toBe("failed-precondition no-active-shift");
    expect(await reason({ routeId: "r2", location: { ...center(2), accuracyM: 10 } })).toBe("failed-precondition no-active-shift");
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
    expect(await reason({ photo: { contentType: "image/jpeg", data: png } })).toBe("failed-precondition photo-invalid");
    expect(await reason({ photo: { contentType: "image/jpeg", data: "@@not-base64@@" } })).toBe("failed-precondition photo-invalid");
    const big = Buffer.alloc(2 * 1024 * 1024 + 3);
    big.set([0xff, 0xd8, 0xff]);
    expect(await reason({ photo: { contentType: "image/jpeg", data: big.toString("base64") } })).toBe("failed-precondition photo-invalid");
    expect(await reason({ routeId: "unknown-route" })).toBe("not-found route-not-found");
    expect(await checkInDocs()).toBe(0);
    expect(await photoFiles()).toHaveLength(0);
  });

  it("AC-28 is idempotent per clientRequestId; another user gets not-owner", async () => {
    await assign({ daysOfWeek: ALL_DAYS, startMinute: 0, endMinute: 1440 });
    const id = randomUUID();
    const first = await checkIn({ clientRequestId: id });
    const second = await checkIn({ clientRequestId: id });
    expect(second).toEqual({ ...first, duplicate: true });
    expect(await checkInDocs()).toBe(1);
    expect(await photoFiles()).toHaveLength(1);
    const other = await failure(checkIn({ clientRequestId: id }, otherSweeper));
    expect(other).toMatchObject({ code: "permission-denied", details: { reason: "not-owner" } });
    expect(await checkInDocs()).toBe(1);
  });
});

describe("rating (sweeper-mobile-check-in)", () => {
  type RatedCheckInDto = CheckInDto & { rating: number | null };
  const rated = (patch: Record<string, unknown> = {}) => checkIn(patch) as Promise<RatedCheckInDto>;
  const checkInDocs = async () => (await adminDb().collection("sweeperCheckIns").get()).size;
  const photoFiles = async () => (await adminBucket().getFiles({ prefix: "sweeper-check-ins/" }))[0];
  const lastCheckIn = async () => (await adminDb().doc("sweeperRoutes/r0").get()).data()!.lastCheckIn;

  beforeEach(async () => {
    await resetData();
    await seedArea(3);
    await createCleaner("SAMPLE, ALPHA");
  });

  it("AC-2 stores rating 4 on the check-in and on lastCheckIn", async () => {
    await assign({ daysOfWeek: ALL_DAYS, startMinute: 0, endMinute: 1440 });
    const id = randomUUID();
    const res = await rated({ clientRequestId: id, rating: 4 });
    expect(res).toMatchObject({ checkInId: id, rating: 4, duplicate: false });
    expect((await adminDb().doc(`sweeperCheckIns/${id}`).get()).data()!.rating).toBe(4);
    expect((await lastCheckIn()).rating).toBe(4);
  });

  it("AC-3 a check-in without rating is accepted with rating null everywhere", async () => {
    await assign({ daysOfWeek: ALL_DAYS, startMinute: 0, endMinute: 1440 });
    const id = randomUUID();
    const res = await rated({ clientRequestId: id });
    expect(res).toMatchObject({ checkInId: id, rating: null, duplicate: false });
    expect((await adminDb().doc(`sweeperCheckIns/${id}`).get()).data()!.rating).toBeNull();
    expect((await lastCheckIn()).rating).toBeNull();
  });

  it("AC-4 a duplicate keeps the stored rating", async () => {
    await assign({ daysOfWeek: ALL_DAYS, startMinute: 0, endMinute: 1440 });
    const id = randomUUID();
    const first = await rated({ clientRequestId: id, rating: 4 });
    const second = await rated({ clientRequestId: id, rating: 2 });
    expect(second).toEqual({ ...first, duplicate: true, rating: 4 });
    expect((await adminDb().doc(`sweeperCheckIns/${id}`).get()).data()!.rating).toBe(4);
    expect((await lastCheckIn()).rating).toBe(4);
    expect(await checkInDocs()).toBe(1);
    expect(await photoFiles()).toHaveLength(1);
  });

  it("AC-5 rejections with a rating are unchanged, and a bad rating leaves nothing", async () => {
    await assign({ daysOfWeek: ALL_DAYS, startMinute: 0, endMinute: 1440 });
    const tomorrow = weekdayOf(addDays(TODAY(), 1));
    await createCleaner("SAMPLE, BRAVO");
    await assign({ cleanerId: cid(2), routeId: "r1", daysOfWeek: [tomorrow] });
    const reason = async (patch: Record<string, unknown>) => {
      const f = await failure(checkIn({ rating: 3, ...patch }));
      return `${f.code} ${String(f.details?.reason)}`;
    };
    const outside = { lat: center(0).lat + 0.0045, lng: center(0).lng };
    expect(await reason({ location: { ...outside, accuracyM: 10 } })).toBe("failed-precondition outside-route");
    expect(await reason({ location: { ...center(0), accuracyM: 51 } })).toBe("failed-precondition low-accuracy");
    expect(await reason({ routeId: "r1", location: { ...center(1), accuracyM: 10 } })).toBe("failed-precondition no-active-shift");
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
    expect(await reason({ photo: { contentType: "image/jpeg", data: png } })).toBe("failed-precondition photo-invalid");
    const bad = await failure(checkIn({ rating: 9 }));
    expect(bad.code).toBe("invalid-argument");
    expect(await checkInDocs()).toBe(0);
    expect(await photoFiles()).toHaveLength(0);
    expect(await lastCheckIn()).toBeNull();
  });
});
