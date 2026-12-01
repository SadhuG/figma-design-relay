import { afterEach, expect, test } from "bun:test";
import {
  HTML_IMPORT_DEADLINE_MS,
  HTML_IMPORT_RETRY_BUDGET_MS,
  newImportTally,
  partialImportWarning,
  placeImportWrapper,
  processImages,
} from "./images";

const BLIP = "Unable to establish connection to Figma after 10 seconds";

/** A Figma image whose size round trip works. */
const image = (hash: string) => ({ hash, getSizeAsync: async () => ({ width: 1, height: 1 }) });

const previousFigma = globalThis.figma;
afterEach(() => {
  globalThis.figma = previousFigma;
});

// Figma's connection blip often surfaces on the getSizeAsync round trip, not on createImage,
// so the HTML import retries both, as create_image does.
test("a blip on the size round trip is retried too", async () => {
  let sizeCalls = 0;
  globalThis.figma = {
    createImage: () => ({
      hash: "h1",
      getSizeAsync: async () => {
        sizeCalls += 1;
        if (sizeCalls === 1) throw new Error(BLIP);
        return { width: 2, height: 2 };
      },
    }),
  } as any;
  const layer = { fills: [{ type: "IMAGE", intArr: [1] }] } as any;
  const tally = { imageRetries: 0 };
  await processImages(layer, tally, { sleep: async () => {} });
  expect(sizeCalls).toBe(2);
  expect(tally).toEqual({ imageRetries: 1 });
  expect(layer.fills[0].imageHash).toBe("h1");
});

test("tallies image upload retries across a layer's fills", async () => {
  let calls = 0;
  globalThis.figma = {
    createImage: () => {
      calls += 1;
      if (calls === 1) throw new Error("Unable to establish connection to Figma after 10 seconds");
      return image(`h${calls}`);
    },
  } as any;
  const layer = {
    fills: [
      { type: "IMAGE", intArr: [1] },
      { type: "IMAGE", intArr: [2] },
    ],
  } as any;
  const tally = { imageRetries: 0 };
  await processImages(layer, tally, { sleep: async () => {} });
  expect(tally.imageRetries).toBe(1);
  expect(layer.fills.map((f: any) => f.imageHash).sort()).toEqual(["h2", "h3"]);
});

test("an upload that never succeeds still counts its retries and its attempts", async () => {
  globalThis.figma = {
    createImage: () => {
      throw new Error(BLIP);
    },
  } as any;
  const layer = { fills: [{ type: "IMAGE", intArr: [1] }] } as any;
  const tally = { imageRetries: 0 };
  await expect(processImages(layer, tally, { sleep: async () => {} })).rejects.toThrow(
    "(after 3 attempts)"
  );
  expect(tally).toEqual({ imageRetries: 2, failedImages: 1, attempts: 3 });
});

// processLayer reports the layer as soon as processImages settles, so the tally must already
// be final then: no fill may still be retrying behind an earlier fill's failure.
test("every fill finishes before the layer fails, so the tally is final", async () => {
  const calls = new Map<number, number>();
  globalThis.figma = {
    createImage: (bytes: Uint8Array) => {
      const fill = bytes[0];
      const count = (calls.get(fill) ?? 0) + 1;
      calls.set(fill, count);
      if (fill === 1) throw new Error("Image is too large");
      if (count === 1) throw new Error(BLIP);
      return image(`h${fill}`);
    },
  } as any;
  const layer = {
    fills: [
      { type: "IMAGE", intArr: [1] },
      { type: "IMAGE", intArr: [2] },
    ],
  } as any;
  const tally = { imageRetries: 0 };
  // A real wait: the second fill's retry resumes on a later task than the first fill's failure.
  const sleep = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
  await expect(processImages(layer, tally, { sleep })).rejects.toThrow("Image is too large");
  // Read at once, as processLayer does.
  expect(tally).toEqual({ imageRetries: 1 });
  expect(layer.fills[1].imageHash).toBe("h2");
});

test("a later attempt that fails differently still counts the retries before it", async () => {
  let calls = 0;
  globalThis.figma = {
    createImage: () => {
      calls += 1;
      throw new Error(calls === 1 ? BLIP : "Image is too large");
    },
  } as any;
  const layer = { fills: [{ type: "IMAGE", intArr: [1] }] } as any;
  const tally = { imageRetries: 0 };
  await expect(processImages(layer, tally, { sleep: async () => {} })).rejects.toThrow(
    "Image is too large"
  );
  // Not a connection failure, so it is not reported as one; the retry still counts.
  expect(tally).toEqual({ imageRetries: 1 });
});

// A sequential import of many failing images would wait 7 s for each, past the relay's 3 min
// timeout. One budget per import caps all the waiting; later blips fail at once.
test("one retry budget is shared by every layer of an import", async () => {
  expect(HTML_IMPORT_RETRY_BUDGET_MS).toBeLessThanOrEqual(20_000);
  globalThis.figma = {
    createImage: () => {
      throw new Error(BLIP);
    },
  } as any;
  const waits: number[] = [];
  const sleep = async (ms: number) => {
    waits.push(ms);
  };
  const tally = newImportTally();
  tally.budget!.remainingMs = 9000;
  const layer = () => ({ fills: [{ type: "IMAGE", intArr: [1] }] }) as any;
  for (let i = 0; i < 3; i++) {
    await expect(processImages(layer(), tally, { sleep })).rejects.toThrow();
  }
  // The first layer waits 2 s then 5 s; the second can afford 2 s more; the third waits for nothing.
  expect(waits).toEqual([2000, 5000, 2000]);
  expect(tally.failedImages).toBe(3);
  expect(tally.budgetSpent).toBe(true);
});

test("a new import tally starts with the full retry budget and the import deadline", () => {
  const now = () => 1000;
  const tally = newImportTally(now);
  expect(tally).toEqual({
    imageRetries: 0,
    budget: { remainingMs: HTML_IMPORT_RETRY_BUDGET_MS },
    deadline: { at: 1000 + HTML_IMPORT_DEADLINE_MS, now },
  });
});

// Once the import's deadline has passed, no further upload is started.
test("no upload starts after the import deadline", async () => {
  let uploads = 0;
  globalThis.figma = {
    createImage: () => {
      uploads += 1;
      return image("h1");
    },
  } as any;
  const tally = newImportTally(() => 0);
  tally.deadline = { at: 0, now: () => 1 };
  const layer = { fills: [{ type: "IMAGE", intArr: [1] }] } as any;
  await expect(processImages(layer, tally, { sleep: async () => {} })).rejects.toThrow(
    "import deadline"
  );
  expect(uploads).toBe(0);
  expect(tally.stoppedAtDeadline).toBe(true);
});

// The deadline starts when the request arrives; a slow parent lookup (a page loading) counts
// against it, and an import whose deadline passes there leaves nothing on the page.
test("a slow parent lookup that passes the deadline creates no wrapper", async () => {
  let clock = 0;
  const tally = newImportTally(() => clock);
  let created = 0;
  await expect(
    placeImportWrapper(
      tally,
      async () => {
        clock += HTML_IMPORT_DEADLINE_MS + 1;
        return { appendChild() {} };
      },
      () => {
        created += 1;
        return {};
      }
    )
  ).rejects.toThrow("never started");
  expect(created).toBe(0);
  expect(tally.stoppedAtDeadline).toBe(true);
});

test("a parent found in time gets the new wrapper", async () => {
  const tally = newImportTally(() => 0);
  const children: unknown[] = [];
  const wrapper = await placeImportWrapper(
    tally,
    async () => ({ appendChild: (child: unknown) => children.push(child) }),
    () => ({ id: "1:9" })
  );
  expect(children).toEqual([wrapper]);
});

test("with no parent, the wrapper is still created when the deadline allows", async () => {
  const tally = newImportTally(() => 0);
  const wrapper = await placeImportWrapper(
    tally,
    async () => undefined,
    () => ({ id: "1:9" })
  );
  expect(wrapper).toEqual({ id: "1:9" });
});

test("the partial-import warning says the import stopped at its deadline", () => {
  const warning = partialImportWarning(3, 5, "1:5", { imageRetries: 0, stoppedAtDeadline: true });
  expect(warning).toContain(
    `Stopped at the ${HTML_IMPORT_DEADLINE_MS / 1000} s import deadline: 2 of 5 layers created`
  );
  expect(warning).toContain("re-run on a smaller fragment");
});

test("the partial-import warning says when the retry budget ran out", () => {
  const warning = partialImportWarning(2, 9, "1:5", {
    imageRetries: 3,
    failedImages: 2,
    attempts: 3,
    budgetSpent: true,
  });
  expect(warning).toContain("retry budget");
});

test("the partial-import warning names failed uploads and their attempts", () => {
  const warning = partialImportWarning(2, 9, "1:5", {
    imageRetries: 4,
    failedImages: 2,
    attempts: 3,
  });
  expect(warning).toContain("2 of 9 layers failed to render");
  expect(warning).toContain("2 image uploads failed after 3 attempts each");
  expect(warning).toContain("Delete node 1:5 and retry");
});

test("the partial-import warning says nothing about images when none failed", () => {
  const warning = partialImportWarning(1, 4, "1:5", { imageRetries: 1 });
  expect(warning).toContain("1 of 4 layers failed to render");
  expect(warning).not.toContain("image upload");
});
