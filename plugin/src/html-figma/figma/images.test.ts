import { afterEach, describe, expect, test } from "bun:test";
import { HTML_IMPORT_DEADLINE_MS, HtmlImport } from "./images";
import { NotStartedError } from "../../main/edit-queue";

const BLIP = "Unable to establish connection to Figma after 10 seconds";
const previousFigma = globalThis.figma;
afterEach(() => {
  globalThis.figma = previousFigma;
});

/** Uploads the bytes [n] to outcomes[n] in turn (the last repeats): a hash, or an Error. */
const uploads = (outcomes: Record<number, Array<string | Error>>, onSize = async () => {}) => {
  const made: number[] = [];
  globalThis.figma = {
    base64Decode: (text: string) => new Uint8Array([Number(text)]),
    createImage: ([n]: Uint8Array) => {
      const outcome =
        outcomes[n][Math.min(made.filter((m) => m === n).length, outcomes[n].length - 1)];
      made.push(n);
      return {
        hash: outcome,
        // Figma's connection blip surfaces here; other refusals may too.
        getSizeAsync: async () => {
          await onSize();
          if (outcome instanceof Error) throw outcome;
        },
      };
    },
  } as never;
  return made;
};
const image = (n: number) => ({ type: "IMAGE", scaleMode: "FILL", imageHash: null, intArr: [n] });
const ref = (name: string) => ({ type: "IMAGE", relayImageRef: name });
const newImport = (images?: Record<string, string>) =>
  Object.assign(new HtmlImport(undefined, images), { sleep: async () => {} });
/** An import that ends `ms` from now, by the real clock. */
const endingIn = (ms: number, images?: Record<string, string>) =>
  new HtmlImport(Date.now() + ms, images);
const never = () => new Promise<never>(() => {});
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("the deadline is 150 s from the start, never later than the relay's", () => {
  const at = (latest?: number) => new HtmlImport(latest, {}, () => 1_000).deadline.at;
  expect([at(), at(6_000), at(999_000)]).toEqual([151_000, 6_000, 151_000]);
});

describe("processImages", () => {
  test("swaps bytes for hashes and drops only the fills left without one", async () => {
    uploads({ 7: ["seven"], 8: ["eight"], 9: [new Error("Image is invalid")] });
    const solid = { type: "SOLID", color: { r: 1, g: 1, b: 1 } };
    const layer = {
      fills: [
        solid,
        image(7),
        { type: "IMAGE", bytesBase64: "8" },
        image(9),
        { type: "IMAGE", url: "https://x.example/a.png", imageHash: null },
        { type: "IMAGE", imageHash: "kept" },
        ref("missing"),
      ],
    };
    const run = newImport();
    await run.processImages(layer);
    expect(layer.fills as object[]).toEqual([
      solid,
      { type: "IMAGE", scaleMode: "FILL", imageHash: "seven" },
      { type: "IMAGE", imageHash: "eight" },
      { type: "IMAGE", imageHash: "kept" },
    ]);
    expect(run).toMatchObject({ imagesDropped: 3, firstUploadError: "Image is invalid" });
    await run.processImages({ fills: "not a list" });
  });

  test("a table image is uploaded once per import, and its bytes freed", async () => {
    const made = uploads({ 1: ["shared"] });
    const images = { i0: "1" };
    const run = newImport(images);
    const layers = [{ fills: [ref("i0"), ref("i0")] }, { fills: [ref("i0")] }];
    for (const layer of layers) await run.processImages(layer);
    expect(made).toEqual([1]);
    expect(images).toEqual({} as never);
    const hash = { type: "IMAGE", imageHash: "shared" };
    expect(layers as object[]).toEqual([{ fills: [hash, hash] }, { fills: [hash] }]);
  });

  test("counts every upload's retries, and keeps the first error short", async () => {
    const long = new Error(`Image type is unsupported${" (details)".repeat(40)}`);
    const made = uploads({
      1: [new Error(BLIP)],
      2: [new Error(BLIP), "two"],
      3: [new Error(BLIP), long],
    });
    const run = newImport();
    const layer = { fills: [image(3), image(2), image(1)] };
    await run.processImages(layer);
    // Read at once, as the renderer does: no fill may still be retrying behind another's failure.
    expect(made).toHaveLength(7);
    expect(layer.fills as object[]).toEqual([
      { type: "IMAGE", scaleMode: "FILL", imageHash: "two" },
    ]);
    // A retry before some other failure counts, but that failure is no connection error.
    expect(run).toMatchObject({ imageRetries: 4, imagesDropped: 2, failedImages: 1, attempts: 3 });
    expect(run.firstUploadError).toStartWith("Image type is unsupported");
    expect(run.firstUploadError).toHaveLength(160);
  });

  // Many failing images would wait 7 s each, past the relay's timeout: one budget caps them all.
  test("one retry budget is shared by every layer of an import", async () => {
    uploads({ 1: [new Error(BLIP)] });
    const waits: number[] = [];
    const run = Object.assign(new HtmlImport(), {
      sleep: async (ms: number) => void waits.push(ms),
    });
    expect(run.budget.remainingMs).toBe(20_000);
    run.budget.remainingMs = 9_000;
    for (let i = 0; i < 3; i++) await run.processImages({ fills: [image(1)] });
    expect(waits).toEqual([2000, 5000, 2000]);
    expect(run).toMatchObject({ failedImages: 3, budgetSpent: true });
  });

  test("past the deadline no upload starts; one in flight is abandoned, its result unused", async () => {
    const made = uploads({ 1: ["late"] }, () => pause(60) as Promise<never>);
    const late = endingIn(-1);
    await expect(late.processImages({ fills: [image(1)] })).rejects.toThrow("import deadline");
    expect([made.length, late.stoppedAtDeadline]).toEqual([0, true]);

    // Fills sharing an image wait on one upload: the deadline stops each of their layers.
    const run = endingIn(20, { i0: "1" });
    const layers = [{ fills: [ref("i0")] }, { fills: [ref("i0")] }];
    const outcomes = await Promise.allSettled(layers.map((layer) => run.processImages(layer)));
    expect(outcomes.map((o) => o.status)).toEqual(["rejected", "rejected"]);
    await pause(80);
    expect(made).toEqual([1]);
    expect(layers[0].fills[0]).not.toHaveProperty("imageHash");
    expect(run).toMatchObject({ imagesDropped: 0, stoppedAtDeadline: true });
  });

  // A later layer can still render, so a skipped retry must not read as a stop.
  test("a retry skipped for lack of time is told apart from a stop", async () => {
    uploads({ 1: [new Error(BLIP)] });
    const run = endingIn(1000);
    await run.processImages({ fills: [image(1)] });
    expect(run).toMatchObject({ retrySkippedForTime: true, stoppedAtDeadline: false });
  });
});

test("step passes a value that settles in time, and gives up on one that never does", async () => {
  expect(await endingIn(1000).step(async () => 7)).toBe(7);
  await expect(endingIn(20).step(never)).rejects.toThrow("import deadline");
});

test("prepare: a parent that takes too long means the import never started", async () => {
  expect(await endingIn(1000).prepare((step) => step(async () => "parent"))).toBe("parent");
  let clock = 0;
  const slow = new HtmlImport(undefined, {}, () => clock);
  const steps: string[] = [];
  const finds: Array<[HtmlImport, Parameters<HtmlImport["prepare"]>[0]]> = [
    [endingIn(20), (step) => step(never)],
    [endingIn(-1), (step) => step(async () => steps.push("lookup"))],
    [
      slow,
      async (step) => {
        await step(async () => (clock = HTML_IMPORT_DEADLINE_MS + 1));
        await step(async () => steps.push("page load"));
      },
    ],
    [slow, async () => steps.push("found too late")],
  ];
  for (const [run, find] of finds) {
    const outcome = await run.prepare(find).catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(NotStartedError);
    expect((outcome as Error).message).toContain("never started");
  }
  expect(steps).toEqual(["found too late"]);
  await expect(endingIn(1000).prepare(async () => Promise.reject("boom"))).rejects.toBe("boom");
});

test("the partial-import warning says what stopped the layers and the uploads", () => {
  const warning = (state: Partial<HtmlImport>, failed = 2, expected = 9) =>
    Object.assign(new HtmlImport(), state).partialWarning(failed, expected, "1:5");
  expect(warning({})).toBe(
    "Partial import: 2 of 9 layers failed to render (see the plugin console for per-layer errors). Delete node 1:5 and retry if completeness matters."
  );
  const skipped = { failedImages: 2, attempts: 3, retrySkippedForTime: true, budgetSpent: true };
  expect(warning(skipped)).toContain(
    "Some uploads were not retried because a retry would have run past the 150 s import deadline. 2 image uploads failed after up to 3 attempts on Figma's connection error, so those images are missing. Some retries were skipped because what was left of the import's 20 s retry budget could not cover them."
  );
  const stopped = { ...skipped, stoppedAtDeadline: true, failedImages: 1, attempts: 1 };
  expect(warning(stopped, 3, 5)).toContain(
    "Stopped at the 150 s import deadline: 2 of 5 layers created; re-run on a smaller fragment. 1 image upload failed after 1 attempt on Figma's connection error, so that image is missing."
  );
  expect(warning({ budgetSpent: true })).not.toContain("budget");
});
