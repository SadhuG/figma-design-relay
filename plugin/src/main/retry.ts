import { messageOf } from "./util";

/** Figma's transient upload failure, e.g. "Unable to establish connection to Figma after 10 seconds". */
const TRANSIENT = /Unable to establish connection to Figma/;
export const isTransient = (error: unknown): boolean => TRANSIENT.test(messageOf(error));
const DELAYS_MS = [2000, 5000];

/**
 * What one `retryTransient` call spent, kept by its caller so any rejection still reports it.
 * `exhausted`: every attempt hit the transient error. `budgetSpent` and `deadlineHit`: retrying
 * stopped early, for want of shared waiting time or time before the deadline.
 */
export const newRetrySpend = () => ({
  retries: 0,
  attempts: 0,
  exhausted: false,
  budgetSpent: false,
  deadlineHit: false,
});
type RetrySpend = ReturnType<typeof newRetrySpend>;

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
      if (!isTransient(error)) throw error;
      const stopIf = (stop: boolean, why = "", reason: Partial<RetrySpend> = {}) => {
        if (!stop) return;
        Object.assign(spend, { exhausted: true, ...reason });
        throw withWhy(error, `after ${retries + 1} attempt${retries === 0 ? "" : "s"}${why}`);
      };
      const deadlineHit = true;
      const left = () => (deadline ? deadline.at - deadline.now() : Infinity);
      stopIf(retries >= DELAYS_MS.length);
      const wait = DELAYS_MS[retries];
      stopIf(left() < wait, "; a retry would end past the deadline", { deadlineHit });
      if (budget) {
        stopIf(budget.remainingMs < wait, "; the shared retry budget is spent", {
          budgetSpent: true,
        });
        budget.remainingMs -= wait;
      }
      await (sleep?.(wait) ?? new Promise((resolve) => setTimeout(resolve, wait)));
      // A timer can wake late.
      stopIf(left() <= 0, "; the deadline passed during the retry wait", { deadlineHit });
    }
  }
}

/** A failed upload's error, saying how many retries it spent before failing some other way. */
export const withSpentRetries = (error: unknown, { retries, exhausted }: RetrySpend): unknown => {
  if (retries === 0 || exhausted) return error;
  const count = retries === 1 ? "1 retry" : `${retries} retries`;
  return withWhy(error, `after ${count} on Figma's connection error`);
};
