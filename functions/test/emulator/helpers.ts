/** Shared setup for emulator tests. Requires `firebase emulators:exec` (see npm run test:emulator). */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { deleteApp as deleteAdminApp, initializeApp as initializeAdminApp, type App } from "firebase-admin/app";
import { getAuth as getAdminAuth } from "firebase-admin/auth";
import { FieldValue, getFirestore as getAdminFirestore } from "firebase-admin/firestore";
import { getStorage as getAdminStorage } from "firebase-admin/storage";
import { deleteApp, initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, getAuth, signInWithCustomToken, signInWithEmailAndPassword, type Auth } from "firebase/auth";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import { ACCOUNT_ROLES } from "../../src/lib/roles.js";

export const REGION = "asia-southeast1";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Run emulator tests with \`npm run test:emulator\`.`);
  return value;
}

export const PROJECT_ID = process.env.GCLOUD_PROJECT ?? required("GCLOUD_PROJECT");
// Tests clear Firestore and Auth: refuse to run against anything but a demo project.
if (!PROJECT_ID.startsWith("demo-")) throw new Error(`Emulator tests only run against demo-* projects (got ${PROJECT_ID}).`);
export const FIRESTORE_HOST = required("FIRESTORE_EMULATOR_HOST");
export const AUTH_HOST = required("FIREBASE_AUTH_EMULATOR_HOST");
export const STORAGE_HOST = required("FIREBASE_STORAGE_EMULATOR_HOST");
/**
 * Set by `npm run test:emulator` (the offset ports in `firebase.test.json`). Required, with no
 * default, so tests never reach the dev emulators on the standard ports.
 */
export const FUNCTIONS_HOST = required("CITYPASS_TEST_FUNCTIONS_HOST");
export const BUCKET = `${PROJECT_ID}.appspot.com`;

export const ROOT = resolve(__dirname, "../..");

let adminApp: App | null = null;
export function admin(): App {
  adminApp ??= initializeAdminApp({ projectId: PROJECT_ID, storageBucket: BUCKET }, `admin-${Date.now()}`);
  return adminApp;
}
export const adminDb = () => getAdminFirestore(admin());
export const adminAuth = () => getAdminAuth(admin());
export const adminBucket = () => getAdminStorage(admin()).bucket(BUCKET);

export async function closeAdmin(): Promise<void> {
  if (adminApp) await deleteAdminApp(adminApp);
  adminApp = null;
}

export async function clearFirestore(): Promise<void> {
  const res = await fetch(
    `http://${FIRESTORE_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: "DELETE" },
  );
  if (!res.ok) throw new Error(`clearFirestore failed: ${res.status}`);
}

export async function clearAuth(): Promise<void> {
  const res = await fetch(`http://${AUTH_HOST}/emulator/v1/projects/${PROJECT_ID}/accounts`, { method: "DELETE" });
  if (!res.ok) throw new Error(`clearAuth failed: ${res.status}`);
}

export type Claims = {
  officer?: boolean;
  inspector?: boolean;
  streetSweeper?: boolean;
  ccto?: boolean;
  admin?: boolean;
  superAdmin?: boolean;
  /** Any unrelated claim (kept by the account callables). */
  [key: string]: unknown;
};

export type OfficerDocOptions = { active: boolean; roles?: string[] };

/**
 * Creates a password-less emulator user with claims and (optionally) an officers/{uid} doc. The
 * doc gets `roles` only when given (older fixtures have none: claims-only authorization).
 */
export async function createUser(uid: string, claims: Claims, officerDoc: OfficerDocOptions | null): Promise<void> {
  await adminAuth().createUser({ uid, email: `${uid}@example.test`, displayName: `Test ${uid}` });
  if (Object.keys(claims).length > 0) await adminAuth().setCustomUserClaims(uid, claims);
  if (officerDoc) {
    await adminDb()
      .collection("officers")
      .doc(uid)
      .set({
        name: `Test ${uid}`,
        email: `${uid}@example.test`,
        desk: "Market Admin Desk",
        deskPrinter: "Fargo DTC1250e",
        active: officerDoc.active,
        ...(officerDoc.roles ? { roles: officerDoc.roles } : {}),
        createdAt: FieldValue.serverTimestamp(),
      });
  }
}

/** Every staff role (what an expanded Super Admin holds, Amendment A). */
export const ALL_ROLES: string[] = [...ACCOUNT_ROLES];

/** Claims with every role in `roles` set to true. */
export function claimsOf(roles: readonly string[], extra: Claims = {}): Claims {
  return { ...extra, ...Object.fromEntries(roles.map((r) => [r, true])) };
}

/** An active account with `roles` in both its claims and its officers doc. */
export function createStaff(uid: string, roles: readonly string[], extra: Claims = {}): Promise<void> {
  return createUser(uid, claimsOf(roles, extra), { active: true, roles: [...roles] });
}

/** An expanded Super Admin: every role in ACCOUNT_ROLES in its claims and doc. */
export function expandedSuperAdmin(uid: string): Promise<void> {
  return createStaff(uid, ALL_ROLES);
}

/** `tokensValidAfterTime` in ms; 0 when the emulator has not set it yet (never revoked). */
export function validAfter(user: { tokensValidAfterTime?: string }): number {
  return user.tokensValidAfterTime ? Date.parse(user.tokensValidAfterTime) : 0;
}

export type Client = {
  app: FirebaseApp;
  call<Res = unknown>(name: string, data?: unknown): Promise<Res>;
};

let clientCount = 0;

export type SignIn = { kind: "uid"; uid: string } | { kind: "custom-token"; token: string } | { kind: "password"; email: string; password: string };

/** A client SDK app connected to the emulators and signed in as described (or anonymous). */
export async function clientWith(signIn: SignIn | null): Promise<Client & { auth: Auth }> {
  const app = initializeApp({ projectId: PROJECT_ID, apiKey: "demo-api-key" }, `client-${clientCount++}`);
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${AUTH_HOST}`, { disableWarnings: true });
  const functions = getFunctions(app, REGION);
  const [host, port] = FUNCTIONS_HOST.split(":");
  connectFunctionsEmulator(functions, host, Number(port));
  if (signIn?.kind === "uid") await signInWithCustomToken(auth, await adminAuth().createCustomToken(signIn.uid));
  if (signIn?.kind === "custom-token") await signInWithCustomToken(auth, signIn.token);
  if (signIn?.kind === "password") await signInWithEmailAndPassword(auth, signIn.email, signIn.password);
  return {
    app,
    auth,
    async call<Res>(name: string, data?: unknown) {
      const result = await httpsCallable<unknown, Res>(functions, name, { timeout: 60_000 })(data ?? null);
      return result.data;
    },
  };
}

/** A client SDK app, signed in as `uid` via an (emulator, unsigned) custom token — no passwords. */
export function clientFor(uid: string | null): Promise<Client> {
  return clientWith(uid ? { kind: "uid", uid } : null);
}

/** Code and details of a failed callable (`{ code: "ok" }` when it succeeded). */
export async function failure(p: Promise<unknown>): Promise<{ code: string; message?: string; details?: Record<string, unknown> }> {
  try {
    await p;
  } catch (error) {
    const e = error as { code?: string; message?: string; details?: Record<string, unknown> };
    // The client SDK appends the HTTP status to callable messages, e.g. "… [400]".
    const message = e.message?.replace(/ \[\d{3}\]$/, "");
    return { code: String(e.code).replace(/^functions\//, ""), message, details: e.details };
  }
  return { code: "ok" };
}

export async function closeClients(clients: Client[]): Promise<void> {
  await Promise.all(clients.map((c) => deleteApp(c.app)));
}

export async function errorCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    // Client SDK codes look like "functions/permission-denied".
    return String((error as { code?: string }).code).replace(/^functions\//, "");
  }
  return "ok";
}

/** The dev signing key the Functions emulator uses (functions/.secret.local). */
export function devPrivateKeyPem(): string {
  const text = readFileSync(resolve(ROOT, ".secret.local"), "utf8");
  const match = /^QR_SIGNING_PRIVATE_KEY="(.*)"$/m.exec(text);
  if (!match) throw new Error("QR_SIGNING_PRIVATE_KEY missing from .secret.local (run npm run qr:keygen)");
  return match[1].replace(/\\n/g, "\n");
}

/** Synthetic association used by the emulator tests. */
export const TEST_ASSOCIATION = { code: "TVA", name: "TEST VENDORS ASSOCIATION" } as const;
export const OTHER_ASSOCIATION = { code: "SVA", name: "SAMPLE VENDORS ASSOCIATION" } as const;

/** Writes `associations/{code}` directly (what an import would have created). */
export async function createAssociation(a: { code: string; name: string }): Promise<void> {
  await adminDb().collection("associations").doc(a.code).set({ ...a, createdAt: FieldValue.serverTimestamp() });
}

function testName(n: number): string {
  return `Test Vendor ${String.fromCharCode(65 + (n % 26))}${String.fromCharCode(65 + Math.floor(n / 26))}`;
}

/** A valid `issueVendor` input (synthetic) whose expiry is ~1 year ahead. */
export function vendorInput(n: number, patch: Record<string, unknown> = {}) {
  const exp = new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10);
  return {
    fullName: testName(n),
    associationCode: TEST_ASSOCIATION.code,
    businessType: "Dry goods",
    businessAddress: `Test Street ${n}`,
    contactNumber: "0917 000 5001",
    sex: "F",
    birthDate: null,
    civilStatus: null,
    birthPlace: null,
    residentialAddress: null,
    registeredBarangay: null,
    expiryDate: exp,
    photoUri: null,
    ...patch,
  };
}

/** A spreadsheet row for `importVendors` (synthetic). */
export function importRow(n: number, patch: Record<string, unknown> = {}) {
  return {
    sheet: "Sheet1",
    row: n + 3,
    associationCode: TEST_ASSOCIATION.code,
    fullName: testName(n).toUpperCase(),
    businessType: "DRY GOODS",
    businessAddress: "TEST STREET",
    contactNumber: "0917-000-5001",
    sex: "F",
    birthDate: "1980-01-31",
    civilStatus: "SINGLE",
    birthPlace: "TEST TOWN",
    residentialAddress: "TEST ROAD",
    registeredBarangay: "TEST BARANGAY",
    ...patch,
  };
}
