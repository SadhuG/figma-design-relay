import { afterEach, expect, test } from "bun:test";
import { processLayer } from "./processLayer";
const previousFigma = globalThis.figma;
afterEach(() => {
  globalThis.figma = previousFigma;
});

test("normalizes image bytes before assigning Figma fills", async () => {
  let fills: unknown;
  const node = {
    resize() {},
    set fills(value: any) {
      if (value.some((paint: any) => paint.intArr || !paint.imageHash))
        throw new Error("Invalid image paint");
      fills = structuredClone(value);
    },
  };
  globalThis.figma = {
    createRectangle: () => node,
    createImage: (bytes: Uint8Array) => {
      expect(bytes).toBeInstanceOf(Uint8Array);
      expect(Array.from(bytes)).toEqual([1, 2, 3]);
      return { hash: "image-hash", getSizeAsync: async () => ({ width: 1, height: 1 }) };
    },
  } as any;
  await processLayer(
    {
      type: "RECTANGLE",
      x: 0,
      y: 0,
      width: 10,
      height: 10,
      fills: [{ type: "IMAGE", scaleMode: "FILL", intArr: [1, 2, 3] }] as any,
    },
    null,
    { appendChild() {} } as any
  );
  expect(fills).toEqual([{ type: "IMAGE", scaleMode: "FILL", imageHash: "image-hash" }]);
});

// A new node lands on the current page until it is appended into the import's wrapper, so a
// rectangle made before a failed upload would be left behind outside it.
test("an image upload that fails creates no rectangle", async () => {
  let created = 0;
  globalThis.figma = {
    createRectangle: () => {
      created += 1;
      return { resize() {}, remove() {} };
    },
    createImage: () => {
      throw new Error("Image is too large");
    },
  } as any;
  await expect(
    processLayer(
      {
        type: "RECTANGLE",
        x: 0,
        y: 0,
        width: 10,
        height: 10,
        fills: [{ type: "IMAGE", scaleMode: "FILL", intArr: [1] }] as any,
      },
      null,
      { appendChild() {} } as any
    )
  ).rejects.toThrow("Image is too large");
  expect(created).toBe(0);
});
