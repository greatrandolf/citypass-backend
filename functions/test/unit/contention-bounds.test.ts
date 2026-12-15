/**
 * vendor-concurrent-create fix cycle 1: the contention budget can never push issueVendor or
 * importVendors into their function timeout, and all chunks of one import share ONE deadline.
 * No emulators.
 */
import { describe, expect, it } from "vitest";
import { HttpsError } from "firebase-functions/v2/https";
import { BUSY_MESSAGE, maxSdkBackoffMs, runWithContention, type ContentionBudget } from "../../src/lib/tx-retry.js";
import type { PreparedVendor } from "../../src/lib/validation.js";
import type { VendorDoc } from "../../src/lib/types.js";
import {
  BUSY_REASON,
  IMPORT_BUDGET_MS,
  IMPORT_TIMEOUT_SECONDS,
  importVendors,
  issueInChunks,
  type ValidRow,
} from "../../src/vendors/import-vendors.js";
import { issueVendor } from "../../src/vendors/issue-vendor.js";
import { ISSUE_BUDGET_MS, ISSUE_MAX_ATTEMPTS, type IssueOutcome } from "../../src/vendors/store.js";

const aborted = () => Object.assign(new Error("10 ABORTED: Transaction lock timeout."), { code: 10 });
const busy = () => new HttpsError("aborted", BUSY_MESSAGE);

function fakeClock() {
  let t = 1_000_000;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    sleep: async (ms: number) => {
      t += ms;
    },
  };
}

/**
 * Stand-in for `db.runTransaction(fn, { maxAttempts })` under permanent contention: the SDK's
 * worst-case backoff (base 1 s x1.5, +50% jitter) before each retry, `budget.check()` at the start
 * of every attempt (as `issueVendors` does), each attempt taking `attemptMs` and then aborting.
 */
async function contendedSdkTransaction(
  clock: ReturnType<typeof fakeClock>,
  budget: ContentionBudget,
  maxAttempts: number,
  attemptMs: number,
): Promise<never> {
  let base = 0;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    await clock.sleep(base * 1.5);
    base = Math.max(base * 1.5, 1000);
    budget.check();
    clock.advance(attemptMs);
  }
  throw aborted();
}

const endpointTimeout = (fn: unknown) => (fn as { __endpoint: { timeoutSeconds?: number } }).__endpoint.timeoutSeconds;

describe("maxSdkBackoffMs", () => {
  it("is the largest jittered SDK sleep for a given maxAttempts", () => {
    expect(maxSdkBackoffMs(1)).toBe(0);
    expect(maxSdkBackoffMs(2)).toBe(1500);
    expect(maxSdkBackoffMs(5)).toBe(5062.5);
    expect(maxSdkBackoffMs(9)).toBeCloseTo(25_628.9, 0);
  });
});

describe("issueVendor bounds", () => {
  it("uses a 20 s budget, <= 5.06 s SDK backoff, and an explicit 60 s timeout", () => {
    expect(ISSUE_BUDGET_MS).toBe(20_000);
    expect(maxSdkBackoffMs(ISSUE_MAX_ATTEMPTS)).toBeLessThanOrEqual(5_100);
    expect(endpointTimeout(issueVendor)).toBe(60);
  });

  it("a permanently contended create fails busy within budget + one attempt + one SDK backoff (<= ~30 s)", async () => {
    const attemptMs = 3_000;
    const clock = fakeClock();
    const start = clock.now();
    const error = await runWithContention(
      (budget) => contendedSdkTransaction(clock, budget, ISSUE_MAX_ATTEMPTS, attemptMs),
      { budgetMs: ISSUE_BUDGET_MS, random: () => 0.999, now: clock.now, sleep: clock.sleep },
    ).catch((e: unknown) => e);
    const elapsed = clock.now() - start;
    expect(error).toBeInstanceOf(HttpsError);
    expect((error as HttpsError).message).toBe(BUSY_MESSAGE);
    expect(elapsed).toBeLessThanOrEqual(ISSUE_BUDGET_MS + attemptMs + maxSdkBackoffMs(ISSUE_MAX_ATTEMPTS));
    expect(elapsed).toBeLessThanOrEqual(30_000);
    expect(elapsed).toBeLessThan(60_000 / 2);
  });
});

const row = (n: number): ValidRow => ({
  ref: { sheet: "Sheet1", row: n + 2 },
  vendor: { fullName: `TEST VENDOR ${n}` } as unknown as PreparedVendor,
  associationName: "TEST VENDORS ASSOCIATION",
});
const createdOutcome = (r: ValidRow): IssueOutcome => ({
  kind: "created",
  vendor: { id: `ID-${r.ref.row}`, fullName: r.vendor.fullName } as unknown as VendorDoc,
});

describe("importVendors shared deadline", () => {
  it("passes the same deadline to every chunk", async () => {
    const rows = Array.from({ length: 250 }, (_, n) => row(n));
    const deadlines: number[] = [];
    const sizes: number[] = [];
    const result = await issueInChunks(rows, 100, 42_000, async (chunk, deadline) => {
      deadlines.push(deadline);
      sizes.push(chunk.length);
      return chunk.map(createdOutcome);
    });
    expect(sizes).toEqual([100, 100, 50]);
    expect(deadlines).toEqual([42_000, 42_000, 42_000]);
    expect(result.created).toHaveLength(250);
    expect(result.skipped).toEqual([]);
  });

  it("all chunks together never spend more than ONE budget", async () => {
    const clock = fakeClock();
    const deadline = clock.now() + IMPORT_BUDGET_MS;
    const attemptMs = 10_000;
    const rows = Array.from({ length: 500 }, (_, n) => row(n));
    // Every chunk is permanently contended except the first, which commits after 50 s of retries.
    let chunkIndex = 0;
    const result = await issueInChunks(rows, 100, deadline, (chunk, chunkDeadline) => {
      const index = chunkIndex++;
      return runWithContention(
        async (budget) => {
          if (index === 0 && clock.now() >= deadline - IMPORT_BUDGET_MS + 50_000) return chunk.map(createdOutcome);
          return contendedSdkTransaction(clock, budget, ISSUE_MAX_ATTEMPTS, attemptMs);
        },
        { deadline: chunkDeadline, random: () => 0.999, now: clock.now, sleep: clock.sleep },
      );
    });
    expect(chunkIndex).toBe(2); // chunk 2 ran out of the shared budget; chunks 3-5 were never started
    expect(result.created).toHaveLength(100);
    expect(result.skipped).toHaveLength(400);
    expect(result.skipped.every((s) => s.reason === BUSY_REASON)).toBe(true);
    expect(result.skipped[0]).toEqual({ sheet: "Sheet1", row: 102, reason: BUSY_REASON });
    const elapsed = clock.now() - (deadline - IMPORT_BUDGET_MS);
    expect(elapsed).toBeLessThanOrEqual(IMPORT_BUDGET_MS + attemptMs + maxSdkBackoffMs(ISSUE_MAX_ATTEMPTS));
    expect(elapsed).toBeLessThan(IMPORT_TIMEOUT_SECONDS * 1000);
  });

  it("keeps created rows and skips the rest as busy when a later chunk fails busy", async () => {
    const rows = Array.from({ length: 250 }, (_, n) => row(n));
    let calls = 0;
    const result = await issueInChunks(rows, 100, 0, async (chunk) => {
      if (++calls === 2) throw busy();
      return chunk.map(createdOutcome);
    });
    expect(calls).toBe(2);
    expect(result.created.map((v) => v.id)).toEqual(rows.slice(0, 100).map((r) => `ID-${r.ref.row}`));
    expect(result.skipped.map((s) => s.row)).toEqual(rows.slice(100).map((r) => r.ref.row));
    expect(result.skipped.every((s) => s.reason === BUSY_REASON)).toBe(true);
  });

  it("rethrows the busy error when the first chunk fails, and any non-busy error", async () => {
    const rows = Array.from({ length: 150 }, (_, n) => row(n));
    await expect(issueInChunks(rows, 100, 0, async () => Promise.reject(busy()))).rejects.toMatchObject({
      code: "aborted",
      message: BUSY_MESSAGE,
    });
    const boom = new Error("boom");
    let calls = 0;
    await expect(
      issueInChunks(rows, 100, 0, async (chunk) => {
        if (++calls === 2) throw boom;
        return chunk.map(createdOutcome);
      }),
    ).rejects.toBe(boom);
  });

  it("sets a 300 s timeout with margin over budget + one SDK backoff", () => {
    expect(endpointTimeout(importVendors)).toBe(IMPORT_TIMEOUT_SECONDS);
    expect(IMPORT_TIMEOUT_SECONDS).toBe(300);
    const worstWithoutAttempt = IMPORT_BUDGET_MS + maxSdkBackoffMs(ISSUE_MAX_ATTEMPTS);
    // Leaves well over a minute for the last chunk attempt and the response.
    expect(IMPORT_TIMEOUT_SECONDS * 1000 - worstWithoutAttempt).toBeGreaterThan(60_000);
  });
});
