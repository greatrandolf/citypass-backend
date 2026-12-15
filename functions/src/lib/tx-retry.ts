/**
 * Retries a Firestore transaction that lost a lock-contention race (gRPC 10 / ABORTED, e.g.
 * "Transaction lock timeout" on a hot counter doc). Full-jitter exponential backoff within a time
 * budget; when the budget runs out the caller gets a clean `aborted` HttpsError instead of `internal`.
 */
import { HttpsError } from "firebase-functions/v2/https";

export const BUSY_MESSAGE = "Many vendors are being registered right now. Please try again.";

export type ContentionOptions = {
  /** Total time allowed for all attempts, in ms. Ignored when `deadline` is set. */
  budgetMs?: number;
  /**
   * Absolute deadline (same clock as `now`, epoch ms). Lets several calls share ONE budget, e.g.
   * all chunks of an import. Overrides `budgetMs`.
   */
  deadline?: number;
  /** Backoff cap for the first retry, in ms (doubles each retry). */
  baseMs?: number;
  /** Largest backoff cap, in ms. */
  maxMs?: number;
  /** Returns a number in [0, 1). Injected for tests. */
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export const CONTENTION_DEFAULTS = { budgetMs: 20_000, baseMs: 50, maxMs: 2_000 } as const;

const ABORTED_GRPC_CODE = 10;

/**
 * Largest single delay the Firestore Node SDK sleeps between its own transaction attempts
 * (`ExponentialBackoff`: no delay before attempt 1, then base 1 s x1.5 per attempt, +/-50% jitter),
 * for `runTransaction({ maxAttempts })`. `budget.check()` runs only after that sleep, so this is
 * how far past the deadline an SDK retry can push a call. Excludes RESOURCE_EXHAUSTED / HTTP 409,
 * for which the SDK always backs off 60 s +/-50% (quota exhaustion, not lock contention).
 */
export function maxSdkBackoffMs(maxAttempts: number): number {
  if (maxAttempts < 2) return 0;
  return 1.5 * 1000 * 1.5 ** (maxAttempts - 2);
}

/** True for the busy HttpsError `runWithContention` throws when its budget runs out. */
export function isBusyError(error: unknown): boolean {
  return error instanceof HttpsError && error.code === "aborted" && error.message === BUSY_MESSAGE;
}

/** True for Firestore contention errors (ABORTED / lock timeout). HttpsErrors are never contention. */
export function isContentionError(error: unknown): boolean {
  if (error instanceof HttpsError) return false;
  if (!error || typeof error !== "object") return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (code === ABORTED_GRPC_CODE || code === "ABORTED" || code === "aborted") return true;
  if (typeof message === "string" && /\bABORTED\b|lock timeout|too much contention/i.test(message)) return true;
  return false;
}

/** Full-jitter backoff for retry `attempt` (0-based): random in [0, min(maxMs, baseMs * 2^attempt)). */
export function backoffMs(attempt: number, baseMs: number, maxMs: number, random: () => number): number {
  const cap = Math.min(maxMs, baseMs * 2 ** attempt);
  return Math.floor(random() * cap);
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Handed to each attempt: lets a Firestore transaction callback stop the SDK's own retries once the budget is spent. */
export type ContentionBudget = {
  /** Throws HttpsError `aborted` (busy) when the budget has run out. Call at the start of each transaction attempt. */
  check(): void;
};

/**
 * Runs `fn`, retrying it on contention errors until `budgetMs` is spent. `fn` should call
 * `budget.check()` at the start of each transaction attempt so the Firestore SDK's internal retries
 * (which keep lock priority across attempts) also stop at the deadline. Other errors, including
 * HttpsErrors, are rethrown unchanged on the first call.
 */
export async function runWithContention<T>(
  fn: (budget: ContentionBudget) => Promise<T>,
  options: ContentionOptions = {},
): Promise<T> {
  const budgetMs = options.budgetMs ?? CONTENTION_DEFAULTS.budgetMs;
  const baseMs = options.baseMs ?? CONTENTION_DEFAULTS.baseMs;
  const maxMs = options.maxMs ?? CONTENTION_DEFAULTS.maxMs;
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;

  const deadline = options.deadline ?? now() + budgetMs;
  const busy = () => new HttpsError("aborted", BUSY_MESSAGE);
  const budget: ContentionBudget = {
    check() {
      if (now() >= deadline) throw busy();
    },
  };
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(budget);
    } catch (error) {
      if (!isContentionError(error)) throw error;
      const delay = backoffMs(attempt, baseMs, maxMs, random);
      if (now() + delay >= deadline) throw busy();
      await sleep(delay);
    }
  }
}
