import { afterEach, expect, test } from "bun:test";
import { partialImportWarning, processImages } from "./images";

const BLIP = "Unable to establish connection to Figma after 10 seconds";

const previousFigma = globalThis.figma;
afterEach(() => {
  globalThis.figma = previousFigma;
});

test("tallies image upload retries across a layer's fills", async () => {
  let calls = 0;
  globalThis.figma = {
    createImage: () => {
      calls += 1;
      if (calls === 1) throw new Error("Unable to establish connection to Figma after 10 seconds");
      return { hash: `h${calls}` };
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
