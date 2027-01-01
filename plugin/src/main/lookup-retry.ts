import { isTransient, retryTransient } from "./retry";

/** Every retry has ended this long after the script's first connection failure. */
export const RETRY_WINDOW_MS = 60_000;
/** How long Figma itself tries before it reports the connection error. */
const FIGMA_TIMEOUT_MS = 10_000;

/** Calls on `figma` and `figma.variables` that only read, so running one twice changes nothing. */
const LOOKUPS = new Set<string | symbol>([
  "getNodeByIdAsync",
  "getStyleByIdAsync",
  "getLocalPaintStylesAsync",
  "getLocalTextStylesAsync",
  "getLocalEffectStylesAsync",
  "getLocalGridStylesAsync",
  "loadAllPagesAsync",
  "loadFontAsync",
  "listAvailableFontsAsync",
  "getVariableByIdAsync",
  "getVariableCollectionByIdAsync",
  "getLocalVariablesAsync",
  "getLocalVariableCollectionsAsync",
]);
export const isLookup = (key: string | symbol): boolean => LOOKUPS.has(key);

const timer = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const never = <T>() => new Promise<T>(() => {});

/** Runs a lookup, perhaps again. `check` throws once the script is cancelled. */
export type RetryLookup = <T>(run: () => T | Promise<T>, check?: () => void) => T | Promise<T>;

interface Limits {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Whether the script has ended; other edits may be running by then. */
  ended?: () => boolean;
}

/**
 * Retries one script's lookups on Figma's connection error. All of them share one deadline, set by
 * the first failure, so 100 lookups that fail together also wait together. Once a lookup has waited,
 * it is dropped if its script has ended (an answer in the same few microtasks can still arrive), and after a cancel it only ever throws the cancel: by
 * then someone else's edit may be running, and a retry must not run the script on into it. Any other
 * error a call throws at once is thrown at once.
 */
export const lookupRetry = ({ now = Date.now, sleep = timer, ended }: Limits = {}): RetryLookup => {
  let firstFailure: number | undefined;
  const deadline = {
    now,
    // The last moment a try may start. Read only after a connection failure, so the first read is
    // the first failure.
    get at() {
      return (firstFailure ??= now()) + RETRY_WINDOW_MS - FIGMA_TIMEOUT_MS;
    },
  };
  return <T>(run: () => T | Promise<T>, check?: () => void) => {
    let first: T | Promise<T>;
    try {
      first = run();
    } catch (error) {
      if (!isTransient(error)) throw error;
      first = Promise.reject(error);
    }
    return Promise.resolve(first).catch(async (error: unknown): Promise<T> => {
      let tries = 0;
      const attempt = () => {
        if (tries++ === 0) throw error;
        return ended?.() ? never<T>() : run();
      };
      let waited = false;
      const wait = (ms: number) => {
        waited = true;
        check?.();
        return sleep(ms);
      };
      const outcome = retryTransient(attempt, undefined, { deadline, sleep: wait });
      const abandoned = () => {
        if (!waited) return false;
        if (ended?.()) return true;
        check?.();
        return false;
      };
      try {
        const found = await outcome;
        return abandoned() ? await never<T>() : found;
      } catch (last) {
        if (abandoned()) return never<T>();
        throw last;
      }
    });
  };
};
