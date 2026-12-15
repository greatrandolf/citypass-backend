/**
 * UA1, UA3–UA12 (user-accounts-role-access): the account, activation and PIN callables against the
 * Auth/Firestore/Functions emulators. Synthetic data only; passwords and PINs are generated here.
 */
import { createHash, randomBytes } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  adminAuth,
  adminDb,
  clearAuth,
  clearFirestore,
  clientFor,
  clientWith,
  closeAdmin,
  closeClients,
  createAssociation,
  createUser,
  errorCode,
  expandedSuperAdmin,
  failure,
  TEST_ASSOCIATION,
  vendorInput,
  validAfter,
  type Client,
} from "./helpers.js";

type AccountDto = {
  uid: string;
  name: string;
  email: string;
  roles: string[];
  status: string;
  active: boolean;
  activationExpiresAt: string | null;
  enrolledDevice: { label: string; status: string } | null;
  createdVia: string;
};
type WithActivation = { account: AccountDto; activation: { token: string; expiresAt: string } };
type MobileResult = {
  uid: string;
  deviceId: string;
  deviceSecret: string;
  customToken: string;
  name: string;
  email: string;
  roles: string[];
};

const INVALID = "This activation link has expired or was already used. Ask your administrator for a new one.";
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const randomToken = () => randomBytes(32).toString("base64url");
/** Synthetic password generated per run (letters + digits, 16+ chars). */
const newPassword = () => `pw${randomBytes(9).toString("hex")}9`;
const PIN = "480215";

const clients: Client[] = [];
let admin: Client;
let anon: Client;
let officer: Client;
let inspector: Client;
let sweeper: Client;
let ccto: Client;
let adminOnly: Client;
let inactiveAdmin: Client;
let emailSeq = 0;
const nextEmail = (prefix: string) => `${prefix}-${++emailSeq}@example.test`;

beforeAll(async () => {
  await clearAuth();
  await clearFirestore();
  await createAssociation(TEST_ASSOCIATION);
  // Amendment A: account management needs a Super Admin (or a scoped Admin, see account-scope.test.ts).
  await expandedSuperAdmin("admin1");
  await createUser("officer1", { officer: true }, { active: true });
  await createUser("inspector1", { inspector: true }, { active: true });
  await createUser("sweeper1", { streetSweeper: true }, { active: true, roles: ["streetSweeper"] });
  await createUser("ccto1", { ccto: true }, { active: true, roles: ["ccto"] });
  await createUser("adminonly1", { admin: true }, { active: true, roles: ["admin"] });
  await createUser("inactiveadmin1", { admin: true }, { active: false, roles: ["admin"] });
  admin = await clientFor("admin1");
  anon = await clientFor(null);
  officer = await clientFor("officer1");
  inspector = await clientFor("inspector1");
  sweeper = await clientFor("sweeper1");
  ccto = await clientFor("ccto1");
  adminOnly = await clientFor("adminonly1");
  inactiveAdmin = await clientFor("inactiveadmin1");
  clients.push(admin, anon, officer, inspector, sweeper, ccto, adminOnly, inactiveAdmin);
});

afterAll(async () => {
  await closeClients(clients);
  await clearFirestore();
  await clearAuth();
  await closeAdmin();
});

async function create(roles: string[], name = "QA Test Account"): Promise<WithActivation> {
  return admin.call<WithActivation>("createAccount", { name, email: nextEmail("qa"), roles });
}

/** Every Firestore doc of the touched collections, as JSON (IDs included). */
async function firestoreDump(): Promise<string> {
  const parts: string[] = [];
  for (const name of ["officers", "activationTokens", "staffDevices", "scans", "vendors"]) {
    const snap = await adminDb().collection(name).get();
    for (const d of snap.docs) parts.push(`${name}/${d.id}`, JSON.stringify(d.data()));
  }
  return parts.join("\n");
}

async function enroll(roles = ["inspector"]): Promise<{ created: WithActivation; mobile: MobileResult }> {
  const created = await create(roles);
  const mobile = await anon.call<MobileResult>("redeemActivationMobile", {
    token: created.activation.token,
    pin: PIN,
    deviceLabel: "Test Phone",
  });
  return { created, mobile };
}

describe("UA1 legacy claims keep working", () => {
  it("a legacy officer and inspector call their callables as before", async () => {
    expect(await errorCode(officer.call("peekNextVendorId"))).toBe("ok");
    expect((await inspector.call<{ status: string }>("verifyPass", { token: "CP1.x.y" })).status).toBe("tampered");
  });
});

describe("UA3 account callables need an account manager", () => {
  const calls: [string, unknown][] = [
    ["listAccounts", null],
    ["createAccount", { name: "QA Nobody", email: "nobody@example.test", roles: ["ccto"] }],
    ["updateAccount", { uid: "officer1", roles: ["ccto"] }],
    ["setAccountActive", { uid: "officer1", active: false }],
    ["regenerateActivation", { uid: "officer1" }],
  ];

  it.each(calls)("%s: permission-denied for non-admins, unauthenticated without sign-in", async (name, data) => {
    for (const c of [officer, inspector, sweeper, ccto, inactiveAdmin]) {
      expect(await errorCode(c.call(name, data))).toBe("permission-denied");
    }
    expect(await errorCode(anon.call(name, data))).toBe("unauthenticated");
  });

  it("an admin lists accounts sorted by name, with legacy accounts active", async () => {
    const { accounts } = await admin.call<{ accounts: AccountDto[] }>("listAccounts");
    const names = accounts.map((a) => a.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" })));
    expect(accounts.find((a) => a.uid === "officer1")).toMatchObject({ status: "active", createdVia: "cli", active: true });
    expect(accounts.find((a) => a.uid === "inactiveadmin1")).toMatchObject({ status: "deactivated" });
  });
});

describe("UA4 createAccount", () => {
  it("creates a password-less Auth user, claims, the doc and a hashed 24 h token", async () => {
    const before = Date.now();
    const email = nextEmail("qa-io");
    const result = await admin.call<WithActivation>("createAccount", {
      name: "QA Inspector Officer",
      email: email.toUpperCase(),
      roles: ["inspector", "officer"],
    });
    const { token, expiresAt } = result.activation;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Math.abs(Date.parse(expiresAt) - (before + 86_400_000))).toBeLessThan(60_000);
    expect(result.account).toMatchObject({
      name: "QA Inspector Officer",
      email,
      roles: ["officer", "inspector"],
      status: "pending",
      active: true,
      createdVia: "admin",
      activationExpiresAt: expiresAt,
      enrolledDevice: null,
    });

    const user = await adminAuth().getUserByEmail(email);
    expect(user.uid).toBe(result.account.uid);
    expect(user.passwordHash).toBeUndefined();
    expect(user.providerData.some((p) => p.providerId === "password")).toBe(false);
    expect(user.customClaims).toEqual({ inspector: true, officer: true });

    const doc = (await adminDb().doc(`officers/${user.uid}`).get()).data();
    expect(doc).toMatchObject({
      roles: ["officer", "inspector"],
      active: true,
      createdVia: "admin",
      createdBy: "admin1",
      desk: "Market Admin Desk",
      deskPrinter: "Fargo DTC1250e",
      activatedAt: null,
    });
    expect(doc?.activation.tokenHash).toBe(sha256(token));
    const tokenDoc = await adminDb().doc(`activationTokens/${sha256(token)}`).get();
    expect(tokenDoc.exists).toBe(true);
    expect(tokenDoc.data()).toMatchObject({ uid: user.uid, createdBy: "admin1", usedAt: null, revokedAt: null });
    expect(await firestoreDump()).not.toContain(token);
  });

  it("rejects invalid input with fieldErrors, an admin without a module, and duplicates", async () => {
    const bad = await failure(admin.call("createAccount", { name: "Q", email: "not-an-email", roles: [] }));
    expect(bad.code).toBe("invalid-argument");
    expect(Object.keys(bad.details?.fieldErrors as object).sort()).toEqual(["email", "name", "roles"]);

    const asAdmin = await failure(admin.call("createAccount", { name: "QA Admin", email: nextEmail("qa"), roles: ["admin"] }));
    expect(asAdmin.code).toBe("invalid-argument");
    expect(asAdmin.details?.fieldErrors).toHaveProperty("roles");

    const email = nextEmail("qa-dup");
    await admin.call("createAccount", { name: "QA Duplicate", email, roles: ["ccto"] });
    const dup = await failure(admin.call("createAccount", { name: "QA Duplicate", email, roles: ["ccto"] }));
    expect(dup.code).toBe("already-exists");
    expect(dup.details?.fieldErrors).toHaveProperty("email");
  });

  it("adopts an existing Auth user that has no officers doc (Q6)", async () => {
    const email = nextEmail("qa-console");
    const existing = await adminAuth().createUser({ email });
    const result = await admin.call<WithActivation>("createAccount", { name: "QA Console User", email, roles: ["ccto"] });
    expect(result.account.uid).toBe(existing.uid);
    expect((await adminAuth().getUser(existing.uid)).customClaims).toEqual({ ccto: true });
  });

  it("adoption replaces every staff role claim, leftover admin included (Amendment A)", async () => {
    const email = nextEmail("qa-leftover");
    const existing = await adminAuth().createUser({ email });
    await adminAuth().setCustomUserClaims(existing.uid, { admin: true, officer: true, team: "north" });
    await admin.call<WithActivation>("createAccount", { name: "QA Leftover Claims", email, roles: ["ccto"] });
    expect((await adminAuth().getUser(existing.uid)).customClaims).toEqual({ ccto: true, team: "north" });
  });
});

describe("UA5 updateAccount", () => {
  it("roles is the full set: omitting admin removes it; unrelated claims stay; the stale token is blocked at once", async () => {
    await createUser("upd1", { officer: true, admin: true, team: "north" }, { active: true, roles: ["officer", "admin"] });
    const user = await clientFor("upd1");
    clients.push(user);
    expect(await errorCode(user.call("peekNextVendorId"))).toBe("ok");
    const validBefore = validAfter(await adminAuth().getUser("upd1"));
    await new Promise((r) => setTimeout(r, 1100));

    const updated = await admin.call<AccountDto>("updateAccount", { uid: "upd1", roles: ["streetSweeper"] });
    // Amendment A (supersedes the base UA5 "keeps admin"): admin was omitted, so it is removed.
    expect(updated.roles).toEqual(["streetSweeper"]);
    const record = await adminAuth().getUser("upd1");
    expect(record.customClaims).toEqual({ streetSweeper: true, team: "north" });
    expect(validAfter(record)).toBeGreaterThan(validBefore);
    // Same client, old ID token (still has officer and admin): denied through the doc-roles check.
    expect(await errorCode(user.call("issueVendor", vendorInput(1)))).toBe("permission-denied");
    expect(await errorCode(user.call("listAccounts"))).toBe("permission-denied");
  });

  it("a Super Admin can keep or add admin by sending it, and it is audited", async () => {
    await createUser("upd2", { officer: true }, { active: true, roles: ["officer"] });
    const updated = await admin.call<AccountDto>("updateAccount", { uid: "upd2", roles: ["officer", "admin"] });
    expect(updated.roles).toEqual(["officer", "admin"]);
    expect((await adminAuth().getUser("upd2")).customClaims).toEqual({ officer: true, admin: true });
    const doc = (await adminDb().doc("officers/upd2").get()).data();
    expect(doc?.adminGrantedBy).toBe("admin1");
    expect(doc?.adminGrantedAt).toBeInstanceOf(Timestamp);
  });

  it("a rename of a legacy doc without roles leaves roles unset", async () => {
    await createUser("legacy-rename", { officer: true }, { active: true });
    await admin.call<AccountDto>("updateAccount", { uid: "legacy-rename", name: "QA Legacy Renamed" });
    const doc = (await adminDb().doc("officers/legacy-rename").get()).data();
    expect(doc?.name).toBe("QA Legacy Renamed");
    expect(doc).not.toHaveProperty("roles");
  });

  it("renames, and rejects unknown uids and empty roles", async () => {
    const { account } = await create(["ccto"], "QA Before Rename");
    expect((await admin.call<AccountDto>("updateAccount", { uid: account.uid, name: "QA After Rename" })).name).toBe(
      "QA After Rename",
    );
    expect(await errorCode(admin.call("updateAccount", { uid: "missing-uid", roles: ["ccto"] }))).toBe("not-found");
    expect(await errorCode(admin.call("updateAccount", { uid: account.uid, roles: [] }))).toBe("invalid-argument");
  });
});

describe("UA6 setAccountActive", () => {
  it("deactivation disables the user, strips claims, revokes phones and the live token; reactivation restores", async () => {
    const { created, mobile } = await enroll(["inspector"]);
    const uid = created.account.uid;
    const live = await admin.call<WithActivation>("regenerateActivation", { uid });

    const off = await admin.call<AccountDto>("setAccountActive", { uid, active: false });
    expect(off).toMatchObject({ status: "deactivated", active: false, enrolledDevice: null });
    const doc = (await adminDb().doc(`officers/${uid}`).get()).data();
    expect(doc).toMatchObject({ active: false, roles: ["inspector"], deactivatedBy: "admin1", activation: null });
    expect(doc?.deactivatedAt).toBeInstanceOf(Timestamp);
    const user = await adminAuth().getUser(uid);
    expect(user.disabled).toBe(true);
    expect(user.customClaims ?? {}).toEqual({});
    expect((await adminDb().doc(`staffDevices/${mobile.deviceId}`).get()).data()).toMatchObject({ status: "revoked" });
    expect((await adminDb().doc(`activationTokens/${sha256(live.activation.token)}`).get()).data()?.revokedAt).toBeInstanceOf(
      Timestamp,
    );

    const pin = await failure(anon.call("signInWithPin", { deviceId: mobile.deviceId, deviceSecret: mobile.deviceSecret, pin: PIN }));
    expect(pin).toMatchObject({ code: "failed-precondition", details: { reason: "device-not-enrolled" } });
    const redeem = await failure(anon.call("redeemActivationWeb", { token: live.activation.token, password: newPassword() }));
    expect(redeem).toMatchObject({ code: "failed-precondition", details: { reason: "activation-invalid" } });

    const on = await admin.call<AccountDto>("setAccountActive", { uid, active: true });
    expect(on.active).toBe(true);
    const back = await adminAuth().getUser(uid);
    expect(back.disabled).toBe(false);
    expect(back.customClaims).toEqual({ inspector: true });
  });

  it("an admin cannot deactivate their own account", async () => {
    expect(await errorCode(admin.call("setAccountActive", { uid: "admin1", active: false }))).toBe("failed-precondition");
    expect(await errorCode(admin.call("setAccountActive", { uid: "missing-uid", active: false }))).toBe("not-found");
  });
});

describe("UA7 regenerateActivation", () => {
  it("revokes the previous token; the new one works", async () => {
    const created = await create(["streetSweeper"]);
    const t1 = created.activation.token;
    const regen = await admin.call<WithActivation>("regenerateActivation", { uid: created.account.uid });
    const t2 = regen.activation.token;
    expect(t2).not.toBe(t1);
    expect(regen.account.status).toBe("pending");
    expect((await adminDb().doc(`activationTokens/${sha256(t1)}`).get()).data()?.revokedAt).toBeInstanceOf(Timestamp);
    const old = await failure(anon.call("redeemActivationWeb", { token: t1, password: newPassword() }));
    expect(old).toMatchObject({ code: "failed-precondition", message: INVALID, details: { reason: "activation-invalid" } });
    expect(await errorCode(anon.call("redeemActivationWeb", { token: t2, password: newPassword() }))).toBe("ok");
  });

  it("fails on deactivated or unknown accounts", async () => {
    const created = await create(["ccto"]);
    await admin.call("setAccountActive", { uid: created.account.uid, active: false });
    expect(await errorCode(admin.call("regenerateActivation", { uid: created.account.uid }))).toBe("failed-precondition");
    expect(await errorCode(admin.call("regenerateActivation", { uid: "missing-uid" }))).toBe("not-found");
  });
});

describe("UA8 single use and expiry", () => {
  it("a redeemed token fails a second time on web and mobile, with one message for every failure", async () => {
    const created = await create(["inspector"]);
    const token = created.activation.token;
    const check = await anon.call<{ name: string; email: string; emailMasked: string; roles: string[]; expiresAt: string }>(
      "checkActivation",
      { token },
    );
    expect(check).toMatchObject({ name: created.account.name, email: created.account.email, roles: ["inspector"] });
    expect(check.emailMasked).toMatch(/^q\*\*\*@example\.test$/);

    await anon.call("redeemActivationWeb", { token, password: newPassword() });
    const used = [
      await failure(anon.call("redeemActivationWeb", { token, password: newPassword() })),
      await failure(anon.call("redeemActivationMobile", { token, pin: PIN })),
      await failure(anon.call("checkActivation", { token })),
    ];
    const unknown = await failure(anon.call("checkActivation", { token: randomToken() }));
    for (const f of [...used, unknown]) {
      expect(f).toMatchObject({ code: "failed-precondition", message: INVALID, details: { reason: "activation-invalid" } });
    }
    expect(await errorCode(anon.call("checkActivation", { token: "short" }))).toBe("invalid-argument");
  });

  it("an expired (backdated) token fails check and both redeems", async () => {
    const created = await create(["ccto"]);
    const token = created.activation.token;
    await adminDb().doc(`activationTokens/${sha256(token)}`).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    const attempts = [
      () => anon.call("checkActivation", { token }),
      () => anon.call("redeemActivationWeb", { token, password: newPassword() }),
      () => anon.call("redeemActivationMobile", { token, pin: PIN }),
    ];
    for (const attempt of attempts) {
      expect(await failure(attempt())).toMatchObject({
        code: "failed-precondition",
        message: INVALID,
        details: { reason: "activation-invalid" },
      });
    }
  });
});

describe("UA9 redeemActivationWeb", () => {
  it("rejects a weak password without using the token, then sets the password", async () => {
    const created = await create(["streetSweeper"]);
    const token = created.activation.token;
    const weak = await failure(anon.call("redeemActivationWeb", { token, password: "short" }));
    expect(weak.code).toBe("invalid-argument");
    expect(weak.details?.fieldErrors).toHaveProperty("password");
    expect((await adminDb().doc(`activationTokens/${sha256(token)}`).get()).data()?.usedAt).toBeNull();

    const password = newPassword();
    const result = await anon.call<{ email: string; roles: string[] }>("redeemActivationWeb", { token, password });
    expect(result).toEqual({ email: created.account.email, roles: ["streetSweeper"] });
    const user = await clientWith({ kind: "password", email: result.email, password });
    clients.push(user);
    expect(user.auth.currentUser?.uid).toBe(created.account.uid);
    const doc = (await adminDb().doc(`officers/${created.account.uid}`).get()).data();
    expect(doc?.activatedAt).toBeInstanceOf(Timestamp);
    expect(doc?.passwordSetAt).toBeInstanceOf(Timestamp);
    expect(doc?.activation).toBeNull();
    expect((await adminDb().doc(`activationTokens/${sha256(token)}`).get()).data()).toMatchObject({ usedVia: "web" });
    expect((await admin.call<{ accounts: AccountDto[] }>("listAccounts")).accounts.find((a) => a.uid === created.account.uid))
      .toMatchObject({ status: "active" });
  });
});

describe("UA10 redeemActivationMobile", () => {
  it("rejects weak PINs, enrolls the phone, and signs in with the custom token", async () => {
    const created = await create(["inspector"]);
    const token = created.activation.token;
    for (const pin of ["111111", "123456", "12345"]) {
      const weak = await failure(anon.call("redeemActivationMobile", { token, pin }));
      expect(weak.code).toBe("invalid-argument");
      expect(weak.details?.fieldErrors).toHaveProperty("pin");
    }
    const result = await anon.call<MobileResult>("redeemActivationMobile", { token, pin: PIN, deviceLabel: "Test Phone" });
    expect(result).toMatchObject({ uid: created.account.uid, email: created.account.email, roles: ["inspector"] });
    expect(result.deviceSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(result.deviceId).toMatch(/^[0-9a-f]{32}$/);

    const signedIn = await clientWith({ kind: "custom-token", token: result.customToken });
    clients.push(signedIn);
    expect(signedIn.auth.currentUser?.uid).toBe(created.account.uid);
    expect((await signedIn.call<{ status: string }>("verifyPass", { token: "CP1.x.y" })).status).toBe("tampered");

    const device = (await adminDb().doc(`staffDevices/${result.deviceId}`).get()).data();
    expect(device).toMatchObject({ uid: result.uid, label: "Test Phone", status: "active", failedAttempts: 0 });
    expect(device?.secretHash).toBe(sha256(result.deviceSecret));
    expect(device?.pinHash).toMatch(/^scrypt\$/);
    const dump = await firestoreDump();
    expect(dump).not.toContain(result.deviceSecret);
    expect(dump).not.toContain(PIN);
    expect(dump).not.toContain(token);
  });

  it("regenerate + redeem revokes the earlier phone (one phone per account)", async () => {
    const { created, mobile } = await enroll(["inspector"]);
    const regen = await admin.call<WithActivation>("regenerateActivation", { uid: created.account.uid });
    // The old phone keeps working until the new activation is redeemed.
    expect(
      await errorCode(anon.call("signInWithPin", { deviceId: mobile.deviceId, deviceSecret: mobile.deviceSecret, pin: PIN })),
    ).toBe("ok");
    const second = await anon.call<MobileResult>("redeemActivationMobile", { token: regen.activation.token, pin: "735102" });
    expect((await adminDb().doc(`staffDevices/${mobile.deviceId}`).get()).data()?.status).toBe("revoked");
    expect((await adminDb().doc(`staffDevices/${second.deviceId}`).get()).data()?.status).toBe("active");
    const old = await failure(anon.call("signInWithPin", { deviceId: mobile.deviceId, deviceSecret: mobile.deviceSecret, pin: PIN }));
    expect(old.details).toMatchObject({ reason: "device-not-enrolled" });
  });
});

describe("UA11 signInWithPin", () => {
  it("signs in with the right PIN; 4 wrong PINs count down; the 5th locks the phone", async () => {
    const { created, mobile } = await enroll(["inspector"]);
    const creds = { deviceId: mobile.deviceId, deviceSecret: mobile.deviceSecret };
    const { customToken } = await anon.call<{ customToken: string }>("signInWithPin", { ...creds, pin: PIN });
    const signedIn = await clientWith({ kind: "custom-token", token: customToken });
    clients.push(signedIn);
    expect(signedIn.auth.currentUser?.uid).toBe(created.account.uid);

    const left: unknown[] = [];
    for (let i = 0; i < 4; i++) {
      const wrong = await failure(anon.call("signInWithPin", { ...creds, pin: "135790" }));
      expect(wrong.code).toBe("permission-denied");
      expect(wrong.details?.reason).toBe("wrong-pin");
      left.push(wrong.details?.attemptsLeft);
    }
    expect(left).toEqual([4, 3, 2, 1]);
    expect(await failure(anon.call("signInWithPin", { ...creds, pin: "135790" }))).toMatchObject({
      code: "failed-precondition",
      details: { reason: "device-locked" },
    });
    expect(await failure(anon.call("signInWithPin", { ...creds, pin: PIN }))).toMatchObject({
      code: "failed-precondition",
      details: { reason: "device-locked" },
    });
    const list = await admin.call<{ accounts: AccountDto[] }>("listAccounts");
    expect(list.accounts.find((a) => a.uid === created.account.uid)?.enrolledDevice).toMatchObject({
      label: "Test Phone",
      status: "locked",
    });
  });

  it("a correct PIN resets the counter; a bad secret or unknown device changes nothing", async () => {
    const { mobile } = await enroll(["inspector"]);
    const creds = { deviceId: mobile.deviceId, deviceSecret: mobile.deviceSecret };
    const ref = adminDb().doc(`staffDevices/${mobile.deviceId}`);
    await failure(anon.call("signInWithPin", { ...creds, pin: "135790" }));
    await failure(anon.call("signInWithPin", { ...creds, pin: "135790" }));
    expect((await ref.get()).data()?.failedAttempts).toBe(2);
    await anon.call("signInWithPin", { ...creds, pin: PIN });
    expect((await ref.get()).data()).toMatchObject({ failedAttempts: 0 });
    expect((await ref.get()).data()?.lastSignInAt).toBeInstanceOf(Timestamp);

    const badSecret = await failure(anon.call("signInWithPin", { ...creds, deviceSecret: randomToken(), pin: "135790" }));
    expect(badSecret).toMatchObject({ code: "failed-precondition", details: { reason: "device-not-enrolled" } });
    const unknown = await failure(
      anon.call("signInWithPin", { deviceId: randomBytes(16).toString("hex"), deviceSecret: mobile.deviceSecret, pin: PIN }),
    );
    expect(unknown).toMatchObject({ code: "failed-precondition", details: { reason: "device-not-enrolled" } });
    expect((await ref.get()).data()?.failedAttempts).toBe(0);
    expect(await errorCode(anon.call("signInWithPin", { ...creds, pin: "12" }))).toBe("invalid-argument");
  });
});

describe("UA12 limited roles", () => {
  it("streetSweeper, ccto and admin-only users cannot use vendor or scan callables but get their profile", async () => {
    const cases: [Client, string[]][] = [
      [sweeper, ["streetSweeper"]],
      [ccto, ["ccto"]],
      [adminOnly, ["admin"]],
    ];
    for (const [client, roles] of cases) {
      expect(await errorCode(client.call("issueVendor", vendorInput(2)))).toBe("permission-denied");
      expect(await errorCode(client.call("verifyPass", { token: "CP1.x.y" }))).toBe("permission-denied");
      expect(await errorCode(client.call("lookupPass", { vendorId: "CEB-VND-2026-0001" }))).toBe("permission-denied");
      expect(await client.call<{ roles: string[] }>("getOfficerProfile")).toMatchObject({ roles });
    }
  });
});

describe("ci-location-role: the ciLocation role and the app channel", () => {
  const NO_APP_ROLE =
    "This account can't use the CityPass app. Ask your administrator for the Inspector or Credit Investigation Location role.";

  it("AC4: createAccount stores ciLocation in the doc and the claims; removing it clears the claim and revokes tokens", async () => {
    const created = await create(["ciLocation"]);
    const uid = created.account.uid;
    expect(created.account.roles).toEqual(["ciLocation"]);
    expect((await adminDb().doc(`officers/${uid}`).get()).data()?.roles).toEqual(["ciLocation"]);
    expect((await adminAuth().getUser(uid)).customClaims).toEqual({ ciLocation: true });
    const before = validAfter(await adminAuth().getUser(uid));
    await new Promise((r) => setTimeout(r, 1100));
    await admin.call("updateAccount", { uid, roles: ["inspector"] });
    const user = await adminAuth().getUser(uid);
    expect(user.customClaims).toEqual({ inspector: true });
    expect(validAfter(user)).toBeGreaterThan(before);
  });

  it("AC7: checkActivation refuses an officer-only account only on the mobile channel", async () => {
    const officerOnly = await create(["officer"]);
    const token = officerOnly.activation.token;
    await expect(anon.call<{ roles: string[] }>("checkActivation", { token })).resolves.toMatchObject({ roles: ["officer"] });
    await expect(anon.call<{ roles: string[] }>("checkActivation", { token, channel: "web" })).resolves.toMatchObject({
      roles: ["officer"],
    });
    expect(await failure(anon.call("checkActivation", { token, channel: "mobile" }))).toMatchObject({
      code: "failed-precondition",
      message: NO_APP_ROLE,
      details: { reason: "no-app-role" },
    });
    const ci = await create(["ciLocation"]);
    await expect(anon.call<{ roles: string[] }>("checkActivation", { token: ci.activation.token, channel: "mobile" })).resolves.toMatchObject({
      roles: ["ciLocation"],
    });
    for (const channel of ["web", "mobile"]) {
      expect(await failure(anon.call("checkActivation", { token: randomToken(), channel }))).toMatchObject({
        details: { reason: "activation-invalid" },
      });
    }
    expect(await errorCode(anon.call("checkActivation", { token, channel: "x" }))).toBe("invalid-argument");
  });

  it("AC8: redeemActivationMobile refuses an officer-only account; nothing written; the link still sets a web password", async () => {
    const created = await create(["officer"]);
    const uid = created.account.uid;
    const token = created.activation.token;
    // An older phone of this account (synthetic) must not be revoked.
    await adminDb().doc("staffDevices/ac8olddevice").set({ uid, status: "active", label: "Old", secretHash: "x", pinHash: "scrypt$x" });
    expect(await failure(anon.call("redeemActivationMobile", { token, pin: PIN }))).toMatchObject({
      code: "failed-precondition",
      details: { reason: "no-app-role" },
    });
    const devices = await adminDb().collection("staffDevices").where("uid", "==", uid).get();
    expect(devices.docs.map((d) => [d.id, d.data().status])).toEqual([["ac8olddevice", "active"]]);
    expect((await adminDb().doc(`activationTokens/${sha256(token)}`).get()).data()?.usedAt).toBeNull();
    await expect(anon.call("redeemActivationWeb", { token, password: newPassword() })).resolves.toMatchObject({ roles: ["officer"] });
    await adminDb().doc("staffDevices/ac8olddevice").delete();

    const { mobile } = await enroll(["ciLocation"]);
    expect(mobile.roles).toEqual(["ciLocation"]);
  });

  it("AC9: after the app role is removed a correct PIN is no-app-role; wrong PINs still count; regranting signs in", async () => {
    const { created, mobile } = await enroll(["inspector"]);
    const uid = created.account.uid;
    const creds = { deviceId: mobile.deviceId, deviceSecret: mobile.deviceSecret };
    const ref = adminDb().doc(`staffDevices/${mobile.deviceId}`);
    await admin.call("updateAccount", { uid, roles: ["officer"] });
    await failure(anon.call("signInWithPin", { ...creds, pin: "135790" }));
    expect(await failure(anon.call("signInWithPin", { ...creds, pin: PIN }))).toMatchObject({
      code: "failed-precondition",
      message: NO_APP_ROLE,
      details: { reason: "no-app-role" },
    });
    expect((await ref.get()).data()).toMatchObject({ failedAttempts: 0, status: "active", lastSignInAt: null });
    const wrong = await failure(anon.call("signInWithPin", { ...creds, pin: "135790" }));
    expect(wrong).toMatchObject({ code: "permission-denied", details: { reason: "wrong-pin" } });
    expect((await ref.get()).data()?.failedAttempts).toBe(1);

    await admin.call("updateAccount", { uid, roles: ["officer", "ciLocation"] });
    const { customToken } = await anon.call<{ customToken: string }>("signInWithPin", { ...creds, pin: PIN });
    const signedIn = await clientWith({ kind: "custom-token", token: customToken });
    clients.push(signedIn);
    expect(signedIn.auth.currentUser?.uid).toBe(uid);
  });

  it("AC10: regenerateActivation still works for officer-only; for admin-only the link sets a web password", async () => {
    const officerOnly = await create(["officer"]);
    const regen = await admin.call<WithActivation>("regenerateActivation", { uid: officerOnly.account.uid });
    expect(regen.activation.token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const adminAccount = await create(["admin", "officer"]);
    const regenAdmin = await admin.call<WithActivation>("regenerateActivation", { uid: adminAccount.account.uid });
    const password = newPassword();
    const result = await anon.call<{ email: string }>("redeemActivationWeb", { token: regenAdmin.activation.token, password });
    const user = await clientWith({ kind: "password", email: result.email, password });
    clients.push(user);
    expect(user.auth.currentUser?.uid).toBe(adminAccount.account.uid);
  });
});
