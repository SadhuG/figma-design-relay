import { afterEach, expect, test } from "bun:test";
import { processLayer } from "./processLayer";
import { clearFontCaches } from "./getFont";
import { newImportTally } from "./images";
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

// Finding 2: the text node used to be created before its font was looked up. A font list that
// arrives after the deadline must leave no text node, and the call must not wait for it.
test("a font lookup pending past the deadline creates no text node", async () => {
  clearFontCaches();
  let created = 0;
  let loads = 0;
  // Whether the slow lookup had finished when the call gave up: order, not wall-clock time.
  let listed = false;
  globalThis.figma = {
    createText: () => {
      created += 1;
      return { resize() {} };
    },
    listAvailableFontsAsync: () =>
      new Promise((resolve) =>
        setTimeout(() => {
          listed = true;
          resolve([{ fontName: { family: "Inter", style: "Regular" } }]);
        }, 150)
      ),
    loadFontAsync: async () => {
      loads += 1;
    },
  } as any;
  const tally = newImportTally();
  tally.deadline = { at: Date.now() + 30, now: Date.now };
  await expect(
    processLayer(
      { type: "TEXT", x: 0, y: 0, width: 10, height: 10, fontFamily: "Inter" } as any,
      null,
      { appendChild() {} } as any,
      tally
    )
  ).rejects.toThrow("import deadline");
  expect(listed).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(created).toBe(0);
  expect(loads).toBe(0);
  clearFontCaches();
});

test("a font that loads in time: the text node is made after it, and appended", async () => {
  clearFontCaches();
  const order: string[] = [];
  globalThis.figma = {
    createText: () => {
      order.push("create");
      return {
        resize() {},
        set fontName(_v: unknown) {
          order.push("fontName");
        },
        height: 1,
        width: 1,
      };
    },
    listAvailableFontsAsync: async () => [{ fontName: { family: "Inter", style: "Regular" } }],
    loadFontAsync: async () => {
      order.push("load");
    },
  } as any;
  const parent = { appendChild: () => order.push("append") };
  await processLayer(
    { type: "TEXT", x: 0, y: 0, width: 10, height: 10, fontFamily: "Inter" } as any,
    null,
    parent as any,
    newImportTally()
  );
  expect(order).toEqual(["load", "create", "fontName", "append"]);
  clearFontCaches();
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
