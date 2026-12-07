import { defineConfig } from "vitest/config";

/** Unit tests: no emulators, no network. */
export default defineConfig({
  test: {
    include: ["test/unit/**/*.test.ts"],
    environment: "node",
  },
});
