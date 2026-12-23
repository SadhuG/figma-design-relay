import { expect, test } from "bun:test";
import { newRetrySpend, retryTransient, withSpentRetries, type RetryLimits } from "./retry";

const BLIP = "Unable to establish connection to Figma after 10 seconds";

/** Runs `outcomes` in turn (the last repeats) against a simulated clock. */
const attempt = async (outcomes: unknown[], limits: RetryLimits = {}, lateness = 0) => {
  let calls = 0;
  let clock = 0;
  const waits: number[] = [];
  const spend = newRetrySpend();
  const result: unknown = await retryTransient(
    () => {
      const outcome = outcomes[Math.min(calls++, outcomes.length - 1)];
      if (outcome === "ok") return outcome;
      throw outcome;
    },
    spend,
    {
      sleep: async (ms) => {
        waits.push(ms);
        clock += ms + lateness;
      },
      ...limits,
      deadline: limits.deadline && { at: limits.deadline.at, now: () => clock },
    }
  ).catch((error: unknown) => error);
  const text = result instanceof Error ? result.message : result;
  return { result, text, calls, waits, spend };
};
const blip = new Error(BLIP);
const deadline = (at: number) => ({ deadline: { at, now: Date.now } });

test("retries Figma's blip after 2 s and 5 s, and says how many attempts failed", async () => {
  expect(await attempt(["ok"])).toMatchObject({ text: "ok", calls: 1, waits: [] });
  expect(await attempt([blip, blip, "ok"])).toMatchObject({
    text: "ok",
    waits: [2000, 5000],
    spend: { retries: 2, attempts: 3, exhausted: false },
  });
  // Figma's own errors may be frozen: the last one is wrapped, never written to.
  const frozen = Object.freeze(new TypeError(BLIP));
  const { result, spend } = await attempt([frozen]);
  expect(result).toMatchObject({
    message: `${BLIP} (after 3 attempts)`,
    name: "TypeError",
    cause: frozen,
  });
  expect(spend).toMatchObject({ retries: 2, attempts: 3, exhausted: true });
});

test("any other failure rethrows as it is, still counting the retries before it", async () => {
  const large = new Error("Image is too large");
  expect(await attempt([large])).toMatchObject({ result: large, calls: 1, spend: { retries: 0 } });
  for (const failure of [large, "plugin gave up"]) {
    const { result, spend } = await attempt([blip, failure]);
    expect(result).toBe(failure);
    expect(spend).toMatchObject({ retries: 1, attempts: 2, exhausted: false });
  }
});

test("a shared budget stops the waits it cannot afford", async () => {
  const budget = { remainingMs: 3000 };
  const first = await attempt([blip], { budget });
  expect(first).toMatchObject({ waits: [2000], spend: { attempts: 2, budgetSpent: true } });
  expect(first.text).toBe(`${BLIP} (after 2 attempts; the shared retry budget is spent)`);
  expect(budget.remainingMs).toBe(1000);
  expect((await attempt([blip], { budget })).waits).toEqual([]);
});

test("no wait may end past the deadline, and one that wakes late starts no retry", async () => {
  const early = await attempt([blip], deadline(3000));
  expect(early).toMatchObject({ calls: 2, waits: [2000], spend: { deadlineHit: true } });
  expect(early.text).toContain("a retry would end past the deadline");
  const late = await attempt([blip], deadline(3000), 5000);
  expect(late).toMatchObject({
    calls: 1,
    waits: [2000],
    spend: { attempts: 1, deadlineHit: true },
  });
  expect(late.text).toContain("after 1 attempt; the deadline passed during the retry wait");
});

test("a failed upload names the retries it spent before failing some other way", () => {
  const spend = { ...newRetrySpend(), retries: 1, attempts: 2 };
  const large = new Error("Image is too large");
  expect(String(withSpentRetries(large, spend))).toBe(
    "Error: Image is too large (after 1 retry on Figma's connection error)"
  );
  expect(String(withSpentRetries("gave up", { ...spend, retries: 2 }))).toContain("2 retries on");
  expect(withSpentRetries(large, newRetrySpend())).toBe(large);
  expect(withSpentRetries(large, { ...spend, exhausted: true })).toBe(large);
});
