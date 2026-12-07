/**
 * Generates a DEV Ed25519 keypair for QR signing in the emulators.
 *   - private key (PKCS8 PEM) -> functions/.secret.local as QR_SIGNING_PRIVATE_KEY (git-ignored)
 *   - public key (SPKI PEM)   -> functions/qr-public-key.dev.pem (safe to share with the scanner app)
 *
 * Usage: npm run qr:keygen [-- --force] [-- --if-missing]
 * Production keys are NOT made here: see README "QR signing keys".
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { parseArgs } from "./lib/args";
import { DEV_PUBLIC_KEY, readSecretLocal, SECRET_LOCAL, SIGNING_SECRET, writeSecretLocal } from "./lib/secret-local";
import { keyIdFor } from "../src/lib/qr-token";

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const entries = readSecretLocal();
  const existing = entries.get(SIGNING_SECRET);

  if (existing && !args.force) {
    const publicKey = createPublicKey(createPrivateKey(existing));
    const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
    writeFileSync(DEV_PUBLIC_KEY, pem);
    if (args["if-missing"]) {
      console.log(`QR dev key already present (kid ${keyIdFor(publicKey)}); public key refreshed at ${DEV_PUBLIC_KEY}`);
      return;
    }
    console.error(`${SIGNING_SECRET} already exists in ${SECRET_LOCAL}. Use --force to replace it.`);
    process.exitCode = 1;
    return;
  }

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  entries.set(SIGNING_SECRET, privateKey.export({ type: "pkcs8", format: "pem" }).toString().trim());
  writeSecretLocal(entries);
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  writeFileSync(DEV_PUBLIC_KEY, pem);
  console.log(`Wrote ${SIGNING_SECRET} to ${SECRET_LOCAL} (git-ignored; do not commit).`);
  console.log(`Public key (kid ${keyIdFor(publicKey)}) written to ${DEV_PUBLIC_KEY}:\n\n${pem}`);
}

main();
