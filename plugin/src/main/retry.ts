/** Figma's transient upload failure, e.g. "Unable to establish connection to Figma after 10 seconds". */
export const TRANSIENT_PATTERN = /Unable to establish connection to Figma/;

const DEFAULT_DELAYS_MS = [2000, 5000];

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs `run`, retrying only Figma's transient connection error: once after each delay
 * (2 s, then 5 s by default). Other errors rethrow immediately and unchanged. When every
 * attempt fails, the last error is rethrown with " (after N attempts)" appended.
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
        throw last;
      }
      await sleep(delays[retries]);
    }
  }
}
