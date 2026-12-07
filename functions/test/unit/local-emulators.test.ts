/** Street Sweepers v2 AC-31: the dev scripts refuse any host but 127.0.0.1. */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { assertLocalEmulators, assertLocalHostPort } from "../../scripts/lib/local-emulators.js";

describe("assertLocalEmulators", () => {
  it.each([undefined, "localhost:8080", "0.0.0.0:8080", "10.0.0.5:8080", "citypass-29c3b.firebaseio.com", "127.0.0.1", "127.0.0.1:0", " 127.0.0.2:8080"])(
    "refuses FIRESTORE_EMULATOR_HOST=%s",
    (value) => {
      expect(() => assertLocalEmulators({ FIRESTORE_EMULATOR_HOST: value }, ["firestore"])).toThrow(/FIRESTORE_EMULATOR_HOST/);
    },
  );

  it("passes for 127.0.0.1:<port> and checks every required service", () => {
    expect(() => assertLocalEmulators({ FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" }, ["firestore"])).not.toThrow();
    const env = { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080", FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099" };
    expect(() => assertLocalEmulators(env, ["firestore", "auth", "storage"])).toThrow(/FIREBASE_STORAGE_EMULATOR_HOST/);
    expect(() => assertLocalEmulators({ ...env, FIREBASE_AUTH_EMULATOR_HOST: "localhost:9099", FIREBASE_STORAGE_EMULATOR_HOST: "127.0.0.1:9199" }, ["firestore", "auth", "storage"])).toThrow(
      /FIREBASE_AUTH_EMULATOR_HOST/,
    );
    expect(assertLocalHostPort("--functions", "127.0.0.1:5001")).toEqual({ host: "127.0.0.1", port: 5001 });
    expect(() => assertLocalHostPort("--functions", "localhost:5001")).toThrow(/--functions/);
  });
});

/** Runs a script with a clean emulator environment plus `env`; nothing reaches any Firebase service. */
function runScript(script: string, env: Record<string, string>, args: string[] = []) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.endsWith("_EMULATOR_HOST")));
  return spawnSync("npx", ["tsx", resolve(__dirname, "../../scripts", script), ...args], {
    env: { ...clean, ...env, GCLOUD_PROJECT: "demo-guard-test" },
    encoding: "utf8",
    timeout: 60_000,
  });
}

describe("scripts exit before any Firebase call (AC-31)", () => {
  it("seed:sweepers refuses localhost", () => {
    const r = runScript("seed-sweepers-emulator.ts", { FIRESTORE_EMULATOR_HOST: "localhost:8080" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("FIRESTORE_EMULATOR_HOST");
  }, 60_000);

  it("dev:check-in refuses each bad host and a bad --functions", () => {
    const good = {
      FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080",
      FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099",
      FIREBASE_STORAGE_EMULATOR_HOST: "127.0.0.1:9199",
    };
    for (const name of Object.keys(good)) {
      const r = runScript("dev-check-in.ts", { ...good, [name]: "0.0.0.0:1234" }, ["--route", "d2-r01", "--where", "inside"]);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(name);
    }
    const r = runScript("dev-check-in.ts", good, ["--route", "d2-r01", "--where", "inside", "--functions", "localhost:5001"]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("--functions");
  }, 120_000);
});
