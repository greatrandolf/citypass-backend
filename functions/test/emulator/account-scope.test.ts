/**
 * UA38–UA43 (Amendment A): Super Admin and scoped Admin tiers on the five account callables,
 * against the Auth/Firestore/Functions emulators. Synthetic data only.
 *
 * Fixtures: SA (expanded Super Admin), AV (admin + officer + inspector), AS (admin + streetSweeper),
 * and targets T_insp, T_offInsp, T_sweep, T_ccto, T_mixed, T_admin, T_super (expanded), T_legacy
 * (no roles field). Tests that change a target use their own fresh copy, so the list test sees the
 * fixtures as created.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  adminAuth,
  adminDb,
  ALL_ROLES,
  clearAuth,
  clearFirestore,
  clientFor,
  closeAdmin,
  closeClients,
  createStaff,
  createUser,
  expandedSuperAdmin,
  failure,
  validAfter,
  type Client,
} from "./helpers.js";

type AccountDto = { uid: string; name: string; roles: string[]; active: boolean };
type WithActivation = { account: AccountDto; activation: { token: string; expiresAt: string } };

const OUT_OF_SCOPE = { code: "permission-denied", message: "You can't manage this account.", details: { reason: "out-of-scope" } };

const FIXTURES: Record<string, string[] | null> = {
  sa: ALL_ROLES,
  av: ["officer", "inspector", "admin"],
  as: ["streetSweeper", "admin"],
  "t-insp": ["inspector"],
  "t-offinsp": ["officer", "inspector"],
  "t-sweep": ["streetSweeper"],
  "t-ccto": ["ccto"],
  "t-mixed": ["inspector", "streetSweeper"],
  "t-admin": ["inspector", "admin"],
  "t-super": ALL_ROLES,
  "t-legacy": null,
};

const clients: Client[] = [];
let SA: Client;
let AV: Client;
let AS: Client;
let seq = 0;

/** A fresh, uniquely named copy of a target (for tests that change it). */
async function fresh(prefix: string, roles: string[]): Promise<string> {
  const uid = `${prefix}-${++seq}`;
  await createStaff(uid, roles);
  return uid;
}

async function listed(client: Client): Promise<string[]> {
  const { accounts } = await client.call<{ accounts: AccountDto[] }>("listAccounts");
  return accounts.map((a) => a.uid).sort();
}

async function snapshot(uid: string): Promise<string> {
  const doc = (await adminDb().doc(`officers/${uid}`).get()).data();
  const user = await adminAuth().getUser(uid);
  return JSON.stringify({ doc, claims: user.customClaims ?? {}, disabled: user.disabled });
}

async function count(collection: string): Promise<number> {
  return (await adminDb().collection(collection).get()).size;
}

beforeAll(async () => {
  await clearAuth();
  await clearFirestore();
  for (const [uid, roles] of Object.entries(FIXTURES)) {
    if (roles === null) await createUser(uid, { officer: true }, { active: true });
    else if (roles === ALL_ROLES) await expandedSuperAdmin(uid);
    else await createStaff(uid, roles);
  }
  SA = await clientFor("sa");
  AV = await clientFor("av");
  AS = await clientFor("as");
  clients.push(SA, AV, AS);
});

afterAll(async () => {
  await closeClients(clients);
  await clearFirestore();
  await clearAuth();
  await closeAdmin();
});

describe("UA38 listAccounts scope", () => {
  it("SA sees every fixture; AV only inspector/officer-only targets; AS only sweeper-only targets", async () => {
    expect(await listed(SA)).toEqual(Object.keys(FIXTURES).sort());
    expect(await listed(AV)).toEqual(["t-insp", "t-offinsp"]);
    expect(await listed(AS)).toEqual(["t-sweep"]);
  });
});

describe("UA39 createAccount scope", () => {
  const email = (tag: string) => `qa-scope-${tag}-${++seq}@example.test`;

  it("SA creates module accounts, Admins (audited) and Super Admins (expanded)", async () => {
    expect((await SA.call<WithActivation>("createAccount", { name: "QA Ccto", email: email("c"), roles: ["ccto"] })).account.roles).toEqual([
      "ccto",
    ]);

    const admin = await SA.call<WithActivation>("createAccount", {
      name: "QA Sweeper Admin",
      email: email("a"),
      roles: ["admin", "streetSweeper"],
    });
    expect(admin.account.roles).toEqual(["streetSweeper", "admin"]);
    expect((await adminAuth().getUser(admin.account.uid)).customClaims).toEqual({ streetSweeper: true, admin: true });
    expect((await adminDb().doc(`officers/${admin.account.uid}`).get()).data()?.adminGrantedBy).toBe("sa");

    const sup = await SA.call<WithActivation>("createAccount", { name: "QA Super", email: email("s"), roles: ["superAdmin"] });
    expect(sup.account.roles).toEqual(ALL_ROLES);
    expect((await adminDb().doc(`officers/${sup.account.uid}`).get()).data()?.roles).toEqual(ALL_ROLES);
    const claims = (await adminAuth().getUser(sup.account.uid)).customClaims ?? {};
    for (const role of ALL_ROLES) expect(claims[role]).toBe(true);
  });

  it("SA with [admin] alone is invalid-argument (an Admin needs a module)", async () => {
    const f = await failure(SA.call("createAccount", { name: "QA Empty Admin", email: email("e"), roles: ["admin"] }));
    expect(f.code).toBe("invalid-argument");
    expect(f.details?.fieldErrors).toEqual({ roles: "Select at least one module for this admin" });
  });

  it("AV creates inside its modules; everything else is out-of-scope with no Auth user or doc written", async () => {
    expect((await AV.call<WithActivation>("createAccount", { name: "QA AV Insp", email: email("vi"), roles: ["inspector"] })).account.roles).toEqual([
      "inspector",
    ]);
    expect(
      (await AV.call<WithActivation>("createAccount", { name: "QA AV OI", email: email("vo"), roles: ["officer", "inspector"] })).account
        .roles,
    ).toEqual(["officer", "inspector"]);

    const officers = await count("officers");
    const tokens = await count("activationTokens");
    for (const roles of [["streetSweeper"], ["inspector", "ccto"], ["admin", "inspector"], ["superAdmin"]]) {
      const address = email("deny");
      expect(await failure(AV.call("createAccount", { name: "QA Denied", email: address, roles }))).toEqual(OUT_OF_SCOPE);
      await expect(adminAuth().getUserByEmail(address)).rejects.toMatchObject({ code: "auth/user-not-found" });
    }
    expect(await count("officers")).toBe(officers);
    expect(await count("activationTokens")).toBe(tokens);
  });

  it("AS creates street sweepers only", async () => {
    expect((await AS.call<WithActivation>("createAccount", { name: "QA AS Sweep", email: email("ss"), roles: ["streetSweeper"] })).account.roles).toEqual([
      "streetSweeper",
    ]);
    const address = email("sc");
    expect(await failure(AS.call("createAccount", { name: "QA AS Ccto", email: address, roles: ["ccto"] }))).toEqual(OUT_OF_SCOPE);
    await expect(adminAuth().getUserByEmail(address)).rejects.toMatchObject({ code: "auth/user-not-found" });
  });
});

describe("UA40 updateAccount scope", () => {
  it("AV changes an in-scope target within its modules", async () => {
    const uid = await fresh("u-insp", ["inspector"]);
    expect((await AV.call<AccountDto>("updateAccount", { uid, roles: ["officer"] })).roles).toEqual(["officer"]);
    expect((await adminAuth().getUser(uid)).customClaims).toEqual({ officer: true });
  });

  it("AV cannot move a target out of its modules or grant admin; nothing changes", async () => {
    const uid = await fresh("u-insp", ["inspector"]);
    const before = await snapshot(uid);
    for (const roles of [["streetSweeper"], ["admin", "inspector"]]) {
      expect(await failure(AV.call("updateAccount", { uid, roles }))).toEqual(OUT_OF_SCOPE);
    }
    expect(await snapshot(uid)).toBe(before);
  });

  it("AV cannot touch sweeper, admin or super admin targets, even with a name-only change", async () => {
    for (const uid of ["t-sweep", "t-admin", "t-super", "t-legacy"]) {
      const before = await snapshot(uid);
      expect(await failure(AV.call("updateAccount", { uid, name: "QA Renamed" }))).toEqual(OUT_OF_SCOPE);
      expect(await snapshot(uid)).toBe(before);
    }
  });

  it("AS renames a sweeper; AS cannot touch an inspector", async () => {
    const uid = await fresh("u-sweep", ["streetSweeper"]);
    expect(await AS.call<AccountDto>("updateAccount", { uid, name: "QA Sweeper Renamed", roles: ["streetSweeper"] })).toMatchObject({
      name: "QA Sweeper Renamed",
      roles: ["streetSweeper"],
    });
    expect(await failure(AS.call("updateAccount", { uid: "t-insp", roles: ["inspector"] }))).toEqual(OUT_OF_SCOPE);
  });

  it("SA grants admin, and demotes a Super Admin to exactly officer (tokens revoked)", async () => {
    const insp = await fresh("u-insp", ["inspector"]);
    expect((await SA.call<AccountDto>("updateAccount", { uid: insp, roles: ["admin", "inspector"] })).roles).toEqual([
      "inspector",
      "admin",
    ]);

    const sup = await fresh("u-super", ALL_ROLES);
    const validBefore = validAfter(await adminAuth().getUser(sup));
    await new Promise((r) => setTimeout(r, 1100));
    expect((await SA.call<AccountDto>("updateAccount", { uid: sup, roles: ["officer"] })).roles).toEqual(["officer"]);
    expect((await adminDb().doc(`officers/${sup}`).get()).data()?.roles).toEqual(["officer"]);
    const user = await adminAuth().getUser(sup);
    expect(user.customClaims).toEqual({ officer: true });
    expect(validAfter(user)).toBeGreaterThan(validBefore);
  });
});

describe("UA41 setAccountActive scope", () => {
  it("AV deactivates and reactivates an in-scope target; out-of-scope both ways elsewhere", async () => {
    const uid = await fresh("a-offinsp", ["officer", "inspector"]);
    expect((await AV.call<AccountDto>("setAccountActive", { uid, active: false })).active).toBe(false);
    expect((await AV.call<AccountDto>("setAccountActive", { uid, active: true })).active).toBe(true);
    for (const target of ["t-sweep", "t-admin", "t-super"]) {
      for (const active of [false, true]) {
        const before = await snapshot(target);
        expect(await failure(AV.call("setAccountActive", { uid: target, active }))).toEqual(OUT_OF_SCOPE);
        expect(await snapshot(target)).toBe(before);
      }
    }
  });

  it("AS deactivates a sweeper and cannot touch an inspector", async () => {
    const uid = await fresh("a-sweep", ["streetSweeper"]);
    expect((await AS.call<AccountDto>("setAccountActive", { uid, active: false })).active).toBe(false);
    expect(await failure(AS.call("setAccountActive", { uid: "t-insp", active: false }))).toEqual(OUT_OF_SCOPE);
  });

  it("SA deactivating a Super Admin strips all 6 claims; reactivating restores all 6; SA cannot deactivate itself", async () => {
    const uid = await fresh("a-super", ALL_ROLES);
    await SA.call("setAccountActive", { uid, active: false });
    expect((await adminAuth().getUser(uid)).customClaims ?? {}).toEqual({});
    await SA.call("setAccountActive", { uid, active: true });
    const claims = (await adminAuth().getUser(uid)).customClaims ?? {};
    expect(Object.keys(claims).sort()).toEqual([...ALL_ROLES].sort());
    expect((await failure(SA.call("setAccountActive", { uid: "sa", active: false }))).code).toBe("failed-precondition");
  });
});

describe("UA42 regenerateActivation scope", () => {
  it("AV regenerates in scope; out-of-scope targets keep their live token", async () => {
    expect((await AV.call<WithActivation>("regenerateActivation", { uid: "t-insp" })).activation.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    for (const uid of ["t-sweep", "t-admin", "t-super"]) {
      await SA.call<WithActivation>("regenerateActivation", { uid });
      const live = (await adminDb().doc(`officers/${uid}`).get()).data()?.activation?.tokenHash as string;
      expect(await failure(AV.call("regenerateActivation", { uid }))).toEqual(OUT_OF_SCOPE);
      expect((await adminDb().doc(`activationTokens/${live}`).get()).data()?.revokedAt).toBeNull();
      expect((await adminDb().doc(`officers/${uid}`).get()).data()?.activation?.tokenHash).toBe(live);
    }
  });

  it("AS regenerates a sweeper but not an inspector; SA regenerates every target", async () => {
    expect((await AS.call<WithActivation>("regenerateActivation", { uid: "t-sweep" })).account.uid).toBe("t-sweep");
    expect(await failure(AS.call("regenerateActivation", { uid: "t-insp" }))).toEqual(OUT_OF_SCOPE);
    for (const uid of Object.keys(FIXTURES)) {
      expect((await SA.call<WithActivation>("regenerateActivation", { uid })).account.uid).toBe(uid);
    }
  });
});

describe("UA43 tier lifecycle and stale tokens", () => {
  it("a granted Admin gets the AS scope; removing admin denies its old token at once and revokes it", async () => {
    const uid = await fresh("life-u", ["streetSweeper"]);
    await SA.call("updateAccount", { uid, roles: ["admin", "streetSweeper"] });
    // A new sign-in = a refreshed ID token with the new claims.
    const user = await clientFor(uid);
    clients.push(user);
    const scoped = await listed(user);
    expect(scoped).toContain("t-sweep");
    expect(scoped).not.toContain("t-insp");
    expect(scoped).not.toContain(uid);

    const validBefore = validAfter(await adminAuth().getUser(uid));
    await new Promise((r) => setTimeout(r, 1100));
    await SA.call("updateAccount", { uid, roles: ["streetSweeper"] });
    // Same client, old ID token (still has admin: true).
    expect((await failure(user.call("listAccounts"))).code).toBe("permission-denied");
    expect(validAfter(await adminAuth().getUser(uid))).toBeGreaterThan(validBefore);
  });

  it("an Admin whose doc loses a module loses that scope at once, with its old token", async () => {
    const uid = await fresh("life-av", ["officer", "inspector", "admin"]);
    const av = await clientFor(uid);
    clients.push(av);
    expect(await listed(av)).toContain("t-insp");
    await SA.call("updateAccount", { uid, roles: ["officer", "admin"] });
    expect(await listed(av)).not.toContain("t-insp");
    expect(await failure(av.call("updateAccount", { uid: "t-insp", name: "QA Renamed" }))).toEqual(OUT_OF_SCOPE);
  });

  it("SA cannot remove its own superAdmin or admin; nothing changes", async () => {
    const before = await snapshot("sa");
    for (const roles of [["officer"], ["officer", "inspector", "streetSweeper", "ccto", "admin"]]) {
      const f = await failure(SA.call("updateAccount", { uid: "sa", roles }));
      expect(f).toMatchObject({ code: "failed-precondition", message: "You can't remove your own administration access." });
    }
    expect(await snapshot("sa")).toBe(before);
    // A rename of its own account is fine.
    expect((await SA.call<AccountDto>("updateAccount", { uid: "sa", name: "QA Super Admin" })).roles).toEqual(ALL_ROLES);
  });

  it("an unexpanded { superAdmin } account is not an account manager", async () => {
    await createUser("only-super", { superAdmin: true }, { active: true, roles: ["superAdmin"] });
    const onlySuper = await clientFor("only-super");
    clients.push(onlySuper);
    for (const [name, data] of [
      ["listAccounts", null],
      ["createAccount", { name: "QA Nobody", email: "qa-nobody-super@example.test", roles: ["ccto"] }],
      ["updateAccount", { uid: "t-insp", name: "QA Renamed" }],
      ["setAccountActive", { uid: "t-insp", active: false }],
      ["regenerateActivation", { uid: "t-insp" }],
    ] as const) {
      expect((await failure(onlySuper.call(name, data))).code).toBe("permission-denied");
    }
  });
});

describe("ci-location-role AC5 scoped Admins and ciLocation", () => {
  const email = (tag: string) => `qa-scope-ci-${tag}-${++seq}@example.test`;

  it("an inspector + officer Admin cannot grant ciLocation; with ciLocation added it can", async () => {
    for (const roles of [["ciLocation"], ["inspector", "ciLocation"]]) {
      const address = email("deny");
      expect(await failure(AV.call("createAccount", { name: "QA CI Denied", email: address, roles }))).toEqual(OUT_OF_SCOPE);
      await expect(adminAuth().getUserByEmail(address)).rejects.toMatchObject({ code: "auth/user-not-found" });
    }
    const target = await fresh("u-ci-insp", ["inspector"]);
    expect(await failure(AV.call("updateAccount", { uid: target, roles: ["inspector", "ciLocation"] }))).toEqual(OUT_OF_SCOPE);

    const avciUid = await fresh("avci", ["officer", "inspector", "ciLocation", "admin"]);
    const avci = await clientFor(avciUid);
    clients.push(avci);
    const created = await avci.call<WithActivation>("createAccount", { name: "QA CI Only", email: email("ok"), roles: ["ciLocation"] });
    expect(created.account.roles).toEqual(["ciLocation"]);
    expect((await adminAuth().getUser(created.account.uid)).customClaims).toEqual({ ciLocation: true });
    expect((await avci.call<AccountDto>("updateAccount", { uid: target, roles: ["inspector", "ciLocation"] })).roles).toEqual([
      "inspector",
      "ciLocation",
    ]);
  });
});
