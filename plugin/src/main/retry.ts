/** Figma's transient upload failure, e.g. "Unable to establish connection to Figma after 10 seconds". */
export const TRANSIENT_PATTERN = /Unable to establish connection to Figma/;

const DEFAULT_DELAYS_MS = [2000, 5000];

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What a transient error that outlasted every retry spent before it was rethrown. */
export interface SpentRetries {
  retries: number;
  attempts: number;
}

const SPENT = new WeakMap<object, SpentRetries>();

/** The retries an error from `retryTransient` spent; undefined when it was never retried. */
export function spentRetries(error: unknown): SpentRetries | undefined {
  return typeof error === "object" && error !== null ? SPENT.get(error) : undefined;
}

/**
 * Runs `run`, retrying only Figma's transient connection error: once after each delay
 * (2 s, then 5 s by default). Other errors rethrow immediately and unchanged. When every
 * attempt fails, the last error is rethrown with " (after N attempts)" appended, and
 * `spentRetries` reads what it spent.
 */
export async function retryTransient<T>(
  run: () => T | Promise<T>,
  opts: { delaysMs?: number[]; sleep?: (ms: number) => Promise<void> } = {}
): Promise<{ value: T; retries: number }> {
  const delays = opts.delaysMs ?? DEFAULT_DELAYS_MS;
  const sleep = opts.sleep ?? realSleep;
  const attempts = delays.length + 1;

  for (let retries = 0; ; retries += 1) {
    try {
      return { value: await run(), retries };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!TRANSIENT_PATTERN.test(message)) throw error;
      if (retries >= delays.length) {
        const last = error instanceof Error ? error : new Error(message);
        last.message = `${message} (after ${attempts} attempts)`;
        SPENT.set(last, { retries, attempts });
        throw last;
      }
      await sleep(delays[retries]);
    }
  }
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
