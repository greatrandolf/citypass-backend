import { defineConfig } from "vitest/config";

/**
 * Unit + emulator tests. Run through `npm run test:emulator` (firebase emulators:exec), which sets
 * FIRESTORE_EMULATOR_HOST, FIREBASE_AUTH_EMULATOR_HOST, FIREBASE_STORAGE_EMULATOR_HOST, GCLOUD_PROJECT.
 * Files run serially because they share one set of emulators.
 */
export default defineConfig({
  test: {
    include: ["test/unit/**/*.test.ts", "test/emulator/**/*.test.ts"],
    environment: "node",
    // Addendum B8: the address lookup is off in the test process (tests inject a fake geocoder).
    env: { CITYPASS_REVERSE_GEOCODE: "off" },
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
