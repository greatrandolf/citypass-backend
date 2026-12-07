/**
 * Strict base64 JPEG decoding for photos sent to callables. Same rules as `recordScanAction`'s
 * report photo (copied, not shared, so that callable stays untouched): standard padded base64,
 * 1 byte to `maxBytes` decoded, JPEG magic bytes `FF D8 FF`. The text length is checked before
 * decoding, so the work is bounded. Pure.
 */
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Longest base64 text that can decode to at most `maxBytes`. */
export function maxBase64Length(maxBytes: number): number {
  return Math.ceil(maxBytes / 3) * 4;
}

/** The decoded bytes, or null when `data` is not a JPEG of 1 byte to `maxBytes`. */
export function decodeJpegBase64(data: string, maxBytes: number): Buffer | null {
  if (data.length === 0 || data.length > maxBase64Length(maxBytes) || data.length % 4 !== 0 || !BASE64.test(data)) return null;
  const bytes = Buffer.from(data, "base64");
  if (bytes.length === 0 || bytes.length > maxBytes) return null;
  if (bytes.length < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null;
  return bytes;
}
