/**
 * Guard for the dev-only Street Sweepers scripts (seed, dev check-in): they may only ever talk to
 * Firebase emulators on this machine. The emulators run under the real project ID, so the guard is
 * what keeps a mistyped or missing host from reaching production. Call it BEFORE importing or
 * initializing the Admin SDK.
 */

export type EmulatorService = "firestore" | "auth" | "storage";

export const EMULATOR_ENV: Record<EmulatorService, string> = {
  firestore: "FIRESTORE_EMULATOR_HOST",
  auth: "FIREBASE_AUTH_EMULATOR_HOST",
  storage: "FIREBASE_STORAGE_EMULATOR_HOST",
};

/** The only host accepted. `localhost`, `0.0.0.0` and every other address are refused. */
export const LOCAL_HOST = "127.0.0.1";

/** Throws unless `value` is exactly `127.0.0.1:<port>`; `name` is used in the message. */
export function assertLocalHostPort(name: string, value: string | undefined): { host: string; port: number } {
  if (!value) throw new Error(`${name} is not set. Start the emulators and set ${name}=${LOCAL_HOST}:<port>.`);
  const match = /^([^:]+):(\d{1,5})$/.exec(value.trim());
  const port = match ? Number(match[2]) : Number.NaN;
  if (!match || match[1] !== LOCAL_HOST || port < 1 || port > 65_535) {
    throw new Error(`${name} must be ${LOCAL_HOST}:<port> (got "${value}"). This script only runs against local emulators.`);
  }
  return { host: LOCAL_HOST, port };
}

/** Checks every required `*_EMULATOR_HOST` variable; throws naming the first bad one. */
export function assertLocalEmulators(env: NodeJS.ProcessEnv, required: readonly EmulatorService[]): void {
  for (const service of required) assertLocalHostPort(EMULATOR_ENV[service], env[EMULATOR_ENV[service]]);
}
