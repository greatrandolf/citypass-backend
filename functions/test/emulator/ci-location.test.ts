/**
 * ci-location-verification AC24–AC32 and ci-location-live-view AC8–AC10: the CI Location callables and the
 * portal lock against the emulators. ci-location-role AC6: the CI callables need `ciLocation`
 * (`inspector` alone is refused), so the "inspector" fixture holds both roles. Portal pins are seeded with the Admin SDK (the portal can no longer
 * set one). Synthetic data only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import sharp from "sharp";
import { signQrToken, loadSigningKey } from "../../src/lib/qr-token.js";
import { distanceMeters } from "../../src/lib/off-site.js";
import { FAKE_GEOCODER_ADDRESS, FAKE_GEOCODER_NO_ADDRESS_POINT } from "../../src/lib/reverse-geocode.js";
import { parseBusinessLocation } from "../../src/lib/validation.js";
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
  devPrivateKeyPem,
  expandedSuperAdmin,
  failure,
  importRow,
  TEST_ASSOCIATION,
  vendorInput,
  type Client,
} from "./helpers.js";

type VendorDto = {
  id: string;
  fullName: string;
  qrToken: string;
  expiryDate: string;
  businessLocation: string | null;
  locationVerification: { byName: string; at: string; accuracyM: number; hasPhoto: boolean } | null;
};
type CiLocation = {
  vendor: Record<string, unknown> & { id: string };
  passStatus: string;
  location: { lat: number; lng: number } | null;
  source: string | null;
  verification: { byName: string; at: string; accuracyM: number } | null;
  previousLocation?: { lat: number; lng: number } | null;
  movedM?: number | null;
};

/** Cebu City pins (synthetic). */
const PIN = "10.293400,123.901200";
const OTHER = { lat: 10.2962, lng: 123.9031 };
const PHOTO_PREFIX = "ci-location-photos/";

const clients: Client[] = [];
let officer: Client;
let inspector: Client;
let superAdmin: Client;
let officerOnly: Client;
let inactiveInspector: Client;
let ciOnly: Client;
let inspectorOnly: Client;
let staleCi: Client;
let anon: Client;
let jpeg: string;
let bigPhoto: string;

beforeAll(async () => {
  await clearAuth();
  await clearFirestore();
  await createStaff("ciofficer1", ["officer"]);
  await createStaff("ciinspector1", ["inspector", "ciLocation"]);
  await expandedSuperAdmin("cisuper1");
  await createStaff("ciofficeronly1", ["officer"]);
  await createUser("ciinactive1", { inspector: true, ciLocation: true }, { active: false, roles: ["inspector", "ciLocation"] });
  await createStaff("cionly1", ["ciLocation"]);
  await createStaff("inspectoronly1", ["inspector"]);
  // The claim is still set, but an admin has removed ciLocation from the doc (token not refreshed yet).
  await createUser("cistale1", { inspector: true, ciLocation: true }, { active: true, roles: ["inspector"] });
  officer = await clientFor("ciofficer1");
  inspector = await clientFor("ciinspector1");
  superAdmin = await clientFor("cisuper1");
  officerOnly = await clientFor("ciofficeronly1");
  inactiveInspector = await clientFor("ciinactive1");
  ciOnly = await clientFor("cionly1");
  inspectorOnly = await clientFor("inspectoronly1");
  staleCi = await clientFor("cistale1");
  anon = await clientFor(null);
  clients.push(officer, inspector, superAdmin, officerOnly, inactiveInspector, ciOnly, inspectorOnly, staleCi, anon);
  jpeg = (await sharp({ create: { width: 2000, height: 1500, channels: 3, background: { r: 200, g: 120, b: 40 } } }).jpeg().toBuffer()).toString("base64");
  const big = Buffer.alloc(2 * 1024 * 1024 + 3, 0x41);
  big.set([0xff, 0xd8, 0xff]);
  bigPhoto = big.toString("base64");
});

afterAll(async () => {
  await closeClients(clients);
  await adminDb().recursiveDelete(adminDb().collection("vendors"));
  await adminBucket().deleteFiles({ prefix: PHOTO_PREFIX });
  await clearFirestore();
  await clearAuth();
  await closeAdmin();
});

beforeEach(async () => {
  const db = adminDb();
  await db.recursiveDelete(db.collection("vendors"));
  for (const name of ["counters", "scans", "associations"]) await db.recursiveDelete(db.collection(name));
  await adminBucket().deleteFiles({ prefix: PHOTO_PREFIX });
  await createAssociation(TEST_ASSOCIATION);
});

const photoFiles = async () => (await adminBucket().getFiles({ prefix: PHOTO_PREFIX }))[0];
const history = async (vendorId: string) =>
  (await adminDb().collection(`vendors/${vendorId}/locationHistory`).orderBy("at").get()).docs.map((d) => d.data());
/** A pin set in the portal before ci-location-live-view (seeded directly; synthetic). */
const seedPortalPin = (vendorId: string, pin: string | null = PIN) => adminDb().doc(`vendors/${vendorId}`).update({ businessLocation: pin });
const vendorDoc = async (vendorId: string) => (await adminDb().doc(`vendors/${vendorId}`).get()).data() as Record<string, unknown>;

async function issue(n = 1, patch: Record<string, unknown> = {}): Promise<VendorDto> {
  return officer.call<VendorDto>("issueVendor", vendorInput(n, patch));
}

function save(client: Client, token: string, patch: Record<string, unknown> = {}) {
  return client.call<CiLocation>("setVerifiedLocation", {
    token,
    lat: 10.2934,
    lng: 123.9012,
    accuracyM: 12,
    storePhoto: { contentType: "image/jpeg", data: jpeg },
    expectedLocation: null,
    ...patch,
  });
}

function yesterday(): string {
  return new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
}

/** A point `metres` north of the pin. */
function north(metres: number): { lat: number; lng: number } {
  return { lat: 10.2934 + metres / 111_195, lng: 123.9012 };
}

describe("AC24 authorization", () => {
  it("officer-only, signed-out and inactive inspectors are refused on both callables", async () => {
    const v = await issue();
    for (const name of ["getVendorLocation", "setVerifiedLocation"]) {
      const data = name === "getVendorLocation" ? { token: v.qrToken } : undefined;
      const run = (c: Client) => (data ? c.call(name, data) : save(c, v.qrToken));
      expect((await failure(run(officerOnly))).code).toBe("permission-denied");
      expect((await failure(run(inactiveInspector))).code).toBe("permission-denied");
      expect((await failure(run(anon))).code).toBe("unauthenticated");
    }
    expect(await photoFiles()).toHaveLength(0);
    expect(await history(v.id)).toHaveLength(0);
  });

  it("an inspector and an expanded Super Admin succeed", async () => {
    const v = await issue();
    await expect(inspector.call<CiLocation>("getVendorLocation", { token: v.qrToken })).resolves.toMatchObject({ source: null });
    await expect(superAdmin.call<CiLocation>("getVendorLocation", { token: v.qrToken })).resolves.toMatchObject({ source: null });
    const saved = await save(superAdmin, v.qrToken);
    expect(saved).toMatchObject({ source: "on-site", verification: { byName: "Test cisuper1" } });
    await expect(save(inspector, v.qrToken, { expectedLocation: PIN, lat: OTHER.lat, lng: OTHER.lng })).resolves.toMatchObject({
      source: "on-site",
    });
  });
});

describe("ci-location-role AC6 the CI callables need ciLocation", () => {
  it("inspector-only and a doc without ciLocation (claim still set) are refused; nothing written", async () => {
    const v = await issue();
    for (const c of [inspectorOnly, staleCi]) {
      expect((await failure(c.call("getVendorLocation", { token: v.qrToken }))).code).toBe("permission-denied");
      expect((await failure(save(c, v.qrToken))).code).toBe("permission-denied");
    }
    expect(await photoFiles()).toHaveLength(0);
    expect(await history(v.id)).toHaveLength(0);
    expect((await vendorDoc(v.id)).businessLocation ?? null).toBeNull();
  });

  it("ciLocation-only looks up and saves; it cannot read the portal's location photo", async () => {
    const v = await issue();
    await expect(ciOnly.call<CiLocation>("getVendorLocation", { token: v.qrToken })).resolves.toMatchObject({ source: null });
    await expect(save(ciOnly, v.qrToken)).resolves.toMatchObject({ source: "on-site", verification: { byName: "Test cionly1" } });
    expect((await failure(ciOnly.call("getVendorLocationPhoto", { vendorId: v.id, variant: "thumb" }))).code).toBe("permission-denied");
    await expect(officer.call<{ photo: string | null }>("getVendorLocationPhoto", { vendorId: v.id, variant: "thumb" })).resolves.toMatchObject({
      photo: expect.any(String),
    });
  });
});

describe("AC25 getVendorLocation", () => {
  it("no pin → null; portal pin → portal; after a CI save → on-site; nothing private; no scan doc", async () => {
    const v = await issue();
    expect(await inspector.call<CiLocation>("getVendorLocation", { token: v.qrToken })).toMatchObject({
      vendor: { id: v.id, fullName: v.fullName },
      passStatus: "valid",
      location: null,
      source: null,
      verification: null,
    });
    await seedPortalPin(v.id);
    expect(await inspector.call<CiLocation>("getVendorLocation", { token: v.qrToken })).toMatchObject({
      location: { lat: 10.2934, lng: 123.9012 },
      source: "portal",
      verification: null,
    });
    await save(inspector, v.qrToken, { expectedLocation: PIN });
    const dto = await inspector.call<CiLocation>("getVendorLocation", { token: v.qrToken });
    expect(dto).toMatchObject({ source: "on-site", verification: { byName: "Test ciinspector1", accuracyM: 12 } });
    for (const field of ["businessAddress", "contactNumber", "birthDate"]) expect(dto.vendor).not.toHaveProperty(field);
    // The vendor's ID photo path (null here) is the scanner summary's; the storefront photo path never appears.
    expect(dto.vendor.photoPath).toBeNull();
    expect(dto.verification).not.toHaveProperty("photoPath");
    expect(dto.verification).not.toHaveProperty("byUid");
    const text = JSON.stringify(dto);
    expect(text).not.toContain("Test Street");
    expect(text).not.toContain("0917");
    expect(text).not.toContain(PHOTO_PREFIX);
    expect((await adminDb().collection("scans").get()).size).toBe(0);
  });
});

describe("AC26 card and vendor status", () => {
  const key = () => loadSigningKey(devPrivateKeyPem());

  it("tampered → qr-invalid, unknown vendor → vendor-not-found, on both callables", async () => {
    const unknown = signQrToken(key(), { id: "CEB-VND-2026-7777", exp: "2030-01-01" });
    for (const [token, code, reason] of [
      ["garbage", "invalid-argument", "qr-invalid"],
      [unknown, "not-found", "vendor-not-found"],
    ] as const) {
      expect(await failure(inspector.call("getVendorLocation", { token }))).toMatchObject({ code, details: { reason } });
      expect(await failure(save(inspector, token))).toMatchObject({ code, details: { reason } });
    }
    expect(await photoFiles()).toHaveLength(0);
  });

  it("deactivated → vendor-deactivated on both callables, with nothing written and no Storage object", async () => {
    const v = await issue();
    await officer.call("setVendorStatus", { vendorId: v.id, active: false });
    const before = await vendorDoc(v.id);
    for (const run of [() => inspector.call("getVendorLocation", { token: v.qrToken }), () => save(inspector, v.qrToken)]) {
      expect(await failure(run())).toMatchObject({ code: "failed-precondition", details: { reason: "vendor-deactivated" } });
    }
    expect(await vendorDoc(v.id)).toEqual(before);
    expect(await history(v.id)).toHaveLength(0);
    expect(await photoFiles()).toHaveLength(0);
  });

  it("a superseded token (after an expiry edit) → qr-superseded", async () => {
    const v = await issue();
    const exp = new Date(Date.now() + 400 * 86_400_000).toISOString().slice(0, 10);
    await officer.call("updateVendor", { vendorId: v.id, patch: { expiryDate: exp } });
    expect(await failure(inspector.call("getVendorLocation", { token: v.qrToken }))).toMatchObject({
      code: "failed-precondition",
      details: { reason: "qr-superseded" },
    });
    expect(await failure(save(inspector, v.qrToken))).toMatchObject({ details: { reason: "qr-superseded" } });
    expect(await photoFiles()).toHaveLength(0);
  });

  it("an expired vendor can be looked up and verified", async () => {
    const v = await issue(1, { expiryDate: yesterday() });
    expect(await inspector.call<CiLocation>("getVendorLocation", { token: v.qrToken })).toMatchObject({ passStatus: "expired" });
    expect(await save(inspector, v.qrToken)).toMatchObject({ passStatus: "expired", source: "on-site" });
  });
});

describe("AC27 setVerifiedLocation input", () => {
  it.each([
    ["non-numeric lat", { lat: "10.29" }],
    ["non-finite lng", { lng: null }],
    ["outside PH", { lat: 35.68, lng: 139.69 }],
    ["accuracy 0", { accuracyM: 0 }],
    ["accuracy 51", { accuracyM: 51 }],
    ["accuracy missing", { accuracyM: undefined }],
    ["photo missing", { storePhoto: undefined }],
    ["photo malformed", { storePhoto: { contentType: "image/png", data: "AAAA" } }],
  ])("%s → invalid-argument, nothing written", async (_label, patch) => {
    const v = await issue();
    expect((await failure(save(inspector, v.qrToken, patch))).code).toBe("invalid-argument");
    expect((await vendorDoc(v.id)).businessLocation ?? null).toBeNull();
    expect(await history(v.id)).toHaveLength(0);
    expect(await photoFiles()).toHaveLength(0);
  });

  it("a non-JPEG or > 2 MB photo → store-photo-invalid; accuracy exactly 50 is accepted", async () => {
    const v = await issue();
    const png = (await sharp({ create: { width: 4, height: 4, channels: 3, background: "red" } }).png().toBuffer()).toString("base64");
    for (const data of [png, bigPhoto]) {
      expect(await failure(save(inspector, v.qrToken, { storePhoto: { contentType: "image/jpeg", data } }))).toMatchObject({
        code: "failed-precondition",
        details: { reason: "store-photo-invalid" },
      });
    }
    expect(await photoFiles()).toHaveLength(0);
    await expect(save(inspector, v.qrToken, { accuracyM: 50 })).resolves.toMatchObject({ verification: { accuracyM: 50 } });
  });
});

describe("AC28 a successful save", () => {
  it("sets the pin, the verification, the photo object and one history entry; the QR is unchanged", async () => {
    const v = await issue();
    const result = await save(inspector, v.qrToken, { lat: 10.29340049, lng: 123.90120001 });
    expect(result).toMatchObject({
      location: { lat: 10.2934, lng: 123.9012 },
      source: "on-site",
      previousLocation: null,
      movedM: null,
      verification: { byName: "Test ciinspector1", accuracyM: 12 },
    });
    const doc = await vendorDoc(v.id);
    expect(doc.businessLocation).toBe(PIN);
    expect(parseBusinessLocation(doc.businessLocation as string)).toBe(PIN);
    expect(doc.qrToken).toBe(v.qrToken);
    expect(doc.updatedBy).toBe("ciinspector1");
    const verification = doc.locationVerification as Record<string, unknown>;
    expect(verification).toMatchObject({ method: "on-site", byUid: "ciinspector1", byName: "Test ciinspector1", accuracyM: 12 });
    expect(String(verification.photoPath)).toMatch(new RegExp(`^ci-location-photos/${v.id}/[A-Za-z0-9-]+\\.jpg$`));
    const [meta] = await adminBucket().file(String(verification.photoPath)).getMetadata();
    expect(meta.contentType).toBe("image/jpeg");
    expect(meta.metadata).toMatchObject({ vendorId: v.id, uploadedBy: "ciinspector1" });
    const entries = await history(v.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ method: "on-site", previous: null, next: PIN, byUid: "ciinspector1", accuracyM: 12 });

    // An update keeps the old pin and verification in history and reports the distance.
    const moved = await save(inspector, v.qrToken, { lat: OTHER.lat, lng: OTHER.lng, accuracyM: 8, expectedLocation: PIN });
    expect(moved.previousLocation).toEqual({ lat: 10.2934, lng: 123.9012 });
    expect(moved.movedM).toBe(Math.round(distanceMeters({ lat: 10.2934, lng: 123.9012 }, OTHER)));
    const after = await history(v.id);
    expect(after).toHaveLength(2);
    expect(after[1]).toMatchObject({ previous: PIN, next: "10.296200,123.903100", previousVerification: { byName: "Test ciinspector1", accuracyM: 12 } });
    expect((await vendorDoc(v.id)).qrToken).toBe(v.qrToken);
  });
});

describe("AC29 concurrent edits", () => {
  it("an expectedLocation that no longer matches → location-changed; vendor unchanged; object deleted", async () => {
    const v = await issue();
    // null vs a pin set meanwhile.
    await seedPortalPin(v.id);
    const before = await vendorDoc(v.id);
    const historyBefore = (await history(v.id)).length;
    expect(await failure(save(inspector, v.qrToken, { expectedLocation: null }))).toMatchObject({
      code: "failed-precondition",
      details: { reason: "location-changed" },
    });
    expect(await failure(save(inspector, v.qrToken, { expectedLocation: "10.300000,123.900000" }))).toMatchObject({
      details: { reason: "location-changed" },
    });
    expect(await vendorDoc(v.id)).toEqual(before);
    expect(await history(v.id)).toHaveLength(historyBefore);
    expect(await photoFiles()).toHaveLength(0);
  });
});

describe("AC30 off-site check uses the new pin", () => {
  it("400 m from the new pin (±10 m) is off-site; 100 m is not", async () => {
    const v = await issue();
    await save(inspector, v.qrToken);
    const far = await inspector.call<{ offSite?: unknown }>("verifyPass", { token: v.qrToken, scanLocation: { ...north(400), accuracyM: 10 } });
    expect(far.offSite).toMatchObject({ limitM: 300 });
    const near = await inspector.call<{ offSite?: unknown }>("verifyPass", { token: v.qrToken, scanLocation: { ...north(100), accuracyM: 10 } });
    expect(near.offSite).toBeUndefined();
  });
});

const ADDRESS_LOCKED = "The business address can't be changed after the vendor is registered";
const PIN_LOCKED = "The pin is set with CI Location in the app";

describe("live-view AC8 updateVendor refuses an address or pin change", () => {
  it.each([
    ["a different address", null, { businessAddress: "Elsewhere 9" }, "businessAddress", ADDRESS_LOCKED],
    ["a moved pin", PIN, { businessLocation: "10.300000,123.900000" }, "businessLocation", PIN_LOCKED],
    ["an added pin", null, { businessLocation: PIN }, "businessLocation", PIN_LOCKED],
    ["a removed pin", PIN, { businessLocation: null }, "businessLocation", PIN_LOCKED],
  ] as const)("%s → invalid-argument with the field error; nothing written", async (_label, seeded, patch, field, message) => {
    const v = await issue();
    if (seeded) await seedPortalPin(v.id, seeded);
    const before = await vendorDoc(v.id);
    const error = await failure(officer.call("updateVendor", { vendorId: v.id, patch: { ...patch, businessType: "Fruit" } }));
    expect(error.code).toBe("invalid-argument");
    expect(error.details).toEqual({ fieldErrors: { [field]: message } });
    const after = await vendorDoc(v.id);
    expect(after).toEqual(before);
    for (const key of ["businessAddress", "businessLocation", "locationVerification", "updatedAt", "businessType"]) {
      expect(after[key]).toEqual(before[key]);
    }
  });

  it("a verified vendor: moving the pin is refused and the verification stays", async () => {
    const v = await issue();
    await save(inspector, v.qrToken);
    const before = await vendorDoc(v.id);
    const error = await failure(officer.call("updateVendor", { vendorId: v.id, patch: { businessLocation: "10.300000,123.900000" } }));
    expect(error).toMatchObject({ code: "invalid-argument", details: { fieldErrors: { businessLocation: PIN_LOCKED } } });
    expect(await vendorDoc(v.id)).toEqual(before);
    expect(await history(v.id)).toHaveLength(1);
  });
});

describe("live-view AC9 saving another field keeps the on-site verification", () => {
  it("address and pin left out, or repeated with their stored values, succeed without touching the location", async () => {
    const v = await issue();
    await save(inspector, v.qrToken);
    const verified = await vendorDoc(v.id);
    const omitted = await officer.call<VendorDto>("updateVendor", { vendorId: v.id, patch: { businessType: "Fruit" } });
    expect(omitted.businessLocation).toBe(PIN);
    expect(omitted.locationVerification).toMatchObject({ byName: "Test ciinspector1", accuracyM: 12, hasPhoto: true });
    // An older portal build sends every field: the stored values (also written differently) pass.
    const repeated = await officer.call<VendorDto>("updateVendor", {
      vendorId: v.id,
      patch: { businessType: "Vegetables", businessAddress: ` ${String(verified.businessAddress)}  `, businessLocation: "10.2934, 123.9012" },
    });
    expect(repeated.locationVerification).not.toHaveProperty("photoPath");
    const after = await vendorDoc(v.id);
    expect(after.businessType).toBe("Vegetables");
    expect(after.businessLocation).toBe(verified.businessLocation);
    expect(after.businessAddress).toBe(verified.businessAddress);
    expect(after.locationVerification).toEqual(verified.locationVerification);
    expect(await history(v.id)).toHaveLength(1);
    expect(await inspector.call<CiLocation>("getVendorLocation", { token: v.qrToken })).toMatchObject({ source: "on-site" });
  });
});

describe("live-view AC10 an imported vendor with an empty address can be saved", () => {
  it("saves a new businessType with the address left out", async () => {
    const result = await officer.call<{ created: VendorDto[] }>("importVendors", {
      sourceName: "blank-address.xlsx",
      associations: [TEST_ASSOCIATION],
      rows: [importRow(1, { businessAddress: "" })],
    });
    const [v] = result.created;
    expect((await vendorDoc(v.id)).businessAddress).toBe("");
    const saved = await officer.call<VendorDto & { businessType: string; businessAddress: string }>("updateVendor", {
      vendorId: v.id,
      patch: { businessType: "Fruit" },
    });
    expect(saved).toMatchObject({ businessType: "Fruit", businessAddress: "" });
    // Sending the stored blank address back (older clients) passes too.
    await expect(officer.call("updateVendor", { vendorId: v.id, patch: { businessType: "Fish", businessAddress: "" } })).resolves.toBeTruthy();
  });
});

describe("AC32 getVendorLocationPhoto", () => {
  async function size(dataUri: string): Promise<{ width?: number; height?: number; format?: string }> {
    expect(dataUri.startsWith("data:image/jpeg;base64,")).toBe(true);
    return sharp(Buffer.from(dataUri.split(",")[1], "base64")).metadata();
  }

  it("thumb ≤ 240 px and full ≤ 1600 px for officers; null without verification; inspectors refused", async () => {
    const v = await issue();
    expect(await officer.call("getVendorLocationPhoto", { vendorId: v.id, variant: "thumb" })).toEqual({ photo: null });
    await save(inspector, v.qrToken);
    const thumb = await officer.call<{ photo: string }>("getVendorLocationPhoto", { vendorId: v.id, variant: "thumb" });
    const t = await size(thumb.photo);
    expect(t.format).toBe("jpeg");
    expect(Math.max(t.width ?? 0, t.height ?? 0)).toBeLessThanOrEqual(240);
    const full = await officer.call<{ photo: string }>("getVendorLocationPhoto", { vendorId: v.id, variant: "full" });
    const f = await size(full.photo);
    expect(Math.max(f.width ?? 0, f.height ?? 0)).toBeLessThanOrEqual(1600);
    expect(Math.max(f.width ?? 0, f.height ?? 0)).toBeGreaterThan(240);
    expect((await failure(inspector.call("getVendorLocationPhoto", { vendorId: v.id, variant: "thumb" }))).code).toBe("permission-denied");
    expect((await failure(anon.call("getVendorLocationPhoto", { vendorId: v.id, variant: "thumb" }))).code).toBe("unauthenticated");
  });
});

/**
 * Addendum B5/B6 [E]: `npm run test:emulator` starts the functions with CITYPASS_REVERSE_GEOCODE=fake,
 * so the lookup is the offline fake (never Nominatim).
 */
describe("Addendum B address lookup on CI save", () => {
  it("B5: the looked-up address replaces businessAddress; addressSource lookup; history keeps the old address", async () => {
    const v = await issue();
    const before = String((await vendorDoc(v.id)).businessAddress);
    expect(before).not.toBe(FAKE_GEOCODER_ADDRESS);
    const result = await save(inspector, v.qrToken);
    expect(JSON.stringify(result)).not.toContain(FAKE_GEOCODER_ADDRESS);
    const doc = await vendorDoc(v.id);
    expect(doc.businessAddress).toBe(FAKE_GEOCODER_ADDRESS);
    expect(doc.businessLocation).toBe(PIN);
    expect(doc.locationVerification).toMatchObject({ method: "on-site", addressSource: "lookup" });
    const entries = await history(v.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ previous: null, next: PIN, previousAddress: before });
  });

  it("B6: no usable address → the location saves, the address is unchanged, addressSource kept", async () => {
    const v = await issue();
    const before = String((await vendorDoc(v.id)).businessAddress);
    await expect(save(inspector, v.qrToken, FAKE_GEOCODER_NO_ADDRESS_POINT)).resolves.toMatchObject({ source: "on-site" });
    const doc = await vendorDoc(v.id);
    expect(doc.businessAddress).toBe(before);
    expect(doc.businessLocation).toBe("10.312345,123.898765");
    expect(doc.locationVerification).toMatchObject({ addressSource: "kept" });
    expect((await history(v.id))[0]).toMatchObject({ previousAddress: before });
  });
});

/** ci-pending-status AC3, AC4 [E]: `verifyPass` carries `locationVerified` (D1, D3). Synthetic data only. */
describe("ci-pending-status verifyPass locationVerified", () => {
  type Verified = { status: string; scanId: string; locationVerified?: boolean; offSite?: unknown } & Record<string, unknown>;
  const verify = (token: string, extra: Record<string, unknown> = {}) => inspector.call<Verified>("verifyPass", { token, ...extra });

  it("AC3: an issued vendor without a pin is valid and unverified; after setVerifiedLocation it is verified", async () => {
    const v = await issue();
    expect(await verify(v.qrToken)).toMatchObject({ status: "valid", locationVerified: false });
    await save(inspector, v.qrToken);
    expect(await verify(v.qrToken)).toMatchObject({ status: "valid", locationVerified: true });
  });

  it("AC3: an expired vendor carries the flag", async () => {
    const v = await issue(1, { expiryDate: yesterday() });
    expect(await verify(v.qrToken)).toMatchObject({ status: "expired", locationVerified: false });
    await save(inspector, v.qrToken);
    expect(await verify(v.qrToken)).toMatchObject({ status: "expired", locationVerified: true });
  });

  it("AC3: a portal pin without a verification is unverified, and a scan 400 m away is still off-site", async () => {
    const v = await issue();
    await seedPortalPin(v.id);
    const far = await verify(v.qrToken, { scanLocation: { ...north(400), accuracyM: 10 } });
    expect(far).toMatchObject({ status: "valid", locationVerified: false, offSite: { limitM: 300 } });
  });

  it("AC3: a QR without a vendor has no locationVerified key", async () => {
    const unknown = signQrToken(loadSigningKey(devPrivateKeyPem()), { id: "CEB-VND-2026-7778", exp: "2030-01-01" });
    const result = await verify(unknown);
    expect(result.status).toBe("not-registered");
    expect(result).not.toHaveProperty("locationVerified");
    const tampered = await verify("CP1.not.a-token");
    expect(tampered.status).toBe("tampered");
    expect(tampered).not.toHaveProperty("locationVerified");
  });

  it("AC4: no pin, coordinates, verifier or verification in the response; the scan doc has no flag", async () => {
    const v = await issue();
    await save(inspector, v.qrToken);
    const result = await verify(v.qrToken, { scanLocation: { ...north(100), accuracyM: 10 } });
    expect(result.locationVerified).toBe(true);
    const json = JSON.stringify(result);
    // The summary's own `photoPath` is the vendor portrait (unchanged); the store photo must never appear.
    for (const needle of ["businessLocation", "\"lat\"", "\"lng\"", "byName", PHOTO_PREFIX, "locationVerification", "10.2934"]) {
      expect(json).not.toContain(needle);
    }
    const scan = (await adminDb().doc(`scans/${result.scanId}`).get()).data() as Record<string, unknown>;
    expect(scan).toBeDefined();
    expect(scan).not.toHaveProperty("locationVerified");
  });
});
