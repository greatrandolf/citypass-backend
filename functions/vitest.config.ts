import { defineConfig } from "vitest/config";

/** Unit tests: no emulators, no network. */
export default defineConfig({
  test: {
    include: ["test/unit/**/*.test.ts"],
    environment: "node",
    // Addendum B8: the address lookup is off in the test process (tests inject a fake geocoder).
    env: { CITYPASS_REVERSE_GEOCODE: "off" },
  },
});
