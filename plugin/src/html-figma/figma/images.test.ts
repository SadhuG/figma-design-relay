import { afterEach, expect, test } from "bun:test";
import { processImages } from "./images";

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
