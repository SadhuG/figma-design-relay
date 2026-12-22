import { afterEach, expect, test } from "bun:test";
import {
  HTML_IMPORT_DEADLINE_MS,
  HTML_IMPORT_RETRY_BUDGET_MS,
  newImportTally,
  partialImportWarning,
  findImportParent,
  placeImportWrapper,
  processImages,
  raceDeadline,
} from "./images";
import { NotStartedError, PREPARED_TOO_LATE_MESSAGE } from "../../main/edit-queue";

const BLIP = "Unable to establish connection to Figma after 10 seconds";

/** A Figma image whose size round trip works. */
const image = (hash: string) => ({ hash, getSizeAsync: async () => ({ width: 1, height: 1 }) });

const previousFigma = globalThis.figma;
afterEach(() => {
  globalThis.figma = previousFigma;
});

// Figma's connection blip often surfaces on the getSizeAsync round trip, not on createImage,
// so the HTML import retries both, as create_image does.
// A relay from before jobs stops waiting for a queued import too: its deadline then counts.
test("an import's deadline is never later than the one its relay sets", () => {
  expect(newImportTally(() => 1_000, 6_000).deadline!.at).toBe(6_000);
  expect(newImportTally(() => 1_000, 999_000).deadline!.at).toBe(151_000);
  expect(newImportTally(() => 1_000).deadline!.at).toBe(151_000);
});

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

test("bytesBase64 decodes", async () => {
  const decoded: string[] = [];
  globalThis.figma = {
    base64Decode: (text: string) => {
      decoded.push(text);
      return new Uint8Array([7, 8, 9]);
    },
    createImage: (bytes: Uint8Array) => {
      expect(Array.from(bytes)).toEqual([7, 8, 9]);
      return image("decoded-hash");
    },
  } as any;
  const layer = {
    fills: [{ type: "IMAGE", scaleMode: "FILL", imageHash: null, bytesBase64: "BwgJ" }],
  } as any;
  await processImages(layer);
  expect(decoded).toEqual(["BwgJ"]);
  expect(layer.fills).toEqual([{ type: "IMAGE", scaleMode: "FILL", imageHash: "decoded-hash" }]);
});

test("fill without bytes or hash is dropped and other fills stay", async () => {
  globalThis.figma = {
    createImage: () => {
      throw new Error("no upload expected");
    },
  } as any;
  const solid = { type: "SOLID", color: { r: 1, g: 1, b: 1 } };
  const layer = {
    fills: [
      solid,
      { type: "IMAGE", url: "https://x.example/a.png", scaleMode: "FILL", imageHash: null },
      { type: "IMAGE", scaleMode: "FILL", imageHash: "kept" },
    ],
  } as any;
  const tally = { imageRetries: 0, imagesDropped: 0 };
  await processImages(layer, tally);
  expect(layer.fills).toEqual([solid, { type: "IMAGE", scaleMode: "FILL", imageHash: "kept" }]);
  expect(tally.imagesDropped).toBe(1);
});

test("a fill whose upload fails is dropped and counted", async () => {
  globalThis.figma = {
    createImage: () => {
      throw new Error("Image is invalid");
    },
  } as any;
  const layer = { fills: [{ type: "IMAGE", intArr: [1], imageHash: null }] } as any;
  const tally = { imageRetries: 0 };
  await processImages(layer, tally);
  expect(layer.fills).toEqual([]);
  expect((tally as any).imagesDropped).toBe(1);
});

test("the first upload error is kept, short, for the import's notes", async () => {
  let calls = 0;
  globalThis.figma = {
    createImage: () => {
      calls += 1;
      throw new Error(
        calls === 1 ? `Image type is unsupported${" (details)".repeat(40)}` : "Other"
      );
    },
  } as any;
  const layer = {
    fills: [
      { type: "IMAGE", intArr: [1], imageHash: null },
      { type: "IMAGE", intArr: [2], imageHash: null },
    ],
  } as any;
  const tally: any = { imageRetries: 0 };
  await processImages(layer, tally);
  expect(tally.imagesDropped).toBe(2);
  expect(tally.firstUploadError).toStartWith("Image type is unsupported");
  expect(tally.firstUploadError.length).toBeLessThanOrEqual(160);
});

test("fills sharing a relay image ref upload it once for the whole import", async () => {
  let decodes = 0;
  let uploads = 0;
  globalThis.figma = {
    base64Decode: () => {
      decodes += 1;
      return new Uint8Array([1]);
    },
    createImage: () => {
      uploads += 1;
      return image("shared-hash");
    },
  } as any;
  const fill = () => ({ type: "IMAGE", scaleMode: "FILL", imageHash: null, relayImageRef: "i0" });
  const layers = [{ fills: [fill(), fill()] }, { fills: [fill()] }] as any[];
  const tally = { imageRetries: 0, relayImages: { i0: "AQ==" } };
  for (const layer of layers) await processImages(layer, tally);
  expect(decodes).toBe(1);
  expect(uploads).toBe(1);
  for (const layer of layers) {
    for (const f of layer.fills) {
      expect(f).toEqual({ type: "IMAGE", scaleMode: "FILL", imageHash: "shared-hash" });
    }
  }
});

test("a fill whose relay image ref is missing from the table is dropped and counted", async () => {
  globalThis.figma = {
    base64Decode: () => new Uint8Array([1]),
    createImage: () => image("h"),
  } as any;
  const solid = { type: "SOLID", color: { r: 0, g: 0, b: 0 } };
  const layer = {
    fills: [solid, { type: "IMAGE", imageHash: null, relayImageRef: "i9" }],
  } as any;
  const tally = { imageRetries: 0, relayImages: { i0: "AQ==" } };
  await processImages(layer, tally);
  expect(layer.fills).toEqual([solid]);
  expect((tally as any).imagesDropped).toBe(1);
});

test("a relay image's bytes are freed from the table once its upload settles", async () => {
  let uploads = 0;
  globalThis.figma = {
    base64Decode: () => new Uint8Array([1]),
    createImage: () => {
      uploads += 1;
      return image("h");
    },
  } as any;
  const fill = () => ({ type: "IMAGE", imageHash: null, relayImageRef: "i0" });
  const tally = { imageRetries: 0, relayImages: { i0: "AQ==" } as Record<string, string> };
  const first = { fills: [fill()] } as any;
  await processImages(first, tally);
  expect(tally.relayImages.i0).toBeUndefined();
  // A later fill with the same ref still gets the hash.
  const second = { fills: [fill()] } as any;
  await processImages(second, tally);
  expect(uploads).toBe(1);
  expect(second.fills[0].imageHash).toBe("h");
});

test("an upload that never succeeds still counts its retries and its attempts", async () => {
  globalThis.figma = {
    createImage: () => {
      throw new Error(BLIP);
    },
  } as any;
  const layer = { fills: [{ type: "IMAGE", intArr: [1] }] } as any;
  const tally = { imageRetries: 0 };
  await processImages(layer, tally, { sleep: async () => {} });
  expect(tally).toEqual({
    imageRetries: 2,
    failedImages: 1,
    attempts: 3,
    imagesDropped: 1,
    firstUploadError: `${BLIP} (after 3 attempts)`,
  } as any);
});

// processLayer reports the layer as soon as processImages settles, so the tally must already
// be final then: no fill may still be retrying behind an earlier fill's failure.
test("every fill finishes before the layer is made, so the tally is final", async () => {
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
  await processImages(layer, tally, { sleep });
  // Read at once, as processLayer does.
  expect(tally).toEqual({
    imageRetries: 1,
    imagesDropped: 1,
    firstUploadError: "Image is too large",
  } as any);
  expect(layer.fills).toEqual([{ type: "IMAGE", imageHash: "h2" }]);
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
  await processImages(layer, tally, { sleep: async () => {} });
  // Not a connection failure, so it is not reported as one; the retry still counts.
  expect(tally).toEqual({
    imageRetries: 1,
    imagesDropped: 1,
    firstUploadError: "Image is too large",
  } as any);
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
    await processImages(layer(), tally, { sleep });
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

// The job's own start deadline (the relay's 60-minute cap) can pass during the lookup while the
// import's fresh 150 s has plenty left: the relay has ended the job, so nothing may be created.
test("a parent lookup that outlasts the job's start deadline creates no wrapper", async () => {
  let late = false;
  let created = 0;
  const outcome = await placeImportWrapper(
    newImportTally(() => 0),
    async () => {
      late = true;
      return { appendChild() {} };
    },
    () => {
      created += 1;
      return {};
    },
    undefined,
    () => !late
  ).catch((err: unknown) => err);
  expect(outcome).toBeInstanceOf(NotStartedError);
  expect((outcome as Error).message).toBe(PREPARED_TOO_LATE_MESSAGE);
  expect(created).toBe(0);
});

// Its answer carries the not-started code, so the relay knows nothing was created.
test("an import whose own deadline passed during the lookup never started", async () => {
  let clock = 0;
  const outcome = await placeImportWrapper(
    newImportTally(() => clock),
    async () => {
      clock += HTML_IMPORT_DEADLINE_MS + 1;
      return { appendChild() {} };
    },
    () => ({})
  ).catch((err: unknown) => err);
  expect(outcome).toBeInstanceOf(NotStartedError);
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

// A skipped wait does not stop later, shorter retries, so the budget wording says "some".
test("the partial-import warning says some retries were skipped for the budget", () => {
  const warning = partialImportWarning(2, 9, "1:5", {
    imageRetries: 3,
    failedImages: 2,
    attempts: 3,
    budgetSpent: true,
  });
  expect(warning).toContain(
    "Some retries were skipped because what was left of the import's 20 s retry budget could not cover them."
  );
  expect(warning).not.toContain("later uploads were not retried");
});

// The attempts quoted are the most one upload made; another may have made fewer (its retry
// blocked by the budget or the deadline), so several failures say "up to".
test("the partial-import warning quotes the most attempts as 'up to'", () => {
  const warning = partialImportWarning(2, 9, "1:5", {
    imageRetries: 2,
    failedImages: 2,
    attempts: 3,
    retrySkippedForTime: true,
  });
  expect(warning).toContain("2 of 9 layers failed to render");
  expect(warning).toContain("2 image uploads failed after up to 3 attempts");
  expect(warning).not.toContain("attempts each");
  // It does not claim later layers rendered: the skip may have been on the last layer, or a
  // later one may have failed on its own.
  expect(warning).toContain(
    "Some uploads were not retried because a retry would have run past the 150 s import deadline."
  );
  expect(warning).not.toContain("still rendered");
  expect(warning).not.toContain("Stopped at");
  expect(warning).toContain("Delete node 1:5 and retry");
});

test("one failed upload quotes its own attempts", () => {
  const warning = partialImportWarning(1, 4, "1:5", {
    imageRetries: 0,
    failedImages: 1,
    attempts: 1,
  });
  expect(warning).toContain("1 image upload failed after 1 attempt on");
});

test("a deadline stop and a skipped retry together say the import stopped", () => {
  const warning = partialImportWarning(3, 5, "1:5", {
    imageRetries: 0,
    failedImages: 1,
    attempts: 1,
    retrySkippedForTime: true,
    stoppedAtDeadline: true,
  });
  expect(warning).toContain("Stopped at the 150 s import deadline: 2 of 5 layers created");
});

test("the partial-import warning says nothing about images when none failed", () => {
  const warning = partialImportWarning(1, 4, "1:5", { imageRetries: 1 });
  expect(warning).toContain("1 of 4 layers failed to render");
  expect(warning).not.toContain("image upload");
});

// ---- Every Figma wait is raced against the deadline (real clock, short deadlines) ----

/** A tally whose deadline is `ms` from now, by the real clock. */
const tallyEndingIn = (ms: number) => {
  const tally = newImportTally();
  tally.deadline = { at: Date.now() + ms, now: Date.now };
  return tally;
};
const never = <T>() => new Promise<T>(() => {});
const settlesAfter = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("raceDeadline rejects at the deadline while the Figma promise is still pending", async () => {
  const tally = tallyEndingIn(30);
  const started = Date.now();
  await expect(raceDeadline(never(), tally)).rejects.toThrow("import deadline");
  // The promise never settles, so any answer came from the deadline; the bound allows for load.
  expect(Date.now() - started).toBeLessThan(2000);
  expect(tally.stoppedAtDeadline).toBe(true);
});

test("raceDeadline rejects at once when the deadline has already passed", async () => {
  const tally = tallyEndingIn(-1);
  await expect(raceDeadline(Promise.resolve(1), tally)).rejects.toThrow("import deadline");
});

test("raceDeadline passes a value that settles in time, and without a deadline", async () => {
  expect(await raceDeadline(Promise.resolve(7), tallyEndingIn(1000))).toBe(7);
  expect(await raceDeadline(Promise.resolve(8), { imageRetries: 0 })).toBe(8);
});

// Finding 1: a size round trip still pending at the deadline must not hold the import, and its
// late result must not be used.
test("a size round trip pending past the deadline is abandoned, and its late result unused", async () => {
  // Whether the size had arrived when the call gave up: order, not wall-clock time.
  let sized = false;
  globalThis.figma = {
    createImage: () => ({
      hash: "late",
      getSizeAsync: () =>
        settlesAfter(150, { width: 1, height: 1 }).then((size) => {
          sized = true;
          return size;
        }),
    }),
  } as any;
  const layer = { fills: [{ type: "IMAGE", intArr: [1] }] } as any;
  await expect(processImages(layer, tallyEndingIn(30))).rejects.toThrow("import deadline");
  expect(sized).toBe(false);
  await pause(200);
  expect(layer.fills[0].imageHash).toBeUndefined();
});

test("a parent lookup pending past the deadline: the call answers at once, no wrapper", async () => {
  let created = 0;
  const started = Date.now();
  await expect(
    placeImportWrapper(
      tallyEndingIn(30),
      () => never<{ appendChild(): void }>(),
      () => {
        created += 1;
        return {};
      }
    )
  ).rejects.toThrow("never started");
  // The lookup never settles, so any answer came from the deadline; the bound allows for load.
  expect(Date.now() - started).toBeLessThan(2000);
  expect(created).toBe(0);
});

// Finding 3: a retry skipped because its wait would cross the deadline is not a stop: a later
// layer can still render, so the warning must not say the import stopped.
test("a retry skipped for lack of time is told apart from a stop at the deadline", async () => {
  globalThis.figma = {
    createImage: () => {
      throw new Error(BLIP);
    },
  } as any;
  const tally = tallyEndingIn(1000);
  const layer = { fills: [{ type: "IMAGE", intArr: [1] }] } as any;
  await processImages(layer, tally);
  expect(layer.fills).toEqual([]);
  expect(tally.retrySkippedForTime).toBe(true);
  expect(tally.stoppedAtDeadline).toBeUndefined();
  const warning = partialImportWarning(1, 3, "1:5", tally);
  expect(warning).not.toContain("Stopped at");
  expect(warning).toContain("not retried because a retry would have run past");
});

// Item 1: the node lookup and the page load are raced separately, and a page that arrives after
// the deadline is never loaded: the import has already answered.
const page = (loads: { count: number }) => ({
  type: "PAGE",
  appendChild() {},
  loadAsync: async () => {
    loads.count += 1;
  },
});

test("a parent page that arrives after the deadline is never loaded", async () => {
  const loads = { count: 0 };
  const lookups = {
    getNodeByIdAsync: () => settlesAfter(80, page(loads)),
    supportsChildren: () => true,
  };
  await expect(findImportParent("0:1", lookups, tallyEndingIn(30))).rejects.toThrow(
    "import deadline"
  );
  await pause(150);
  expect(loads.count).toBe(0);
});

test("a page found just as the deadline passes is not loaded", async () => {
  let clock = 0;
  const loads = { count: 0 };
  const tally = newImportTally(() => clock);
  const lookups = {
    getNodeByIdAsync: async () => {
      clock = HTML_IMPORT_DEADLINE_MS + 1;
      return page(loads);
    },
    supportsChildren: () => true,
  };
  await expect(findImportParent("0:1", lookups, tally)).rejects.toThrow("import deadline");
  expect(loads.count).toBe(0);
});

test("an import whose deadline has already passed starts no parent lookup", async () => {
  let lookups = 0;
  await expect(
    findImportParent(
      "0:1",
      {
        getNodeByIdAsync: async () => {
          lookups += 1;
          return page({ count: 0 });
        },
        supportsChildren: () => true,
      },
      tallyEndingIn(-1)
    )
  ).rejects.toThrow("import deadline");
  expect(lookups).toBe(0);
});

test("a parent page found in time is loaded and returned", async () => {
  const loads = { count: 0 };
  const parent = page(loads);
  const found = await findImportParent(
    "0:1",
    { getNodeByIdAsync: async () => parent, supportsChildren: () => true },
    tallyEndingIn(1000)
  );
  expect(found).toBe(parent);
  expect(loads.count).toBe(1);
});

// The change record compares only the pages it has a first snapshot of: the parent's page gets
// one before the wrapper exists, or the import would report nothing created.
test("the parent's page is visited before the wrapper is created", async () => {
  const owner = { ...page({ count: 0 }), id: "0:2" };
  const parent = { type: "FRAME", parent: { type: "SECTION", parent: owner }, appendChild() {} };
  const steps: string[] = [];
  await placeImportWrapper(
    tallyEndingIn(1000),
    () =>
      findImportParent(
        "5:5",
        {
          getNodeByIdAsync: async () => parent,
          supportsChildren: () => true,
          visitPage: async (visited) => {
            await pause(5);
            steps.push(`visited ${(visited as { id: string }).id}`);
          },
        },
        tallyEndingIn(1000)
      ),
    () => {
      steps.push("created");
      return {};
    }
  );
  expect(steps).toEqual(["visited 0:2", "created"]);
});

test("a page visit that outlasts the deadline creates nothing; a late one never starts", async () => {
  const owner = page({ count: 0 });
  let visits = 0;
  const lookups = {
    getNodeByIdAsync: async () => owner,
    supportsChildren: () => true,
    visitPage: () => {
      visits += 1;
      return never<void>();
    },
  };
  await expect(findImportParent("0:1", lookups, tallyEndingIn(30))).rejects.toThrow(
    "import deadline"
  );
  expect(visits).toBe(1);
  let clock = 0;
  const tally = newImportTally(() => clock);
  const slowLoad = {
    ...owner,
    loadAsync: async () => {
      clock = HTML_IMPORT_DEADLINE_MS + 1;
    },
  };
  await expect(
    findImportParent("0:1", { ...lookups, getNodeByIdAsync: async () => slowLoad }, tally)
  ).rejects.toThrow("import deadline");
  expect(visits).toBe(1);
});

test("a parent that cannot hold children is refused", async () => {
  await expect(
    findImportParent(
      "0:2",
      { getNodeByIdAsync: async () => ({ type: "TEXT" }), supportsChildren: () => false },
      tallyEndingIn(1000)
    )
  ).rejects.toThrow("Parent does not support children: 0:2");
});

// Fills that share an image wait on one upload: the deadline stops each of their layers.
test("the deadline stops every layer waiting on one shared image, and drops no fill", async () => {
  let uploads = 0;
  globalThis.figma = {
    base64Decode: () => new Uint8Array([1]),
    createImage: () => {
      uploads += 1;
      return { hash: "late", getSizeAsync: () => never() };
    },
  } as any;
  const tally = tallyEndingIn(30);
  tally.relayImages = { i0: "AQ==" };
  const layer = () => ({ fills: [{ type: "IMAGE", imageHash: null, relayImageRef: "i0" }] }) as any;
  const outcomes = await Promise.allSettled([
    processImages(layer(), tally),
    processImages(layer(), tally),
  ]);
  expect(outcomes.map((o) => o.status)).toEqual(["rejected", "rejected"]);
  expect(uploads).toBe(1);
  expect(tally.imagesDropped).toBeUndefined();
  expect(tally.stoppedAtDeadline).toBe(true);
});
