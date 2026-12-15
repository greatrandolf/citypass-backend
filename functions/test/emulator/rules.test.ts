/** AC45 (client reads) + AC48: Firestore and Storage security rules. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import { PROJECT_ID } from "./helpers.js";

const BACKEND = resolve(__dirname, "../../..");
/** Every staff role: what an expanded Super Admin holds (Amendment A). */
const ALL = ["officer", "inspector", "streetSweeper", "ccto", "ciLocation", "admin", "superAdmin"];
const VID = "CEB-VND-2026-0418";

let env: RulesTestEnvironment;

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules: readFileSync(resolve(BACKEND, "firestore.rules"), "utf8") },
    storage: { rules: readFileSync(resolve(BACKEND, "storage.rules"), "utf8") },
  });
});

afterAll(async () => {
  await env.clearFirestore();
  await env.clearStorage();
  await env.cleanup();
});

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await db.doc(`vendors/${VID}`).set({ id: VID, fullName: "Test Vendor" });
    await db.doc("associations/TVA").set({ code: "TVA", name: "TEST VENDORS ASSOCIATION" });
    await db.doc("officers/officer1").set({ name: "O", active: true });
    await db.doc("officers/inactive1").set({ name: "I", active: false });
    await db.doc("counters/vendor-2026").set({ last: 421 });
    await db.doc("scans/s1").set({ status: "valid" });
    await db.doc("officers/sweeper1").set({ name: "S", active: true, roles: ["streetSweeper"] });
    await db.doc("officers/ccto1").set({ name: "C", active: true, roles: ["ccto"] });
    await db.doc("officers/admin1").set({ name: "A", active: true, roles: ["admin"] });
    await db.doc("officers/inspector1").set({ name: "N", active: true, roles: ["inspector"] });
    await db.doc("officers/cionly1").set({ name: "CI", active: true, roles: ["ciLocation"] });
    await db.doc("officers/demoted1").set({ name: "D", active: true, roles: ["streetSweeper"] });
    // Amendment A (UA45).
    await db.doc("officers/super1").set({ name: "SA", active: true, roles: ALL });
    await db.doc("officers/onlysuper1").set({ name: "OS", active: true, roles: ["superAdmin"] });
    await db.doc("officers/adminsweeper1").set({ name: "AS", active: true, roles: ["streetSweeper", "admin"] });
    await db.doc("officers/adminofficer1").set({ name: "AO", active: true, roles: ["officer", "admin"] });
    await db.doc("activationTokens/h1").set({ uid: "sweeper1", usedAt: null, revokedAt: null });
    await db.doc("staffDevices/d1").set({ uid: "sweeper1", status: "active", secretHash: "x", pinHash: "scrypt$x" });
  });
});

const officer = () => env.authenticatedContext("officer1", { officer: true });
const inactive = () => env.authenticatedContext("inactive1", { officer: true });
const claimNoDoc = () => env.authenticatedContext("nodoc1", { officer: true });
const plainUser = () => env.authenticatedContext("user1", {});
const inspector = () => env.authenticatedContext("inspector1", { inspector: true });
const ciOnly = () => env.authenticatedContext("cionly1", { ciLocation: true });
const anon = () => env.unauthenticatedContext();
const sweeper = () => env.authenticatedContext("sweeper1", { streetSweeper: true });
const ccto = () => env.authenticatedContext("ccto1", { ccto: true });
const adminOnly = () => env.authenticatedContext("admin1", { admin: true });
const superAdmin = () => env.authenticatedContext("super1", Object.fromEntries(ALL.map((r) => [r, true])));
const onlySuper = () => env.authenticatedContext("onlysuper1", { superAdmin: true });
const adminSweeper = () => env.authenticatedContext("adminsweeper1", { admin: true, streetSweeper: true });
const adminOfficer = () => env.authenticatedContext("adminofficer1", { admin: true, officer: true });
/** Still holds a stale officer claim, but an admin removed the role from the doc. */
const demoted = () => env.authenticatedContext("demoted1", { officer: true, streetSweeper: true });

describe("Firestore rules", () => {
  it("active officers can read and list vendors", async () => {
    const db = officer().firestore();
    await assertSucceeds(db.doc(`vendors/${VID}`).get());
    await assertSucceeds(db.collection("vendors").orderBy("id").get());
  });

  it("active officers can read and list associations; nobody else can", async () => {
    await assertSucceeds(officer().firestore().doc("associations/TVA").get());
    await assertSucceeds(officer().firestore().collection("associations").get());
    for (const ctx of [plainUser(), anon(), inspector(), claimNoDoc(), inactive()]) {
      await assertFails(ctx.firestore().doc("associations/TVA").get());
      await assertFails(ctx.firestore().collection("associations").get());
    }
  });

  it("non-officers cannot read vendors", async () => {
    for (const ctx of [plainUser(), anon(), inspector(), claimNoDoc(), inactive()]) {
      await assertFails(ctx.firestore().doc(`vendors/${VID}`).get());
      await assertFails(ctx.firestore().collection("vendors").get());
    }
  });

  it("officers read only their own officer doc", async () => {
    await assertSucceeds(officer().firestore().doc("officers/officer1").get());
    await assertFails(officer().firestore().doc("officers/inactive1").get());
    await assertFails(plainUser().firestore().doc("officers/user1").get());
  });

  it("denies every client write to associations, vendors, officers, counters and scans", async () => {
    for (const ctx of [officer(), plainUser(), anon()]) {
      const db = ctx.firestore();
      await assertFails(db.doc("associations/NEW").set({ code: "NEW", name: "X" }));
      await assertFails(db.doc("associations/TVA").update({ name: "Changed" }));
      await assertFails(db.doc("vendors/CEB-VND-2026-0999").set({ id: "x" }));
      await assertFails(db.doc(`vendors/${VID}`).update({ fullName: "Changed" }));
      await assertFails(db.doc(`vendors/${VID}`).delete());
      await assertFails(db.doc("officers/officer1").set({ active: true }));
      await assertFails(db.doc("officers/officer1").update({ desk: "X" }));
      await assertFails(db.doc("counters/vendor-2026").set({ last: 0 }));
      await assertFails(db.doc("scans/s2").set({ status: "valid" }));
    }
  });

  it("denies client reads of counters and scans, and unknown collections", async () => {
    const db = officer().firestore();
    await assertFails(db.doc("counters/vendor-2026").get());
    await assertFails(db.doc("scans/s1").get());
    await assertFails(db.collection("scans").get());
    await assertFails(db.doc("other/x").get());
  });
});

describe("Firestore rules: investigationNotes (inspector-reports-log AC8)", () => {
  beforeEach(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await ctx.firestore().doc("scans/s1/investigationNotes/n1").set({ by: "officer1", text: "x", from: null, to: null });
    });
  });

  it("no client can read, list or write the investigation history, not even an officer or a Super Admin", async () => {
    for (const ctx of [officer(), superAdmin(), adminOfficer(), inspector(), adminOnly(), sweeper(), plainUser(), anon()]) {
      const db = ctx.firestore();
      await assertFails(db.doc("scans/s1/investigationNotes/n1").get());
      await assertFails(db.collection("scans/s1/investigationNotes").get());
      await assertFails(db.collectionGroup("investigationNotes").get());
      await assertFails(db.doc("scans/s1/investigationNotes/n2").set({ by: "officer1", text: "y" }));
      await assertFails(db.doc("scans/s1/investigationNotes/n1").update({ text: "changed" }));
      await assertFails(db.doc("scans/s1/investigationNotes/n1").delete());
    }
  });
});

describe("Firestore rules: user accounts (UA13)", () => {
  it("activationTokens and staffDevices are server-only, even for admins", async () => {
    for (const ctx of [anon(), officer(), adminOnly(), sweeper(), inspector()]) {
      const db = ctx.firestore();
      await assertFails(db.doc("activationTokens/h1").get());
      await assertFails(db.collection("activationTokens").get());
      await assertFails(db.doc("activationTokens/h2").set({ uid: "x" }));
      await assertFails(db.doc("activationTokens/h1").update({ usedAt: null }));
      await assertFails(db.doc("staffDevices/d1").get());
      await assertFails(db.collection("staffDevices").where("uid", "==", "sweeper1").get());
      await assertFails(db.doc("staffDevices/d2").set({ uid: "x" }));
      await assertFails(db.doc("staffDevices/d1").delete());
    }
  });

  it("inspector, streetSweeper, ccto, ciLocation and admin-only tokens cannot read vendors or associations", async () => {
    for (const ctx of [inspector(), sweeper(), ccto(), ciOnly(), adminOnly(), demoted()]) {
      await assertFails(ctx.firestore().doc(`vendors/${VID}`).get());
      await assertFails(ctx.firestore().collection("vendors").get());
      await assertFails(ctx.firestore().doc("associations/TVA").get());
      await assertFails(ctx.firestore().collection("associations").get());
    }
  });

  it("every staff role reads only its own officers doc, never writes it", async () => {
    const own: [ReturnType<typeof officer>, string][] = [
      [sweeper(), "sweeper1"],
      [ccto(), "ccto1"],
      [adminOnly(), "admin1"],
      [inspector(), "inspector1"],
      // ci-location-role AC13.
      [ciOnly(), "cionly1"],
    ];
    for (const [ctx, uid] of own) {
      await assertSucceeds(ctx.firestore().doc(`officers/${uid}`).get());
      await assertFails(ctx.firestore().doc("officers/officer1").get());
      await assertFails(ctx.firestore().doc(`officers/${uid}`).update({ roles: ["admin"] }));
    }
    await assertFails(adminOnly().firestore().collection("officers").get());
  });
});

describe("Rules: Super Admin and Admin tiers (UA45)", () => {
  const png = (bytes: number) => new Uint8Array(bytes);
  const put = (ctx: ReturnType<typeof officer>, path: string) =>
    ctx.storage().ref(path).put(png(1024), { contentType: "image/png" }).then(() => undefined);

  beforeEach(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await ctx.storage().ref(`vendor-photos/${VID}/seed.png`).put(png(16), { contentType: "image/png" });
    });
  });

  it("an expanded Super Admin reads vendors, associations and photos, and uploads a valid photo", async () => {
    const db = superAdmin().firestore();
    await assertSucceeds(db.doc(`vendors/${VID}`).get());
    await assertSucceeds(db.collection("vendors").get());
    await assertSucceeds(db.doc("associations/TVA").get());
    await assertSucceeds(superAdmin().storage().ref(`vendor-photos/${VID}/seed.png`).getMetadata());
    await assertSucceeds(put(superAdmin(), `vendor-photos/${VID}/photo.png`));
  });

  it("a Super Admin is still denied server-only collections and officers writes", async () => {
    const db = superAdmin().firestore();
    await assertFails(db.doc("activationTokens/h1").get());
    await assertFails(db.doc("staffDevices/d1").get());
    await assertFails(db.doc("officers/super1").update({ roles: ["officer"] }));
    await assertFails(db.doc("officers/officer1").set({ active: true }));
    await assertFails(db.collection("officers").get());
  });

  it("{ superAdmin } alone and admin + streetSweeper get no vendor data or photos", async () => {
    for (const ctx of [onlySuper(), adminSweeper()]) {
      await assertFails(ctx.firestore().doc(`vendors/${VID}`).get());
      await assertFails(ctx.firestore().collection("vendors").get());
      await assertFails(ctx.firestore().doc("associations/TVA").get());
      await assertFails(ctx.storage().ref(`vendor-photos/${VID}/seed.png`).getMetadata());
      await assertFails(put(ctx, `vendor-photos/${VID}/photo.png`));
    }
  });

  it("admin + officer with an active doc reads vendors", async () => {
    await assertSucceeds(adminOfficer().firestore().doc(`vendors/${VID}`).get());
  });
});

describe("Storage rules", () => {
  const png = (bytes: number) => new Uint8Array(bytes);
  const put = (ctx: ReturnType<typeof officer>, path: string, size: number, contentType: string) =>
    ctx.storage().ref(path).put(png(size), { contentType }).then(() => undefined);

  it("officers can upload JPEG/PNG up to 2 MB under vendor-photos/{vendorId}/", async () => {
    await assertSucceeds(put(officer(), `vendor-photos/${VID}/photo.png`, 1024, "image/png"));
    await assertSucceeds(put(officer(), `vendor-photos/${VID}/photo.jpg`, 2 * 1024 * 1024, "image/jpeg"));
  });

  it("rejects over 2 MB, other types, bad paths and bad vendor IDs", async () => {
    await assertFails(put(officer(), `vendor-photos/${VID}/big.jpg`, 2 * 1024 * 1024 + 1, "image/jpeg"));
    await assertFails(put(officer(), `vendor-photos/${VID}/a.gif`, 1024, "image/gif"));
    await assertFails(put(officer(), `vendor-photos/${VID}/a.svg`, 1024, "image/svg+xml"));
    await assertFails(put(officer(), `vendor-photos/${VID}/nested/a.png`, 1024, "image/png"));
    await assertFails(put(officer(), "vendor-photos/not-an-id/a.png", 1024, "image/png"));
    await assertFails(put(officer(), "other/a.png", 1024, "image/png"));
  });

  it("rejects uploads from non-officers", async () => {
    await assertFails(put(plainUser(), `vendor-photos/${VID}/photo.png`, 1024, "image/png"));
    await assertFails(put(inspector(), `vendor-photos/${VID}/photo.png`, 1024, "image/png"));
    await assertFails(put(anon(), `vendor-photos/${VID}/photo.png`, 1024, "image/png"));
  });

  it("officers can read photos; others cannot; nobody can delete", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await ctx.storage().ref(`vendor-photos/${VID}/seed.png`).put(png(16), { contentType: "image/png" });
    });
    await assertSucceeds(officer().storage().ref(`vendor-photos/${VID}/seed.png`).getMetadata());
    await assertFails(plainUser().storage().ref(`vendor-photos/${VID}/seed.png`).getMetadata());
    await assertFails(anon().storage().ref(`vendor-photos/${VID}/seed.png`).getMetadata());
    await assertFails(officer().storage().ref(`vendor-photos/${VID}/seed.png`).delete());
  });

  it("streetSweeper, ccto and admin-only tokens cannot read or upload vendor photos (UA13)", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await ctx.storage().ref(`vendor-photos/${VID}/seed.png`).put(png(16), { contentType: "image/png" });
    });
    for (const ctx of [sweeper(), ccto(), adminOnly()]) {
      await assertFails(ctx.storage().ref(`vendor-photos/${VID}/seed.png`).getMetadata());
      await assertFails(put(ctx, `vendor-photos/${VID}/photo.png`, 1024, "image/png"));
    }
  });

  it("inspectors (scanner app) can read photos but not write or delete them", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await ctx.storage().ref(`vendor-photos/${VID}/seed.png`).put(png(16), { contentType: "image/png" });
    });
    await assertSucceeds(inspector().storage().ref(`vendor-photos/${VID}/seed.png`).getMetadata());
    await assertSucceeds(inspector().storage().ref(`vendor-photos/${VID}/seed.png`).getDownloadURL());
    await assertFails(put(inspector(), `vendor-photos/${VID}/seed.png`, 1024, "image/png"));
    await assertFails(inspector().storage().ref(`vendor-photos/${VID}/seed.png`).delete());
  });

  it("ci-location-role AC12: ciLocation tokens can read photos but not write or delete them", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await ctx.storage().ref(`vendor-photos/${VID}/seed.png`).put(png(16), { contentType: "image/png" });
    });
    await assertSucceeds(ciOnly().storage().ref(`vendor-photos/${VID}/seed.png`).getMetadata());
    await assertSucceeds(ciOnly().storage().ref(`vendor-photos/${VID}/seed.png`).getDownloadURL());
    await assertFails(put(ciOnly(), `vendor-photos/${VID}/seed.png`, 1024, "image/png"));
    await assertFails(put(ciOnly(), `vendor-photos/${VID}/new.png`, 1024, "image/png"));
    await assertFails(ciOnly().storage().ref(`vendor-photos/${VID}/seed.png`).delete());
  });
});

/** scan-report-photo Amendment A1: report photos are written only by the callable (Admin SDK). */
describe("Storage rules: scan-reports (scan-report-photo AC12)", () => {
  const PATH = "scan-reports/scanA/0b6f0c1e-7d0a-4a51-9c39-2f5d3c1b9e10.jpg";
  const jpeg = (bytes: number) => {
    const data = new Uint8Array(bytes);
    data.set([0xff, 0xd8, 0xff]);
    return data;
  };
  const put = (ctx: ReturnType<typeof officer>, path: string, size = 1024, contentType = "image/jpeg") =>
    ctx.storage().ref(path).put(jpeg(size), { contentType }).then(() => undefined);

  beforeEach(async () => {
    await env.clearStorage();
    await env.withSecurityRulesDisabled(async (ctx) => {
      await ctx.firestore().doc("scans/scanA").set({ status: "not-registered", scannedBy: "inspector1" });
      await ctx.storage().ref(PATH).put(jpeg(16), { contentType: "image/jpeg" });
    });
  });

  it("no client can create, overwrite or delete a report photo, even the scanner of a reportable scan", async () => {
    for (const ctx of [inspector(), officer(), adminOnly(), superAdmin(), onlySuper(), plainUser(), anon()]) {
      await assertFails(put(ctx, PATH));
      await assertFails(put(ctx, "scan-reports/scanB/0b6f0c1e-7d0a-4a51-9c39-2f5d3c1b9e10.jpg"));
      await assertFails(put(ctx, "scan-reports/scanA/card.jpg"));
      await assertFails(put(ctx, "scan-reports/scanA/other.jpg"));
      await assertFails(ctx.storage().ref(PATH).delete());
    }
  });

  it("admins and expanded Super Admins can read; { superAdmin } alone, scanners and others cannot", async () => {
    await assertSucceeds(adminOnly().storage().ref(PATH).getMetadata());
    await assertSucceeds(adminSweeper().storage().ref(PATH).getMetadata());
    await assertSucceeds(superAdmin().storage().ref(PATH).getMetadata());
    for (const ctx of [onlySuper(), inspector(), officer(), sweeper(), ccto(), plainUser(), anon()]) {
      await assertFails(ctx.storage().ref(PATH).getMetadata());
    }
  });
});

/** ci-location-verification AC33: storefront photos and the pin history are server-only. */
describe("Rules: CI Location (AC33)", () => {
  const PATH = `ci-location-photos/${VID}/0b6f0c1e-7d0a-4a51-9c39-2f5d3c1b9e10.jpg`;
  const jpeg = () => {
    const data = new Uint8Array(1024);
    data.set([0xff, 0xd8, 0xff]);
    return data;
  };

  beforeEach(async () => {
    await env.clearStorage();
    await env.withSecurityRulesDisabled(async (ctx) => {
      await ctx.storage().ref(PATH).put(jpeg(), { contentType: "image/jpeg" });
      await ctx.firestore().doc(`vendors/${VID}/locationHistory/h1`).set({ method: "on-site", previous: null, next: "10.293400,123.901200" });
    });
  });

  it("no client reads, writes or deletes storefront photos, not even an officer, inspector, admin or Super Admin", async () => {
    for (const ctx of [officer(), inspector(), ciOnly(), adminOnly(), adminOfficer(), superAdmin(), onlySuper(), sweeper(), plainUser(), anon()]) {
      const storage = ctx.storage();
      await assertFails(storage.ref(PATH).getMetadata());
      await assertFails(storage.ref(PATH).getDownloadURL());
      await assertFails(storage.ref(PATH).put(jpeg(), { contentType: "image/jpeg" }).then(() => undefined));
      await assertFails(storage.ref(`ci-location-photos/${VID}/mine.jpg`).put(jpeg(), { contentType: "image/jpeg" }).then(() => undefined));
      await assertFails(storage.ref(PATH).delete());
    }
  });

  it("no client reads, lists or writes vendors/{id}/locationHistory", async () => {
    for (const ctx of [officer(), inspector(), adminOnly(), adminOfficer(), superAdmin(), onlySuper(), plainUser(), anon()]) {
      const db = ctx.firestore();
      await assertFails(db.doc(`vendors/${VID}/locationHistory/h1`).get());
      await assertFails(db.collection(`vendors/${VID}/locationHistory`).get());
      await assertFails(db.collectionGroup("locationHistory").get());
      await assertFails(db.doc(`vendors/${VID}/locationHistory/h2`).set({ method: "portal" }));
      await assertFails(db.doc(`vendors/${VID}/locationHistory/h1`).update({ next: null }));
      await assertFails(db.doc(`vendors/${VID}/locationHistory/h1`).delete());
    }
    // The vendor doc itself stays readable for officers, as before.
    await assertSucceeds(officer().firestore().doc(`vendors/${VID}`).get());
  });
});

/** ci-location-live-view AC12: the portal's live dialog listens to vendors/{id} with no rules change. */
describe("Rules: live vendor listen (live-view AC12)", () => {
  type Ctx = ReturnType<typeof officer>;
  /** Resolves with the first snapshot of a single-document listen, rejects on a listen error. */
  const listen = (ctx: Ctx) =>
    new Promise<unknown>((resolveSnap, reject) => {
      const unsubscribe = ctx
        .firestore()
        .doc(`vendors/${VID}`)
        .onSnapshot(
          (snap) => {
            unsubscribe();
            resolveSnap(snap);
          },
          (error) => {
            unsubscribe();
            reject(error);
          },
        );
    });

  it("an active officer can get and listen to vendors/{id}", async () => {
    await assertSucceeds(officer().firestore().doc(`vendors/${VID}`).get());
    await assertSucceeds(listen(officer()));
  });

  it("an inspector-only account, an inactive officer and a signed-out user are denied", async () => {
    for (const ctx of [inspector(), inactive(), anon()]) {
      await assertFails(ctx.firestore().doc(`vendors/${VID}`).get());
      await assertFails(listen(ctx));
    }
  });
});

/** Street Sweepers v2 AC-2 / AC-3: sweeper collections and check-in photos. */
describe("Rules: Street Sweepers v2 (AC-2, AC-3)", () => {
  const READABLE = ["sweeperDistricts", "sweeperRoutes", "sweeperCleaners", "sweeperAssignments"] as const;
  const ALL_SWEEPER = [...READABLE, "sweeperCheckIns"] as const;
  const PHOTO = "sweeper-check-ins/r1/c1.jpg";

  /** A streetSweeper claim whose doc is inactive. */
  const inactiveSweeper = () => env.authenticatedContext("inactivesweeper1", { streetSweeper: true });
  /** A stale streetSweeper claim; an admin removed the role from the doc. */
  const sweeperDemoted = () => env.authenticatedContext("sweeperdemoted1", { streetSweeper: true, officer: true });

  beforeEach(async () => {
    await env.clearStorage();
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await db.doc("officers/inactivesweeper1").set({ name: "IS", active: false, roles: ["streetSweeper"] });
      await db.doc("officers/sweeperdemoted1").set({ name: "SD", active: true, roles: ["officer"] });
      for (const c of ALL_SWEEPER) await db.doc(`${c}/x1`).set({ id: "x1" });
      const jpeg = new Uint8Array(16);
      jpeg.set([0xff, 0xd8, 0xff]);
      await ctx.storage().ref(PHOTO).put(jpeg, { contentType: "image/jpeg" });
    });
  });

  it("active streetSweeper, admin + streetSweeper and expanded Super Admin can get and list the four readable collections", async () => {
    for (const ctx of [sweeper(), adminSweeper(), superAdmin()]) {
      for (const c of READABLE) {
        await assertSucceeds(ctx.firestore().doc(`${c}/x1`).get());
        await assertSucceeds(ctx.firestore().collection(c).get());
      }
    }
  });

  it("everyone else is denied reads", async () => {
    for (const ctx of [anon(), officer(), inspector(), ccto(), adminOnly(), adminOfficer(), onlySuper(), inactiveSweeper(), sweeperDemoted(), plainUser()]) {
      for (const c of READABLE) {
        await assertFails(ctx.firestore().doc(`${c}/x1`).get());
        await assertFails(ctx.firestore().collection(c).get());
      }
    }
  });

  it("every context, Super Admin included, is denied writes on all five collections and reads of sweeperCheckIns", async () => {
    for (const ctx of [sweeper(), adminSweeper(), superAdmin(), officer(), anon()]) {
      const db = ctx.firestore();
      for (const c of ALL_SWEEPER) {
        await assertFails(db.doc(`${c}/new1`).set({ id: "new1" }));
        await assertFails(db.doc(`${c}/x1`).update({ id: "changed" }));
        await assertFails(db.doc(`${c}/x1`).delete());
      }
      await assertFails(db.doc("sweeperCheckIns/x1").get());
      await assertFails(db.collection("sweeperCheckIns").get());
    }
  });

  it("check-in photos: readable with the streetSweeper claim only; nobody writes or deletes", async () => {
    await assertSucceeds(sweeper().storage().ref(PHOTO).getMetadata());
    await assertSucceeds(adminSweeper().storage().ref(PHOTO).getMetadata());
    await assertSucceeds(superAdmin().storage().ref(PHOTO).getMetadata());
    for (const ctx of [anon(), officer(), inspector(), adminOnly(), onlySuper(), ccto()]) {
      await assertFails(ctx.storage().ref(PHOTO).getMetadata());
    }
    const jpeg = new Uint8Array(16);
    jpeg.set([0xff, 0xd8, 0xff]);
    for (const ctx of [sweeper(), adminSweeper(), superAdmin(), officer(), anon()]) {
      await assertFails(ctx.storage().ref(PHOTO).put(jpeg, { contentType: "image/jpeg" }).then(() => undefined));
      await assertFails(ctx.storage().ref("sweeper-check-ins/r1/new.jpg").put(jpeg, { contentType: "image/jpeg" }).then(() => undefined));
      await assertFails(ctx.storage().ref(PHOTO).delete());
    }
  });
});
