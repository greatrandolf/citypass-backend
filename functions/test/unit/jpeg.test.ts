/** lib/jpeg.ts: strict base64 JPEG decoding (Street Sweepers v2 AC-27 photo rules). */
import { describe, expect, it } from "vitest";
import { decodeJpegBase64, maxBase64Length } from "../../src/lib/jpeg.js";

const MAX = 2 * 1024 * 1024;
const jpeg = (size: number) => {
  const b = Buffer.alloc(size);
  b.set([0xff, 0xd8, 0xff]);
  return b;
};

describe("decodeJpegBase64", () => {
  it("accepts a small JPEG and one of exactly the limit", () => {
    expect(decodeJpegBase64(jpeg(16).toString("base64"), MAX)?.length).toBe(16);
    expect(decodeJpegBase64(jpeg(MAX).toString("base64"), MAX)?.length).toBe(MAX);
  });

  it("rejects PNG bytes, bad base64, empty and over-size data", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
    expect(decodeJpegBase64(png, MAX)).toBeNull();
    expect(decodeJpegBase64("not base64!", MAX)).toBeNull();
    expect(decodeJpegBase64("abc", MAX)).toBeNull();
    expect(decodeJpegBase64("", MAX)).toBeNull();
    expect(decodeJpegBase64(jpeg(MAX + 1).toString("base64"), MAX)).toBeNull();
  });

  it("checks the text length before decoding", () => {
    expect(maxBase64Length(MAX)).toBe(Math.ceil(MAX / 3) * 4);
    expect(decodeJpegBase64("A".repeat(maxBase64Length(MAX) + 4), MAX)).toBeNull();
  });
});
