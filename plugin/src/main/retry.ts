import { messageOf } from "./util";

/** Figma's transient upload failure, e.g. "Unable to establish connection to Figma after 10 seconds". */
const TRANSIENT = /Unable to establish connection to Figma/;
const DELAYS_MS = [2000, 5000];

/** What one `retryTransient` call spent, kept by its caller so any rejection still reports it. */
export interface RetrySpend {
  retries: number;
  attempts: number;
  /** Every attempt hit the transient error; false when the last failed some other way. */
  exhausted: boolean;
  /** Retrying stopped early: the shared budget or the deadline could not fit the next wait. */
  budgetSpent?: boolean;
  deadlineHit?: boolean;
}

export const newRetrySpend = (): RetrySpend => ({ retries: 0, attempts: 0, exhausted: false });

/** What limits a batch of calls: waiting time they share, a wall-clock end, and how to wait. */
export interface RetryLimits {
  budget?: { remainingMs: number };
  deadline?: { at: number; now: () => number };
  sleep?: (ms: number) => Promise<void>;
}

/** The same error with " (why)" appended. A new one: Figma's can be frozen. */
const withWhy = (error: unknown, why: string): Error => {
  const out = Object.assign(new Error(`${messageOf(error)} (${why})`), { cause: error });
  if (error instanceof Error) out.name = error.name;
  return out;
};

/**
 * Runs `run`, retrying only Figma's transient connection error: once after each delay. Other
 * errors rethrow unchanged. No wait is taken that the budget can't afford or that would end past
 * the deadline; the failure is then rethrown at once, saying why.
 */
export async function retryTransient<T>(
  run: () => T | Promise<T>,
  spend = newRetrySpend(),
  { budget, deadline, sleep }: RetryLimits = {}
): Promise<T> {
  for (let retries = 0; ; retries++) {
    Object.assign(spend, { retries, attempts: retries + 1 });
    try {
      return await run();
    } catch (error) {
      if (!TRANSIENT.test(messageOf(error))) throw error;
      const stop = (why: string, reason: Partial<RetrySpend> = {}): never => {
        Object.assign(spend, { exhausted: true, ...reason });
        throw withWhy(error, `after ${retries + 1} attempt${retries === 0 ? "" : "s"}${why}`);
      };
      if (retries >= DELAYS_MS.length) stop("");
      const wait = DELAYS_MS[retries];
      if (deadline && deadline.now() + wait > deadline.at) {
        stop("; a retry would end past the deadline", { deadlineHit: true });
      }
      if (budget && budget.remainingMs < wait) {
        stop("; the shared retry budget is spent", { budgetSpent: true });
      }
      if (budget) budget.remainingMs -= wait;
      await (sleep?.(wait) ?? new Promise((resolve) => setTimeout(resolve, wait)));
      // A timer can wake late.
      if (deadline && deadline.now() >= deadline.at) {
        stop("; the deadline passed during the retry wait", { deadlineHit: true });
      }
    }
  }
}

/** A failed upload's error, saying how many retries it spent before failing some other way. */
export const withSpentRetries = (error: unknown, { retries, exhausted }: RetrySpend): unknown =>
  retries === 0 || exhausted
    ? error
    : withWhy(
        error,
        `after ${retries} ${retries === 1 ? "retry" : "retries"} on Figma's connection error`
      );
