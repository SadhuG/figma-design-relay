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
}

export const newRetrySpend = (): RetrySpend => ({ retries: 0, attempts: 0, exhausted: false });

/**
 * Runs `run`, retrying only Figma's transient connection error: once after each delay
 * (2 s, then 5 s by default). Other errors rethrow immediately and unchanged. When every
 * attempt fails, the last error is rethrown with " (after N attempts)" appended. `spend`,
 * when given, records the retries and attempts however the call ends.
 */
export async function retryTransient<T>(
  run: () => T | Promise<T>,
  opts: { delaysMs?: number[]; sleep?: (ms: number) => Promise<void>; spend?: RetrySpend } = {}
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
        // A new error, never the original with its message rewritten: Figma's errors can be
        // frozen, and assigning to one would throw instead of reporting the failure.
        const last = Object.assign(new Error(`${message} (after ${attempts} attempts)`), {
          cause: error,
        });
        if (error instanceof Error) last.name = error.name;
        throw last;
      }
      await sleep(delays[retries]);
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
 */
export async function uploadImage<
  I extends { getSizeAsync(): Promise<{ width: number; height: number }> },
>(
  createImage: (bytes: Uint8Array) => I,
  bytes: Uint8Array
): Promise<{ image: I; imageSize: { width: number; height: number } }> {
  const image = createImage(bytes);
  const imageSize = await image.getSizeAsync();
  return { image, imageSize };
}
