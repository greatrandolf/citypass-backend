/**
 * Dev-only: sends one `submitRouteCheckIn` to the LOCAL emulators, as the future sweeper inspector
 * app would, so the portal's route colouring can be tested (feature plan AC-30).
 *
 *   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 \
 *   FIREBASE_STORAGE_EMULATOR_HOST=127.0.0.1:9199 \
 *   npm run dev:check-in -- --route d2-r01 --where inside|outside [--accuracy 10] [--rating 1-5] [--functions 127.0.0.1:5001]
 *
 * Every host (the three variables and --functions) must be exactly 127.0.0.1:<port>; checked before
 * any Firebase SDK is imported. Ensures the emulator user `dev-sweeper-inspector` (streetSweeper claim
 * + active officers doc), signs in with an emulator custom token, and posts a tiny synthetic JPEG
 * with a point inside the route polygon (`inside`) or 500 m north of it (`outside`). Prints the
 * response or the error code and reason; exits 1 on an error. `--rating` (a whole number from 1 to 5)
 * is validated before anything else runs and sent only when given (sweeper-mobile-check-in).
 */
import { randomUUID } from "node:crypto";
import { parseArgs, stringArg } from "./lib/args";
import { interiorPoint, pointNorthOf } from "./lib/corridor";
import { assertLocalEmulators, assertLocalHostPort } from "./lib/local-emulators";
import { resolveProjectId } from "./lib/project";
import type { Point } from "../src/sweepers/geo";

/** A 16 × 16 plain grey JPEG (synthetic; no camera data). */
export const SYNTHETIC_JPEG_BASE64 =
  "/9j/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAQABADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAP/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAA//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKAGC//Z";

export const DEV_UID = "dev-sweeper-inspector";

/** `--rating`: undefined when absent; otherwise a whole number from 1 to 5, else an error. */
export function parseRatingArg(raw: string | true | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(value) || value < 1 || value > 5) throw new Error("--rating must be a whole number from 1 to 5");
  return value;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  // Checked first: a bad rating exits before any host check or Firebase call.
  const rating = parseRatingArg(args.rating);
  assertLocalEmulators(process.env, ["firestore", "auth", "storage"]);
  const functionsHost = assertLocalHostPort("--functions", stringArg(args, "functions") ?? "127.0.0.1:5001");
  const routeId = stringArg(args, "route");
  if (!routeId) throw new Error("--route <routeId> is required (e.g. d2-r01)");
  const where = stringArg(args, "where");
  if (where !== "inside" && where !== "outside") throw new Error("--where must be inside or outside");
  const accuracyM = Number(stringArg(args, "accuracy") ?? "10");
  if (!Number.isFinite(accuracyM)) throw new Error("--accuracy must be a number of metres");
  const projectId = resolveProjectId(stringArg(args, "project"));

  const { initializeApp: initAdmin } = await import("firebase-admin/app");
  const { getAuth: getAdminAuth } = await import("firebase-admin/auth");
  const { FieldValue, getFirestore } = await import("firebase-admin/firestore");
  initAdmin({ projectId });
  const adminAuth = getAdminAuth();
  const db = getFirestore();

  await adminAuth.getUser(DEV_UID).catch(async (error: { code?: string }) => {
    if (error.code !== "auth/user-not-found") throw error;
    await adminAuth.createUser({ uid: DEV_UID, email: `${DEV_UID}@example.test`, displayName: "Dev Sweeper Inspector" });
  });
  await adminAuth.setCustomUserClaims(DEV_UID, { streetSweeper: true });
  await db.collection("officers").doc(DEV_UID).set(
    {
      name: "Dev Sweeper Inspector",
      email: `${DEV_UID}@example.test`,
      desk: "Dev",
      deskPrinter: "None",
      active: true,
      roles: ["streetSweeper"],
      createdAt: FieldValue.serverTimestamp(),
    },
    { merge: true },
  );

  const route = await db.collection("sweeperRoutes").doc(routeId).get();
  if (!route.exists) throw new Error(`sweeperRoutes/${routeId} does not exist. Run npm run seed:sweepers first.`);
  const polygon = route.get("polygon") as Point[];
  const point = where === "inside" ? interiorPoint(polygon) : pointNorthOf(polygon, 500);

  const { initializeApp } = await import("firebase/app");
  const { connectAuthEmulator, getAuth, signInWithCustomToken } = await import("firebase/auth");
  const { connectFunctionsEmulator, getFunctions, httpsCallable } = await import("firebase/functions");
  const app = initializeApp({ projectId, apiKey: "demo-api-key" }, "dev-check-in");
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}`, { disableWarnings: true });
  await signInWithCustomToken(auth, await adminAuth.createCustomToken(DEV_UID));
  const functions = getFunctions(app, "asia-southeast1");
  connectFunctionsEmulator(functions, functionsHost.host, functionsHost.port);

  try {
    const result = await httpsCallable(functions, "submitRouteCheckIn")({
      clientRequestId: randomUUID(),
      routeId,
      location: { lat: point.lat, lng: point.lng, accuracyM },
      photo: { contentType: "image/jpeg", data: SYNTHETIC_JPEG_BASE64 },
      capturedAt: new Date().toISOString(),
      ...(rating === undefined ? {} : { rating }),
    });
    console.log(JSON.stringify(result.data, null, 2));
  } catch (error) {
    const e = error as { code?: string; details?: { reason?: string } };
    console.error(`${String(e.code).replace(/^functions\//, "")} ${e.details?.reason ?? ""}`.trim());
    process.exitCode = 1;
  } finally {
    await auth.signOut();
  }
  process.exit(process.exitCode ?? 0);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
