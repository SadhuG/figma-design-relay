import { describe, expect, test } from "bun:test";
import { retryTransient, spentRetries, uploadImage } from "./retry";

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
    const error = await retryTransient(flaky(10).run, { sleep: async () => {} }).catch(
      (err: unknown) => err
    );
    expect(spentRetries(error)).toEqual({ retries: 2, attempts: 3, exhausted: true });
  });

  test("a later attempt that fails differently still reports the retries before it", async () => {
    let calls = 0;
    const run = () => {
      calls += 1;
      throw new Error(calls === 1 ? BLIP : "Image is too large");
    };
    const error = await retryTransient(run, { sleep: async () => {} }).catch((err: unknown) => err);
    expect((error as Error).message).toBe("Image is too large");
    expect(spentRetries(error)).toEqual({ retries: 1, attempts: 2, exhausted: false });
  });

  test("an error that was never retried spent none", async () => {
    const error = await retryTransient(flaky(10, "Image is too large").run, {
      sleep: async () => {},
    }).catch((err: unknown) => err);
    expect(spentRetries(error)).toBeUndefined();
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
