/** Project ID resolution and emulator detection for the admin scripts. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const FIREBASERC = resolve(__dirname, "../../../.firebaserc");

export function resolveProjectId(explicit?: string): string {
  if (explicit) return explicit;
  const fromEnv = process.env.GCLOUD_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT;
  if (fromEnv) return fromEnv;
  const rc = JSON.parse(readFileSync(FIREBASERC, "utf8")) as { projects?: { default?: string } };
  const id = rc.projects?.default;
  if (!id) throw new Error("No project ID: pass --project or set .firebaserc default");
  return id;
}

export function usingEmulators(): { firestore: boolean; auth: boolean } {
  return {
    firestore: Boolean(process.env.FIRESTORE_EMULATOR_HOST),
    auth: Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST),
  };
}
