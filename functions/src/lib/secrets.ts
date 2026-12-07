/** Firebase secret + key-ring access for QR signing. */
import { defineSecret } from "firebase-functions/params";
import { HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { buildKeyRing, loadSigningKey, splitPemBlocks, type QrKeyRing, type QrSigningKey } from "./qr-token.js";

/** Ed25519 private key, PKCS8 PEM. Emulators read it from `functions/.secret.local` (`npm run qr:keygen`). */
export const QR_SIGNING_PRIVATE_KEY = defineSecret("QR_SIGNING_PRIVATE_KEY");

let cached: { raw: string; key: QrSigningKey; ring: QrKeyRing } | null = null;

function load(): { key: QrSigningKey; ring: QrKeyRing } {
  const raw = QR_SIGNING_PRIVATE_KEY.value();
  if (cached && cached.raw === raw) return cached;
  try {
    const key = loadSigningKey(raw);
    // Public keys of rotated-out signing keys, so older tokens still verify (see README "Key rotation").
    const ring = buildKeyRing(key, splitPemBlocks(process.env.QR_RETIRED_PUBLIC_KEYS));
    cached = { raw, key, ring };
    return cached;
  } catch (error) {
    logger.error("QR signing key is missing or invalid", { error: String(error) });
    throw new HttpsError("internal", "QR signing is not configured.");
  }
}

export function signingKey(): QrSigningKey {
  return load().key;
}

export function keyRing(): QrKeyRing {
  return load().ring;
}
