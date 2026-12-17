/** Figma's transient upload failure, e.g. "Unable to establish connection to Figma after 10 seconds". */
export const TRANSIENT_PATTERN = /Unable to establish connection to Figma/;

const DEFAULT_DELAYS_MS = [2000, 5000];

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * What one `retryTransient` call spent, kept beside the thrown value rather than on it, so a
 * rejection of any kind (a string included) still reports its retries.
 */
export interface RetrySpend {
  retries: number;
  attempts: number;
  /** True when every attempt hit the transient error; false when the last failed otherwise. */
  exhausted: boolean;
  /** True when a shared budget could not afford the next wait, so retrying stopped early. */
  budgetSpent?: boolean;
  /**
   * True when retrying stopped for the caller's deadline: the next wait would have ended past
   * it, or a wait woke at or past it before the retry started.
   */
  deadlineHit?: boolean;
}

/** A wall-clock limit, with the clock to read it by (injectable for tests). */
export interface Deadline {
  at: number;
  now: () => number;
}

export const newRetrySpend = (): RetrySpend => ({ retries: 0, attempts: 0, exhausted: false });

/**
 * Waiting time several `retryTransient` calls share, so a batch (an HTML import's images) can
 * never wait longer in total than the budget it started with.
 */
export interface RetryBudget {
  remainingMs: number;
}

/** The last transient failure, wrapped: never the original with its message rewritten. */
function wrapLast(error: unknown, message: string, why: string): Error {
  // Figma's errors can be frozen, and assigning to one would throw instead of reporting it.
  const last = Object.assign(new Error(`${message} (${why})`), { cause: error });
  if (error instanceof Error) last.name = error.name;
  return last;
}

/**
 * Runs `run`, retrying only Figma's transient connection error: once after each delay
 * (2 s, then 5 s by default). Other errors rethrow immediately and unchanged. When every
 * attempt fails, the last error is rethrown with " (after N attempts)" appended. `spend`,
 * when given, records the retries and attempts however the call ends. With a `budget`, a
 * wait it cannot afford is not taken: the failure is rethrown at once, saying the budget is
 * spent, and the wait that is taken comes out of the budget. With a `deadline`, no wait that
 * would end past it is taken.
 */
export async function retryTransient<T>(
  run: () => T | Promise<T>,
  opts: {
    delaysMs?: number[];
    sleep?: (ms: number) => Promise<void>;
    spend?: RetrySpend;
    budget?: RetryBudget;
    /** No wait may end after this: the failure is rethrown instead. */
    deadline?: Deadline;
  } = {}
): Promise<{ value: T; retries: number }> {
  const delays = opts.delaysMs ?? DEFAULT_DELAYS_MS;
  const sleep = opts.sleep ?? realSleep;
  const attempts = delays.length + 1;
  const spend = opts.spend ?? newRetrySpend();

  for (let retries = 0; ; retries += 1) {
    spend.retries = retries;
    spend.attempts = retries + 1;
    try {
      return { value: await run(), retries };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!TRANSIENT_PATTERN.test(message)) throw error;
      if (retries >= delays.length) {
        spend.exhausted = true;
        throw wrapLast(error, message, `after ${attempts} attempts`);
      }
      const wait = delays[retries];
      if (opts.deadline && opts.deadline.now() + wait > opts.deadline.at) {
        spend.exhausted = true;
        spend.deadlineHit = true;
        throw wrapLast(
          error,
          message,
          `after ${retries + 1} attempt${retries === 0 ? "" : "s"}; a retry would end past the deadline`
        );
      }
      if (opts.budget && opts.budget.remainingMs < wait) {
        spend.exhausted = true;
        spend.budgetSpent = true;
        throw wrapLast(
          error,
          message,
          `after ${retries + 1} attempt${retries === 0 ? "" : "s"}; the shared retry budget is spent`
        );
      }
      if (opts.budget) opts.budget.remainingMs -= wait;
      await sleep(wait);
      // A timer can wake late: if the deadline passed during the wait, no retry starts or counts.
      if (opts.deadline && opts.deadline.now() >= opts.deadline.at) {
        spend.exhausted = true;
        spend.deadlineHit = true;
        throw wrapLast(
          error,
          message,
          `after ${retries + 1} attempt${retries === 0 ? "" : "s"}; the deadline passed during the retry wait`
        );
      }
    }
  }
}

/**
 * A failed upload's error, saying how many retries it spent on Figma's connection error before
 * failing some other way. Unchanged when it spent none, or when every attempt hit that error
 * (its message already names the attempts).
 */
export function withSpentRetries(error: unknown, spend: RetrySpend): unknown {
  if (spend.retries === 0 || spend.exhausted) return error;
  const message = error instanceof Error ? error.message : String(error);
  const retries = `${spend.retries} ${spend.retries === 1 ? "retry" : "retries"}`;
  const out = new Error(`${message} (after ${retries} on Figma's connection error)`);
  if (error instanceof Error) out.name = error.name;
  return out;
}

/**
 * The upload step of create_image: `createImage` is synchronous, but Figma's transient
 * connection error surfaces on the async round trip of `getSizeAsync`, so both belong in
 * one retried function. The same bytes give the same hash, so a retry is harmless.
 * `beforeEachCall`, when given, runs before each Figma call and may throw to stop there (an
 * HTML import's deadline); create_image passes none.
 */
export async function uploadImage<
  I extends { getSizeAsync(): Promise<{ width: number; height: number }> },
>(
  createImage: (bytes: Uint8Array) => I,
  bytes: Uint8Array,
  beforeEachCall?: () => void,
  race?: <T>(wait: Promise<T>) => Promise<T>
): Promise<{ image: I; imageSize: { width: number; height: number } }> {
  beforeEachCall?.();
  const image = createImage(bytes);
  beforeEachCall?.();
  // `race`, when given, can abandon the size round trip (an HTML import's deadline).
  const sizing = image.getSizeAsync();
  const imageSize = await (race ? race(sizing) : sizing);
  return { image, imageSize };
}
