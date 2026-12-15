/**
 * Grants portal (officer), scanner (inspector), scoped Admin (admin) or Super Admin (superAdmin)
 * access to an EXISTING Firebase Auth user by email: merges the custom claim(s) into the user's
 * claims and upserts `officers/{uid}` with `active: true` and the role added to `roles`. Never takes
 * a password — create the user first (Firebase Console, or the Emulator UI at
 * http://127.0.0.1:4000/auth).
 *
 * `--role superAdmin` bootstraps the first Super Admin: every role in ACCOUNT_ROLES is set to true
 * in the claims and the doc (the expansion rule, `expandRoles`). After that, Super Admins grant
 * Admin / Super Admin in the portal. Tier grants (`admin`, `superAdmin`) stamp
 * `adminGrantedBy: 'cli'`; the CLI warns when an Admin ends up with no module role.
 *
 *   npm run grant-officer -- --email someone@example.com [--name "..."] [--desk "..."] [--printer "..."]
 *                            [--role officer|inspector|ciLocation|admin|superAdmin] [--project <id>] [--live]
 *
 * Emulators: set FIRESTORE_EMULATOR_HOST and FIREBASE_AUTH_EMULATOR_HOST (both required together).
 * Live project: uses Application Default Credentials and requires --live.
 */
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { expandRoles, moduleRolesOf, normalizeRoles, TIER_ROLES } from "../src/lib/roles";
import { parseArgs, stringArg } from "./lib/args";
import { resolveProjectId, usingEmulators } from "./lib/project";

const ROLES = ["officer", "inspector", "ciLocation", "admin", "superAdmin"] as const;
type Role = (typeof ROLES)[number];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if ("password" in args) throw new Error("This script never takes a password. Set passwords in the Auth console.");

  const email = stringArg(args, "email")?.trim().toLowerCase();
  if (!email || !EMAIL.test(email)) throw new Error("--email <address> is required");
  const roleArg = args.role === undefined ? "officer" : stringArg(args, "role");
  if (!roleArg || !(ROLES as readonly string[]).includes(roleArg)) {
    throw new Error(`--role must be one of: ${ROLES.join(", ")}`);
  }
  const role = roleArg as Role;

  const emu = usingEmulators();
  if (emu.firestore !== emu.auth) {
    throw new Error("Set both FIRESTORE_EMULATOR_HOST and FIREBASE_AUTH_EMULATOR_HOST, or neither.");
  }
  const projectId = resolveProjectId(stringArg(args, "project"));
  if (!emu.firestore && !args.live) {
    throw new Error(`Not using emulators. To change the LIVE project "${projectId}", re-run with --live.`);
  }

  initializeApp({ projectId });
  const auth = getAuth();
  const db = getFirestore();

  const user = await auth.getUserByEmail(email).catch((error: { code?: string }) => {
    if (error.code === "auth/user-not-found") {
      throw new Error(`No Auth user with email ${email}. Create the user first, then re-run.`);
    }
    throw error;
  });

  // `superAdmin` expands to every role; any other role is just itself.
  const granted = expandRoles([role]);
  const ref = db.collection("officers").doc(user.uid);
  const snap = await ref.get();
  const existing = snap.exists ? snap.data() : undefined;
  const roles = expandRoles([...normalizeRoles(existing?.roles as unknown[] | undefined), ...granted]);
  const isTier = (TIER_ROLES as readonly string[]).includes(role);

  await auth.setCustomUserClaims(user.uid, {
    ...(user.customClaims ?? {}),
    ...Object.fromEntries(granted.map((r) => [r, true])),
  });

  await ref.set(
    {
      name: stringArg(args, "name") ?? existing?.name ?? user.displayName ?? email.split("@")[0],
      email,
      desk: stringArg(args, "desk") ?? existing?.desk ?? "Market Admin Desk",
      deskPrinter: stringArg(args, "printer") ?? existing?.deskPrinter ?? "Fargo DTC1250e",
      active: true,
      roles,
      ...(isTier ? { adminGrantedBy: "cli", adminGrantedAt: FieldValue.serverTimestamp() } : {}),
      ...(snap.exists ? {} : { createdAt: FieldValue.serverTimestamp() }),
    },
    { merge: true },
  );

  if (role === "admin" && !roles.includes("superAdmin") && moduleRolesOf(roles).length === 0) {
    console.warn(
      `Warning: ${email} is an Admin with no module role, so it can manage no accounts. ` +
        "Grant a module (e.g. --role officer), or use --role superAdmin.",
    );
  }
  console.log(
    `Granted ${role} to ${email} (uid ${user.uid}) on ${emu.firestore ? "emulators" : "LIVE"} project ${projectId}. ` +
      "The user must sign out and in again (or refresh the ID token) to pick up the claim.",
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
