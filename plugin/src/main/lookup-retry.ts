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

export type RetryLookup = <T>(run: () => T | Promise<T>) => T | Promise<T>;

interface Limits {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Whether the script has ended; other edits may be running by then. */
  ended?: () => boolean;
}

/**
 * Retries one script's lookups on Figma's connection error. All of them share one deadline, set by
 * the first failure, so 100 lookups that fail together also wait together. A lookup the script left
 * waiting when it ended never settles, so nothing of the script runs on from here. Any other error a
 * call throws at once is thrown at once.
 */
export const lookupRetry = ({ now = Date.now, sleep, ended }: Limits = {}): RetryLookup => {
  let firstFailure: number | undefined;
  const deadline = {
    now,
    // The last moment a try may start. Read only after a connection failure, so the first read is
    // the first failure.
    get at() {
      return (firstFailure ??= now()) + RETRY_WINDOW_MS - FIGMA_TIMEOUT_MS;
    },
  };
  return <T>(run: () => T | Promise<T>) => {
    let first: T | Promise<T> | undefined;
    try {
      first = run();
    } catch (error) {
      if (!isTransient(error)) throw error;
      first = Promise.reject(error);
    }
    let tries = 0;
    const attempt = () => {
      if (tries++ === 0) return first as T | Promise<T>;
      return ended?.() ? new Promise<T>(() => {}) : run();
    };
    return retryTransient(attempt, undefined, { deadline, sleep });
  };
};
