import { retryTransient } from "./retry";

/** How long after a script's first connection failure its lookups may still wait to try again. */
export const RETRY_WINDOW_MS = 60_000;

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

export type RetryLookup = <T>(run: () => T | Promise<T>) => Promise<T>;

interface Limits {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Retries one script's lookups on Figma's connection error. All of them share one deadline, set by
 * the first failure, so 100 lookups that fail together also wait together.
 */
export const lookupRetry = ({ now = Date.now, sleep }: Limits = {}): RetryLookup => {
  let firstFailure: number | undefined;
  const deadline = {
    now,
    // Read only after a connection failure, so the first read is the first failure.
    get at() {
      return (firstFailure ??= now()) + RETRY_WINDOW_MS;
    },
  };
  return (run) => retryTransient(run, undefined, { deadline, sleep });
};
