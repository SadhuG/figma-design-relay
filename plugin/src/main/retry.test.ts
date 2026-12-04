import { describe, expect, test } from "bun:test";
import { newRetrySpend, retryTransient, uploadImage, withSpentRetries } from "./retry";

const BLIP = "Unable to establish connection to Figma after 10 seconds";

function flaky(failures: number, message = BLIP) {
  let calls = 0;
  const run = () => {
    calls += 1;
    if (calls <= failures) throw new Error(message);
    return "ok";
  };
  return { run, calls: () => calls };
}

describe("retryTransient", () => {
  test("succeeds on the second try and reports 1 retry", async () => {
    const f = flaky(1);
    const out = await retryTransient(f.run, { sleep: async () => {} });
    expect(out).toEqual({ value: "ok", retries: 1 });
    expect(f.calls()).toBe(2);
  });

  test("returns 0 retries when the first try works", async () => {
    const out = await retryTransient(() => 7, { sleep: async () => {} });
    expect(out).toEqual({ value: 7, retries: 0 });
  });

  test("gives up after three attempts and names them", async () => {
    const f = flaky(10);
    await expect(retryTransient(f.run, { sleep: async () => {} })).rejects.toThrow(
      `${BLIP} (after 3 attempts)`
    );
    expect(f.calls()).toBe(3);
  });

  test("an exhausted error still says how many retries it spent", async () => {
    const spend = newRetrySpend();
    await retryTransient(flaky(10).run, { sleep: async () => {}, spend }).catch(() => {});
    expect(spend).toEqual({ retries: 2, attempts: 3, exhausted: true });
  });

  test("a later attempt that fails differently still reports the retries before it", async () => {
    let calls = 0;
    const run = () => {
      calls += 1;
      throw new Error(calls === 1 ? BLIP : "Image is too large");
    };
    const spend = newRetrySpend();
    const error = await retryTransient(run, { sleep: async () => {}, spend }).catch(
      (err: unknown) => err
    );
    expect((error as Error).message).toBe("Image is too large");
    expect(spend).toEqual({ retries: 1, attempts: 2, exhausted: false });
  });

  // The count lives beside the thrown value, so even a rejection that is not an object counts.
  // Figma's own errors may be frozen; assigning to their message would throw a TypeError in
  // strict mode and lose the failure. The last one is wrapped instead.
  test("a frozen last failure is wrapped with the attempt count, keeping it as the cause", async () => {
    const frozen = Object.freeze(new Error(BLIP));
    const error = await retryTransient(
      () => {
        throw frozen;
      },
      { sleep: async () => {} }
    ).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(`${BLIP} (after 3 attempts)`);
    expect((error as Error & { cause?: unknown }).cause).toBe(frozen);
    expect(frozen.message).toBe(BLIP);
  });

  test("a primitive rejection after a transient failure still counts its retry", async () => {
    let calls = 0;
    const run = () => {
      calls += 1;
      if (calls === 1) throw new Error(BLIP);
      throw "plugin gave up";
    };
    const spend = newRetrySpend();
    const error = await retryTransient(run, { sleep: async () => {}, spend }).catch(
      (err: unknown) => err
    );
    expect(error).toBe("plugin gave up");
    expect(spend).toEqual({ retries: 1, attempts: 2, exhausted: false });
  });

  // A shared budget caps the waiting a whole batch may do: a wait it cannot afford is not taken,
  // and the failure is rethrown at once.
  test("a retry budget stops the waits it cannot afford", async () => {
    const waits: number[] = [];
    const budget = { remainingMs: 3000 };
    const spend = newRetrySpend();
    const error = await retryTransient(flaky(10).run, {
      sleep: async (ms) => {
        waits.push(ms);
      },
      spend,
      budget,
    }).catch((err: unknown) => err);
    expect(waits).toEqual([2000]);
    expect(budget.remainingMs).toBe(1000);
    expect((error as Error).message).toContain("retry budget");
    expect(spend).toMatchObject({ retries: 1, attempts: 2, exhausted: true, budgetSpent: true });
  });

  // A wall-clock deadline is a second limit: no wait may end past it, whatever the budget says.
  test("a deadline stops a wait that would end after it", async () => {
    let clock = 0;
    const waits: number[] = [];
    const spend = newRetrySpend();
    const error = await retryTransient(flaky(10).run, {
      sleep: async (ms) => {
        waits.push(ms);
        clock += ms;
      },
      spend,
      deadline: { at: 3000, now: () => clock },
    }).catch((err: unknown) => err);
    expect(waits).toEqual([2000]);
    expect((error as Error).message).toContain("deadline");
    expect(spend).toMatchObject({ exhausted: true, deadlineHit: true });
  });

  // A timer can wake late. If the deadline passed during the wait, the retry never starts and
  // is never counted.
  test("a wait that wakes past the deadline starts and counts no retry", async () => {
    let clock = 0;
    let calls = 0;
    const spend = newRetrySpend();
    const error = await retryTransient(
      () => {
        calls += 1;
        throw new Error("Unable to establish connection to Figma");
      },
      {
        sleep: async (ms) => {
          clock += ms + 5000; // the timer fires 5 s late
        },
        spend,
        deadline: { at: 3000, now: () => clock },
      }
    ).catch((err: unknown) => err);
    expect(calls).toBe(1);
    expect((error as Error).message).toContain("deadline");
    expect(spend).toMatchObject({ retries: 0, attempts: 1, exhausted: true, deadlineHit: true });
  });

  test("a spent budget fails a transient error with no wait at all", async () => {
    const waits: number[] = [];
    const error = await retryTransient(flaky(10).run, {
      sleep: async (ms) => {
        waits.push(ms);
      },
      budget: { remainingMs: 0 },
    }).catch((err: unknown) => err);
    expect(waits).toEqual([]);
    expect((error as Error).message).toContain("retry budget");
  });

  test("an error that was never retried spent none", async () => {
    const spend = newRetrySpend();
    await retryTransient(flaky(10, "Image is too large").run, {
      sleep: async () => {},
      spend,
    }).catch(() => {});
    expect(spend.retries).toBe(0);
  });

  test("a failed upload's message names the retries it spent", () => {
    const spend = { retries: 1, attempts: 2, exhausted: false };
    expect(withSpentRetries(new Error("Image is too large"), spend).message).toBe(
      "Image is too large (after 1 retry on Figma's connection error)"
    );
    expect(withSpentRetries("gave up", { ...spend, retries: 2 }).message).toBe(
      "gave up (after 2 retries on Figma's connection error)"
    );
  });

  test("a failed upload with no retries, or already exhausted, keeps its message", () => {
    const plain = new Error("Image is too large");
    expect(withSpentRetries(plain, newRetrySpend())).toBe(plain);
    const exhausted = new Error(`${BLIP} (after 3 attempts)`);
    expect(withSpentRetries(exhausted, { retries: 2, attempts: 3, exhausted: true })).toBe(
      exhausted
    );
  });

  test("does not retry other errors", async () => {
    const f = flaky(10, "Image is too large");
    await expect(retryTransient(f.run, { sleep: async () => {} })).rejects.toThrow(
      /^Image is too large$/
    );
    expect(f.calls()).toBe(1);
  });

  test("waits 2000 then 5000", async () => {
    const waits: number[] = [];
    const f = flaky(2);
    const out = await retryTransient(f.run, {
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(waits).toEqual([2000, 5000]);
    expect(out.retries).toBe(2);
  });
});

test("honours custom delaysMs", async () => {
  const waits: number[] = [];
  const f = flaky(10);
  await expect(
    retryTransient(f.run, {
      delaysMs: [10],
      sleep: async (ms) => {
        waits.push(ms);
      },
    })
  ).rejects.toThrow("(after 2 attempts)");
  expect(waits).toEqual([10]);
});

describe("uploadImage with retryTransient", () => {
  test("retries when getSizeAsync hits the transient error", async () => {
    let sizeCalls = 0;
    const create = () => ({
      hash: "h",
      getSizeAsync: async () => {
        sizeCalls += 1;
        if (sizeCalls === 1) throw new Error(BLIP);
        return { width: 3, height: 4 };
      },
    });
    const out = await retryTransient(() => uploadImage(create, new Uint8Array(1)), {
      sleep: async () => {},
    });
    expect(out.retries).toBe(1);
    expect(out.value.imageSize).toEqual({ width: 3, height: 4 });
  });
});
