import { expect, test } from "bun:test";
import { RETRY_WINDOW_MS, isLookup, lookupRetry } from "./lookup-retry";

const BLIP = "Unable to establish connection to Figma after 10 seconds";

/** A clock that moves only when a retry waits or a test moves it. */
const fakeClock = () => {
  const clock = { at: 0, waits: [] as number[] };
  const sleep = async (ms: number) => {
    clock.waits.push(ms);
    const wake = clock.at + ms;
    await Promise.resolve();
    clock.at = Math.max(clock.at, wake);
  };
  const script = { ended: false };
  const retry = lookupRetry({ now: () => clock.at, sleep, ended: () => script.ended });
  return { clock, script, retry };
};

/** A lookup that fails with Figma's connection error `times` times, then answers. */
const failing = (times: number) => {
  const lookup = { calls: 0 };
  const run = async () => {
    if (lookup.calls++ < times) throw new Error(BLIP);
    return "found";
  };
  return { lookup, run };
};

test("only calls that read are lookups", () => {
  const lookups = [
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
  ];
  expect(lookups.filter((key) => !isLookup(key))).toEqual([]);
  const others = [
    "setCurrentPageAsync",
    "createNodeFromJSXAsync",
    "importComponentByKeyAsync",
    "createFrame",
    "toString",
    Symbol("getNodeByIdAsync"),
  ];
  expect(others.filter(isLookup)).toEqual([]);
});

test("100 lookups that fail together all succeed after one wait", async () => {
  const { clock, retry } = fakeClock();
  const lookups = Array.from({ length: 100 }, () => failing(1));
  const results = await Promise.all(lookups.map(({ run }) => retry(run)));
  expect(results).toEqual(Array(100).fill("found"));
  expect(lookups.map(({ lookup }) => lookup.calls)).toEqual(Array(100).fill(2));
  expect(clock.at).toBe(2000);
});

test("a lookup waits 2 s, then 5 s, then fails with Figma's error", async () => {
  const { clock, retry } = fakeClock();
  const { lookup, run } = failing(Infinity);
  await expect(retry(run)).rejects.toThrow(`${BLIP} (after 3 attempts)`);
  expect([lookup.calls, clock.waits]).toEqual([3, [2000, 5000]]);
});

test("the minute starts at the first failure, and holds the last try's own 10 s", async () => {
  const { clock, retry } = fakeClock();
  const start = 10 * RETRY_WINDOW_MS;
  clock.at = start;
  expect(await retry(failing(1).run)).toBe("found");
  clock.at = start + 47_999;
  expect(await retry(failing(1).run)).toBe("found");
  clock.at = start + 48_001;
  const late = failing(1);
  await expect(retry(late.run)).rejects.toThrow("past the deadline");
  expect(late.lookup.calls).toBe(1);
});

test("a lookup still waiting when its script ends never calls Figma again, nor settles", async () => {
  const { script, retry } = fakeClock();
  const { lookup, run } = failing(1);
  let settled = false;
  const mark = () => void (settled = true);
  retry(run).then(mark, mark);
  script.ended = true;
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect([lookup.calls, settled]).toEqual([1, false]);
});

test("an error thrown at once is still thrown at once, as it was", () => {
  const { retry } = fakeClock();
  const error = new Error("Expected a string");
  const bad = () => {
    throw error;
  };
  let thrown: unknown;
  try {
    void retry(bad).catch(() => {});
  } catch (caught) {
    thrown = caught;
  }
  expect(thrown).toBe(error);
});

test("any other error is thrown at once, and starts no minute", async () => {
  const { clock, retry } = fakeClock();
  await expect(retry(() => Promise.reject(new Error("No such node")))).rejects.toThrow(
    /^No such node$/
  );
  clock.at = 2 * RETRY_WINDOW_MS;
  expect(await retry(failing(1).run)).toBe("found");
});
