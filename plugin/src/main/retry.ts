import { messageOf } from "./util";

/** Figma's transient upload failure, e.g. "Unable to establish connection to Figma after 10 seconds". */
export const TRANSIENT_PATTERN = /Unable to establish connection to Figma/;

/** What one `retryTransient` call spent, kept here so a rejection of any kind still reports it. */
export interface RetrySpend {
  retries: number;
  attempts: number;
  /** True when every attempt hit the transient error; false when the last failed otherwise. */
  exhausted: boolean;
  /** Retrying stopped early because a shared budget could not afford the next wait. */
  budgetSpent?: boolean;
  /** Retrying stopped for the caller's deadline. */
  deadlineHit?: boolean;
}

export const newRetrySpend = (): RetrySpend => ({ retries: 0, attempts: 0, exhausted: false });

/** A wall-clock limit, with the clock to read it by. */
export interface Deadline {
  at: number;
  now: () => number;
}

/** Waiting time several `retryTransient` calls share, so a batch never waits longer in total. */
export interface RetryBudget {
  remainingMs: number;
}

/** The same error with " (why)" appended. A new one: Figma's can be frozen. */
const withWhy = (error: unknown, why: string): Error => {
  const out = Object.assign(new Error(`${messageOf(error)} (${why})`), { cause: error });
  if (error instanceof Error) out.name = error.name;
  return out;
};

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * Runs `run`, retrying only Figma's transient connection error: once after each delay. Other
 * errors rethrow unchanged. No wait is taken that the `budget` can't afford or that would end past
 * the `deadline`; the failure is then rethrown at once, saying why.
 */
export async function retryTransient<T>(
  run: () => T | Promise<T>,
  opts: {
    delaysMs?: number[];
    sleep?: (ms: number) => Promise<void>;
    spend?: RetrySpend;
    budget?: RetryBudget;
    deadline?: Deadline;
  } = {}
): Promise<{ value: T; retries: number }> {
  const {
    delaysMs = [2000, 5000],
    sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    spend = newRetrySpend(),
    budget,
    deadline,
  } = opts;
  for (let retries = 0; ; retries++) {
    Object.assign(spend, { retries, attempts: retries + 1 });
    try {
      return { value: await run(), retries };
    } catch (error) {
      if (!TRANSIENT_PATTERN.test(messageOf(error))) throw error;
      const stop = (why: string, reason: Partial<RetrySpend> = {}): never => {
        Object.assign(spend, { exhausted: true, ...reason });
        throw withWhy(error, `after ${count(retries + 1, "attempt", "attempts")}${why}`);
      };
      if (retries >= delaysMs.length) stop("");
      const wait = delaysMs[retries];
      if (deadline && deadline.now() + wait > deadline.at) {
        stop("; a retry would end past the deadline", { deadlineHit: true });
      }
      if (budget && budget.remainingMs < wait) {
        stop("; the shared retry budget is spent", { budgetSpent: true });
      }
      if (budget) budget.remainingMs -= wait;
      await sleep(wait);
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
    : withWhy(error, `after ${count(retries, "retry", "retries")} on Figma's connection error`);

/**
 * The upload step of create_image: `createImage` is synchronous, but Figma's transient connection
 * error surfaces in `getSizeAsync`, so both belong in one retried function. An HTML import's
 * deadline uses the two hooks: `beforeEachCall` may throw to stop, `race` may abandon the wait.
 */
export async function uploadImage<
  I extends { getSizeAsync(): Promise<{ width: number; height: number }> },
>(
  createImage: (bytes: Uint8Array) => I,
  bytes: Uint8Array,
  beforeEachCall: () => void = () => {},
  race: <T>(wait: Promise<T>) => Promise<T> = (wait) => wait
): Promise<{ image: I; imageSize: { width: number; height: number } }> {
  beforeEachCall();
  const image = createImage(bytes);
  beforeEachCall();
  return { image, imageSize: await race(image.getSizeAsync()) };
}
