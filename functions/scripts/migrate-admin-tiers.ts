/**
 * Amendment A migration: legacy CLI admins become Super Admins, and Super Admins get any role they
 * are missing. Idempotent; DRY RUN by default (prints the plan, writes nothing). Never takes a
 * password.
 *
 *   npm run migrate-admin-tiers -- [--apply] [--project <id>] [--live]
 *
 * Passes:
 * - Promote: `officers` docs whose roles contain `admin` but not `superAdmin`, and that have NO
 *   `adminGrantedBy`. Before the tiers, `admin` could only come from the CLI, and every grant since
 *   stamps `adminGrantedBy`, so this is exactly the legacy CLI admins. Admins made later are never
 *   promoted by a rerun.
 * - Re-expand (always): docs with `superAdmin` that lack any role in ACCOUNT_ROLES. Run this again
 *   whenever a new role is added to ACCOUNT_ROLES.
 *
 * `--apply` writes, per candidate: doc `roles = ACCOUNT_ROLES` (via `expandRoles`),
 * `adminGrantedBy: 'migration'`, `adminGrantedAt`, `updatedAt`; and, for ACTIVE accounts only, the
 * claims via `claimsForAccount` (unrelated claims kept). Deactivated accounts get the doc change
 * only; their claims stay empty until a reactivation re-applies them. Users must sign out and in
 * again (or refresh the ID token) to pick up the new claims.
 *
 * Emulators: set FIRESTORE_EMULATOR_HOST and FIREBASE_AUTH_EMULATOR_HOST (both required together).
 * Live project: uses Application Default Credentials and requires --live.
 */
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { ACCOUNT_ROLES, claimsForAccount, expandRoles, normalizeRoles, type AccountRole } from "../src/lib/roles";
import { parseArgs, stringArg } from "./lib/args";
import { resolveProjectId, usingEmulators } from "./lib/project";

type Candidate = {
  uid: string;
  email: string;
  active: boolean;
  pass: "promote" | "re-expand";
  current: AccountRole[];
  planned: AccountRole[];
};

const ALL_ROLES = expandRoles(["superAdmin"]);

/** The migration plan for one `officers` doc, or null when nothing changes. Pure. */
export function planFor(uid: string, data: Record<string, unknown>): Candidate | null {
  const current = normalizeRoles(Array.isArray(data.roles) ? data.roles : []);
  const base = {
    uid,
    email: typeof data.email === "string" ? data.email : "",
    active: data.active === true,
    current,
    planned: ALL_ROLES,
  };
  if (current.includes("superAdmin")) {
    const missing = ACCOUNT_ROLES.some((role) => !current.includes(role));
    return missing ? { ...base, pass: "re-expand" } : null;
  }
  if (current.includes("admin") && data.adminGrantedBy === undefined) return { ...base, pass: "promote" };
  return null;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if ("password" in args) throw new Error("This script never takes a password.");
  const unknown = Object.keys(args).filter((k) => !["apply", "project", "live"].includes(k));
  if (unknown.length > 0) throw new Error(`Unknown option: --${unknown[0]}`);
  const apply = args.apply === true;

  const emu = usingEmulators();
  if (emu.firestore !== emu.auth) {
    throw new Error("Set both FIRESTORE_EMULATOR_HOST and FIREBASE_AUTH_EMULATOR_HOST, or neither.");
  }
  const projectId = resolveProjectId(stringArg(args, "project"));
  if (!emu.firestore && !args.live) {
    throw new Error(`Not using emulators. To change the LIVE project "${projectId}", re-run with --live.`);
  }
  const target = `${emu.firestore ? "emulators" : "LIVE"} project ${projectId}`;

  initializeApp({ projectId });
  const auth = getAuth();
  const db = getFirestore();

  const snap = await db.collection("officers").get();
  const candidates = snap.docs.map((d) => planFor(d.id, d.data())).filter((c): c is Candidate => c !== null);

  console.log(`${apply ? "APPLY" : "DRY RUN"} on ${target}: ${candidates.length} account(s) to update.`);
  for (const c of candidates) {
    console.log(
      `  [${c.pass}] ${c.uid} ${c.email || "(no email)"}${c.active ? "" : " (deactivated: doc only)"}\n` +
        `      roles: [${c.current.join(", ")}] -> [${c.planned.join(", ")}]`,
    );
  }
  if (!apply) {
    if (candidates.length > 0) console.log("Nothing was written. Re-run with --apply to write these changes.");
    return;
  }

  let updated = 0;
  for (const c of candidates) {
    await db.collection("officers").doc(c.uid).update({
      roles: c.planned,
      adminGrantedBy: "migration",
      adminGrantedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    if (c.active) {
      const user = await auth.getUser(c.uid).catch((error: { code?: string }) => {
        if (error.code === "auth/user-not-found") return null;
        throw error;
      });
      if (user) await auth.setCustomUserClaims(c.uid, claimsForAccount(c.planned, user.customClaims ?? {}));
      else console.warn(`  ${c.uid}: no Auth user; updated the doc only.`);
    }
    updated++;
  }
  console.log(
    `Updated ${updated} account(s). Signed-in users must sign out and in again (or refresh the ID token) ` +
      "to pick up the new claims.",
  );
}

// Run only as a script (the plan function is importable without side effects).
if (typeof require !== "undefined" && require.main === module) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
