/**
 * Seeds the Street Sweepers v2 sample data into the LOCAL Firestore emulator (never production):
 * District 2 with its 16 route corridors, 16 fictional cleaners (`SAMPLE, ALPHA` … `SAMPLE, PAPA`,
 * the last one inactive) and sample assignments starting today (Asia/Manila):
 *   route 1: every day 00:00–24:00 · routes 2–12: Mon–Fri 04:00–08:00 · routes 13–14: Sat–Sun 13:00–16:00
 *   routes 15–16: unassigned
 *
 *   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 npm run seed:sweepers [-- --force] [-- --project <id>]
 *
 * Refuses to run unless FIRESTORE_EMULATOR_HOST is exactly 127.0.0.1:<port> (checked before the
 * Admin SDK is even imported). Refuses when `sweeperDistricts/district-2` exists, unless --force,
 * which overwrites only the seed doc IDs. Prints a summary without personal data.
 */
import { parseArgs, stringArg } from "./lib/args";
import { assertLocalEmulators } from "./lib/local-emulators";
import { resolveProjectId } from "./lib/project";
import { buildSweeperSeed, loadSeedData, SEED_DISTRICT_ID } from "./lib/sweeper-seed";

async function main(): Promise<void> {
  assertLocalEmulators(process.env, ["firestore"]);
  const args = parseArgs(process.argv.slice(2));
  const projectId = resolveProjectId(stringArg(args, "project"));

  const { initializeApp } = await import("firebase-admin/app");
  const { getFirestore, Timestamp } = await import("firebase-admin/firestore");
  initializeApp({ projectId });
  const db = getFirestore();

  const existing = await db.collection("sweeperDistricts").doc(SEED_DISTRICT_ID).get();
  if (existing.exists && args.force !== true) {
    throw new Error(`sweeperDistricts/${SEED_DISTRICT_ID} already exists. Re-run with --force to overwrite the seed docs.`);
  }

  const docs = buildSweeperSeed(loadSeedData(), new Date());
  const toFirestore = (value: unknown): unknown => {
    if (value instanceof Date) return Timestamp.fromDate(value);
    if (Array.isArray(value)) return value.map(toFirestore);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toFirestore(v)]));
    return value;
  };
  const batch = db.batch();
  for (const d of docs) batch.set(db.collection(d.collection).doc(d.id), toFirestore(d.data) as Record<string, unknown>);
  await batch.commit();

  const count = (c: string) => docs.filter((d) => d.collection === c).length;
  console.log(
    `Seeded project ${projectId} on ${process.env.FIRESTORE_EMULATOR_HOST}: 1 district, ${count("sweeperRoutes")} routes, ` +
      `${count("sweeperCleaners")} sample cleaners, ${count("sweeperAssignments")} assignments.`,
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
