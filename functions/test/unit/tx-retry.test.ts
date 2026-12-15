/** vendor-concurrent-create AC5: contention retry (runWithContention). No emulators. */
import { describe, expect, it } from "vitest";
import { HttpsError } from "firebase-functions/v2/https";
import { backoffMs, BUSY_MESSAGE, isContentionError, runWithContention } from "../../src/lib/tx-retry.js";

/** The error the Firestore SDK raises when the emulator/server aborts a contended transaction. */
const aborted = () => Object.assign(new Error("10 ABORTED: Transaction lock timeout."), { code: 10 });

/** A fake clock: `sleep` advances `now` and records each delay. */
function fakeClock(random: () => number = () => 0.5) {
  let t = 0;
  const delays: number[] = [];
  return {
    delays,
    advance: (ms: number) => {
      t += ms;
    },
    options: {
      random,
      now: () => t,
      sleep: async (ms: number) => {
        delays.push(ms);
        t += ms;
      },
    },
  };
}

describe("isContentionError", () => {
  it.each([
    [aborted(), true],
    [Object.assign(new Error("x"), { code: "ABORTED" }), true],
    [new Error("Transaction lock timeout."), true],
    [new Error("Too much contention on these documents."), true],
    [Object.assign(new Error("not found"), { code: 5 }), false],
    [new Error("boom"), false],
    [new HttpsError("aborted", "busy"), false],
    ["ABORTED", false],
    [null, false],
  ])("%s -> %s", (error, expected) => {
    expect(isContentionError(error)).toBe(expected);
  });
});

describe("runWithContention", () => {
  it("(a) succeeds after N contention failures, rerunning the whole function", async () => {
    const clock = fakeClock();
    let calls = 0;
    const result = await runWithContention(async () => {
      calls++;
      if (calls <= 4) throw aborted();
      return "created";
    }, clock.options);
    expect(result).toBe("created");
    expect(calls).toBe(5);
    expect(clock.delays).toHaveLength(4);
  });

  it("(b) backoff caps grow exponentially up to maxMs, with full jitter", async () => {
    // random() = 0.999…: delays sit just under each cap.
    const high = fakeClock(() => 0.999);
    let calls = 0;
    await runWithContention(
      async () => {
        if (++calls <= 6) throw aborted();
        return null;
      },
      { ...high.options, baseMs: 50, maxMs: 1000, budgetMs: 60_000 },
    );
    expect(high.delays).toEqual([49, 99, 199, 399, 799, 999]);

    // Jitter: the same attempt with different random draws gives different delays in [0, cap).
    expect(backoffMs(3, 50, 1000, () => 0)).toBe(0);
    expect(backoffMs(3, 50, 1000, () => 0.25)).toBe(100);
    expect(backoffMs(3, 50, 1000, () => 0.75)).toBe(300);
    expect(backoffMs(20, 50, 1000, () => 0.5)).toBe(500);
  });

  it("(c) throws HttpsError aborted with the busy message when the budget runs out", async () => {
    const clock = fakeClock(() => 0.999);
    let calls = 0;
    const error = await runWithContention(
      async () => {
        calls++;
        throw aborted();
      },
      { ...clock.options, budgetMs: 1000, baseMs: 100, maxMs: 400 },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpsError);
    expect((error as HttpsError).code).toBe("aborted");
    expect((error as HttpsError).message).toBe(BUSY_MESSAGE);
    expect(BUSY_MESSAGE).toBe("Many vendors are being registered right now. Please try again.");
    // Never sleeps past the deadline.
    expect(clock.delays.reduce((a, b) => a + b, 0)).toBeLessThan(1000);
    expect(calls).toBeGreaterThan(1);
  });

  it("(c) budget.check() stops an attempt that starts after the deadline", async () => {
    const clock = fakeClock();
    let checks = 0;
    const error = await runWithContention(
      async (budget) => {
        budget.check();
        checks++;
        clock.advance(600); // e.g. the SDK's own retries took this long
        budget.check();
        return "never";
      },
      { ...clock.options, budgetMs: 500 },
    ).catch((e: unknown) => e);
    expect(checks).toBe(1);
    expect(error).toBeInstanceOf(HttpsError);
    expect((error as HttpsError).code).toBe("aborted");
  });

  it("(d) passes other errors and HttpsErrors through on the first call", async () => {
    for (const thrown of [
      new Error("boom"),
      Object.assign(new Error("permission"), { code: 7 }),
      new HttpsError("already-exists", "duplicate"),
      new HttpsError("aborted", "someone else's aborted"),
    ]) {
      const clock = fakeClock();
      let calls = 0;
      const error = await runWithContention(async () => {
        calls++;
        throw thrown;
      }, clock.options).catch((e: unknown) => e);
      expect(error).toBe(thrown);
      expect(calls).toBe(1);
      expect(clock.delays).toEqual([]);
    }
  });
});
