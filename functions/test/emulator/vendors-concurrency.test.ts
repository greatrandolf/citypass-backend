/**
 * vendor-concurrent-create AC1–AC4: parallel issueVendor / importVendors against the emulators.
 * Synthetic data only. The emulator's lock timeout (~2 s, read-then-write deadlock) is harsher than
 * production, so a call may fail with the clean `aborted` busy error; it must never be `internal`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { manilaDate } from "../../src/lib/dates.js";
import { BUSY_MESSAGE } from "../../src/lib/tx-retry.js";
import {
  adminDb,
  clearAuth,
  clearFirestore,
  clientFor,
  closeAdmin,
  closeClients,
  createAssociation,
  createUser,
  failure,
  importRow,
  OTHER_ASSOCIATION,
  TEST_ASSOCIATION,
  vendorInput,
  type Client,
} from "./helpers.js";

type VendorDto = { id: string; fullName: string; qrToken: string | null };
type ImportResult = { created: VendorDto[]; skipped: { reason: string }[] };
type Outcome = { ok: true; vendor: VendorDto } | { ok: false; code: string; message?: string };

const YEAR = manilaDate(new Date()).year;
const CONCURRENCY_TIMEOUT = 240_000;

/** Letters-only suffix (names allow letters, spaces and a few marks; no digits). */
function letters(n: number, width = 3): string {
  let out = "";
  for (let i = 0; i < width; i++) {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26);
  }
  return out;
}

const clients: Client[] = [];
let officerA: Client;
let officerB: Client;

beforeAll(async () => {
  await clearAuth();
  await clearFirestore();
  await createUser("concofficer1", { officer: true }, { active: true });
  await createUser("concofficer2", { officer: true }, { active: true });
  officerA = await clientFor("concofficer1");
  officerB = await clientFor("concofficer2");
  clients.push(officerA, officerB);
});

afterAll(async () => {
  await closeClients(clients);
  await clearFirestore();
  await clearAuth();
  await closeAdmin();
});

async function resetData(): Promise<void> {
  const db = adminDb();
  for (const name of ["vendors", "counters", "associations"]) {
    const snap = await db.collection(name).get();
    await Promise.all(snap.docs.map((d) => d.ref.delete()));
  }
  await createAssociation(TEST_ASSOCIATION);
  await createAssociation(OTHER_ASSOCIATION);
}

async function issue(client: Client, input: Record<string, unknown>): Promise<Outcome> {
  try {
    return { ok: true, vendor: await client.call<VendorDto>("issueVendor", input) };
  } catch (error) {
    const f = await failure(Promise.reject(error));
    return { ok: false, code: f.code, message: f.message };
  }
}

/** N parallel creates, alternating between two officers (two "browsers"). */
function parallelCreates(n: number, tag: string): Promise<Outcome[]> {
  return Promise.all(
    Array.from({ length: n }, (_, k) =>
      issue(k % 2 ? officerB : officerA, vendorInput(k, { fullName: `Conc ${tag} ${letters(k)}` })),
    ),
  );
}

/**
 * AC1: every call either created a vendor or failed with the clean busy error (never `internal`).
 * The emulator's locking varies run to run, so the exact created share is logged, not asserted.
 */
function expectCreatedOrBusy(outcomes: Outcome[]): { created: number; busy: number } {
  const created = outcomes.filter((o) => o.ok).length;
  const busy = outcomes.filter((o) => !o.ok && o.code === "aborted" && o.message === BUSY_MESSAGE).length;
  for (const o of outcomes) {
    if (o.ok) continue;
    expect({ code: o.code, message: o.message }).toEqual({ code: "aborted", message: BUSY_MESSAGE });
  }
  expect(created + busy).toBe(outcomes.length);
  return { created, busy };
}

/** AC2: IDs unique and contiguous (1..max, no gaps), QR tokens unique, counter == highest sequence. */
async function expectConsistentStore(): Promise<{ count: number }> {
  const snap = await adminDb().collection("vendors").get();
  const ids = snap.docs.map((d) => d.id).sort();
  const sequences = ids.map((id) => Number(id.slice(-4)));
  expect(new Set(ids).size).toBe(ids.length);
  expect(sequences).toEqual(Array.from({ length: ids.length }, (_, i) => i + 1));
  const tokens = snap.docs.map((d) => d.get("qrToken") as string);
  expect(tokens.every((t) => typeof t === "string" && t.length > 0)).toBe(true);
  expect(new Set(tokens).size).toBe(tokens.length);
  const counter = await adminDb().collection("counters").doc(`vendor-${YEAR}`).get();
  expect(counter.get("last")).toBe(ids.length);
  return { count: ids.length };
}

describe("vendor-concurrent-create", () => {
  beforeEach(resetData);

  it(
    "AC3: two parallel creates of the same vendor: exactly one is created, the other is already-exists",
    async () => {
      const same = vendorInput(1, { fullName: "Twin Testvendor", birthDate: "1985-04-05" });
      const [a, b] = await Promise.all([issue(officerA, same), issue(officerB, same)]);
      const outcomes = [a, b];
      expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
      expect(outcomes.filter((o) => !o.ok).map((o) => (o.ok ? null : o.code))).toEqual(["already-exists"]);
      expect((await adminDb().collection("vendors").get()).size).toBe(1);
      await expectConsistentStore();
    },
    CONCURRENCY_TIMEOUT,
  );

  it(
    "AC4: an import running in parallel with 10 manual creates: no duplicate IDs, no gaps, never internal",
    async () => {
      const rows = Array.from({ length: 24 }, (_, n) => importRow(n, { fullName: `IMPORTED VENDOR ${letters(n)}` }));
      const importCall = officerA
        .call<ImportResult>("importVendors", {
          sourceName: "parallel.xlsx",
          associations: [TEST_ASSOCIATION, OTHER_ASSOCIATION],
          rows,
        })
        .then(
          (result): { ok: true; result: ImportResult } => ({ ok: true, result }),
          async (error: unknown) => ({ ok: false as const, ...(await failure(Promise.reject(error))) }),
        );
      const manual = Promise.all(
        Array.from({ length: 10 }, (_, k) =>
          issue(officerB, vendorInput(k, { fullName: `Manual Parallel ${letters(k)}` })),
        ),
      );
      const [imported, manualOutcomes] = await Promise.all([importCall, manual]);

      expectCreatedOrBusy(manualOutcomes);
      if (!imported.ok) {
        // A chunk that could not get the counter within the budget fails the import cleanly.
        expect(imported.code).toBe("aborted");
        expect(imported.message).toBe(BUSY_MESSAGE);
      } else {
        expect(imported.result.skipped).toEqual([]);
      }
      const manualCreated = manualOutcomes.flatMap((o) => (o.ok ? [o.vendor.id] : []));
      const importedIds = imported.ok ? imported.result.created.map((v) => v.id) : [];
      console.info(
        `[vendor-concurrent-create] import created ${importedIds.length}/24 (${imported.ok ? "ok" : "busy"}), manual ${manualCreated.length}/10`,
      );
      const union = [...importedIds, ...manualCreated];
      expect(new Set(union).size).toBe(union.length);
      const { count } = await expectConsistentStore();
      // Chunks committed before a busy import failure are stored but not in the (failed) response.
      if (imported.ok) expect(count).toBe(union.length);
      else expect(count).toBeGreaterThanOrEqual(union.length);
    },
    CONCURRENCY_TIMEOUT,
  );

  // Heaviest last: a burst of 80 calls can leave the Functions emulator unable to start new workers.
  it(
    "AC1/AC2: 30 then 50 parallel issueVendor calls create or fail busy, never internal; IDs stay gap-free",
    async () => {
      const r30 = await parallelCreates(30, "Thirty");
      const n30 = expectCreatedOrBusy(r30);
      const r50 = await parallelCreates(50, "Fifty");
      const n50 = expectCreatedOrBusy(r50);
      // Busy is a fallback, not the outcome of a burst: each burst must create at least one vendor.
      expect(n30.created).toBeGreaterThanOrEqual(1);
      expect(n50.created).toBeGreaterThanOrEqual(1);

      const created = [...r30, ...r50].flatMap((o) => (o.ok ? [o.vendor] : []));
      console.info(
        `[vendor-concurrent-create] N=30 created ${n30.created}/30 (busy ${n30.busy}), N=50 created ${n50.created}/50 (busy ${n50.busy})`,
      );
      // Each response carries the server's ID and token, and they match the stored docs.
      expect(new Set(created.map((v) => v.id)).size).toBe(created.length);
      expect(new Set(created.map((v) => v.qrToken)).size).toBe(created.length);
      const { count } = await expectConsistentStore();
      expect(count).toBe(created.length);
    },
    CONCURRENCY_TIMEOUT,
  );
});
