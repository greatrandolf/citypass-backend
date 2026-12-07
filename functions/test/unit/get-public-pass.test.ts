/** getPublicPass (qr-public-page AC8–AC11): the public page's data. Synthetic data only. */
import { generateKeyPairSync } from "node:crypto";
import * as logger from "firebase-functions/logger";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildKeyRing, loadSigningKey, MAX_TOKEN_LENGTH, signQrToken } from "../../src/lib/qr-token.js";
import type { VendorDoc } from "../../src/lib/types.js";
import {
  getPublicPass,
  loadPublicPhoto,
  PUBLIC_PASS_NOT_FOUND_MESSAGE,
  PUBLIC_PHOTO_MAX_PX,
  publicPassFor,
  toPublicPhoto,
} from "../../src/vendors/get-public-pass.js";
import { verifyPass } from "../../src/vendors/verify-pass.js";

vi.mock("firebase-functions/logger", () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn() }));
afterEach(() => vi.clearAllMocks());

const now = new Date("2026-11-25T03:00:00Z");
const newKey = () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  return loadSigningKey(privateKey.export({ type: "pkcs8", format: "pem" }).toString());
};
const key = newKey();
const ring = buildKeyRing(key);
const id = "CEB-VND-2026-0418";
const photoPath = `vendor-photos/${id}/photo.jpg`;

function vendor(patch: Partial<VendorDoc> = {}): VendorDoc {
  const expiryDate = patch.expiryDate ?? "2027-11-24";
  return {
    id,
    fullName: "VENDOR, TEST A",
    associationName: "TEST VENDORS ASSOCIATION",
    businessType: "DRY GOODS",
    // Private details that must never be returned.
    businessAddress: "TEST STREET",
    contactNumber: "09170005001",
    birthDate: "1980-01-31",
    residentialAddress: "TEST ROAD",
    emergencyContactName: "CONTACTA, TESTO",
    photoPath: null,
    status: "active",
    expiryDate,
    qrToken: signQrToken(key, { id, exp: expiryDate }, now),
    ...patch,
  } as VendorDoc;
}

function open(data: unknown, doc: VendorDoc | null, photo?: Buffer) {
  const loadVendor = vi.fn(async () => doc);
  const downloadPhoto = vi.fn(async () => {
    if (!photo) throw new Error("No such object");
    return photo;
  });
  return { loadVendor, downloadPhoto, result: publicPassFor(data, { ring, loadVendor, downloadPhoto }, now) };
}

const decode = (dataUri: string | null) => {
  expect(dataUri).toMatch(/^data:image\/jpeg;base64,/);
  return Buffer.from((dataUri ?? "").split(",")[1], "base64");
};

/** A phone photo held sideways: left half red, right half blue, tagged "rotate 90° clockwise", with a GPS position. */
async function phonePhoto(width = 1200, height = 800): Promise<Buffer> {
  const half = { create: { width: width / 2, height, channels: 3 as const, background: "#ff0000" } };
  return sharp({ create: { width, height, channels: 3, background: "#0000ff" } })
    .composite([{ input: half, left: 0, top: 0 }])
    .withExif({
      IFD0: { Make: "TestPhone" },
      IFD3: { GPSLatitudeRef: "N", GPSLatitude: "10/1 18/1 0/1", GPSLongitudeRef: "E", GPSLongitude: "123/1 54/1 0/1" },
    })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();
}

describe("publicPassFor", () => {
  it("returns exactly the seven public fields (AC8)", async () => {
    const v = vendor();
    expect(await open({ token: v.qrToken }, v).result).toEqual({
      id,
      fullName: "VENDOR, TEST A",
      associationName: "TEST VENDORS ASSOCIATION",
      businessType: "DRY GOODS",
      expiryDate: "2027-11-24",
      status: "valid",
      photo: null,
    });
  });

  it.each([
    ["valid on the expiry day itself (Asia/Manila)", { expiryDate: "2026-11-25" }, "valid"],
    ["expired the day after", { expiryDate: "2026-11-24" }, "expired"],
    ["revoked", { status: "revoked" as const }, "revoked"],
  ])("status: %s", async (_label, patch, status) => {
    const v = vendor(patch);
    expect((await open({ token: v.qrToken }, v).result).status).toBe(status);
  });

  const good = vendor().qrToken ?? "";
  const noRead: [string, unknown][] = [
    ["no data", null],
    ["missing token", {}],
    ["non-text token", { token: 42 }],
    ["array token", { token: [good] }],
    ["empty token", { token: "" }],
    ["over-long token", { token: `CP1.${"a".repeat(MAX_TOKEN_LENGTH)}.b` }],
    ["a full link", { token: `https://example.test/v#${good}` }],
    ["tampered payload", { token: good.replace(/^CP1\../, "CP1.f") }],
    ["signed with another key", { token: signQrToken(newKey(), { id, exp: "2027-11-24" }, now) }],
  ];
  it.each(noRead)("%s: the same not-found, with no Firestore read (AC9)", async (_label, data) => {
    const { result, loadVendor } = open(data, vendor());
    await expect(result).rejects.toMatchObject({ code: "not-found", message: PUBLIC_PASS_NOT_FOUND_MESSAGE });
    expect(loadVendor).not.toHaveBeenCalled();
  });

  it.each([
    ["unknown vendor", null],
    ["replaced token", vendor({ qrToken: signQrToken(key, { id, exp: "2027-11-24" }, now, 2_000_000_000) })],
    ["vendor without a token", vendor({ qrToken: null })],
  ])("%s: the same not-found, and the photo is not read (AC9)", async (_label, doc) => {
    const { result, downloadPhoto } = open({ token: good }, doc && { ...doc, photoPath });
    await expect(result).rejects.toMatchObject({ code: "not-found", message: PUBLIC_PASS_NOT_FOUND_MESSAGE });
    expect(downloadPhoto).not.toHaveBeenCalled();
  });
});

describe("public photo (AC10)", () => {
  it("comes back upright, at most 480 px, as a JPEG with no metadata", async () => {
    const original = await phonePhoto();
    const before = await sharp(original).metadata();
    expect(before.orientation).toBe(6);
    expect(before.exif?.includes(Buffer.from("TestPhone"))).toBe(true);

    const v = vendor({ photoPath });
    const { photo } = await open({ token: v.qrToken }, v, original).result;
    const jpeg = decode(photo);
    const after = await sharp(jpeg).metadata();
    expect(after).toMatchObject({ format: "jpeg", width: 320, height: PUBLIC_PHOTO_MAX_PX });
    expect([after.exif, after.xmp, after.iptc, after.icc, after.orientation]).toEqual(Array(5).fill(undefined));
    expect(jpeg.includes(Buffer.from("Exif"))).toBe(false);
    // Rotated 90° clockwise, the left (red) half is on top.
    const { data, info } = await sharp(jpeg).raw().toBuffer({ resolveWithObject: true });
    const pixel = (x: number, y: number) => [...data.subarray((y * info.width + x) * info.channels).subarray(0, 3)];
    expect(pixel(160, 40)[0]).toBeGreaterThan(200);
    expect(pixel(160, 440)[2]).toBeGreaterThan(200);
  });

  it("does not enlarge a small photo, and puts a transparent PNG on white", async () => {
    const png = await sharp({ create: { width: 100, height: 60, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .png()
      .toBuffer();
    const jpeg = decode(await toPublicPhoto(png));
    expect(await sharp(jpeg).metadata()).toMatchObject({ format: "jpeg", width: 100, height: 60 });
    expect([...(await sharp(jpeg).raw().toBuffer()).subarray(0, 3)]).toEqual([255, 255, 255]);
  });

  it("is null when missing or corrupt, and the pass still opens", async () => {
    const v = vendor({ photoPath });
    expect((await open({ token: v.qrToken }, v).result).photo).toBeNull();
    expect((await open({ token: v.qrToken }, v, Buffer.from([0xff, 0xd8, 0xff])).result).photo).toBeNull();
    // Logged with the vendor ID, never the token (AC11).
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain("CP1.");
  });

  it("never reads a path outside the vendor's own photo folder", async () => {
    const download = vi.fn(async () => Buffer.alloc(0));
    for (const path of [null, "scan-reports/x/y.jpg", "vendor-photos/CEB-VND-2026-0419/photo.jpg"]) {
      expect(await loadPublicPhoto({ id, photoPath: path }, download)).toBeNull();
    }
    expect(download).not.toHaveBeenCalled();
  });
});

describe("limits (AC11)", () => {
  it("apply to getPublicPass only", () => {
    expect(getPublicPass.__endpoint).toMatchObject({ maxInstances: 3, concurrency: 10, availableMemoryMb: 512 });
    expect(verifyPass.__endpoint.maxInstances).not.toBe(3);
    expect(verifyPass.__endpoint.concurrency).not.toBe(10);
    expect(verifyPass.__endpoint.availableMemoryMb).not.toBe(512);
  });
});
