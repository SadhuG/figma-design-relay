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
      return { hash: "image-hash" };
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

test("FRAME image fill uploads", async () => {
  let fills: unknown;
  const frame = {
    resize() {},
    set fills(value: any) {
      if (value.some((paint: any) => paint.type === "IMAGE" && (!paint.imageHash || paint.url)))
        throw new Error("Invalid image paint");
      fills = structuredClone(value);
    },
  };
  globalThis.figma = {
    createFrame: () => frame,
    base64Decode: () => new Uint8Array([4, 5]),
    createImage: (bytes: Uint8Array) => {
      expect(Array.from(bytes)).toEqual([4, 5]);
      return { hash: "frame-hash" };
    },
  } as any;
  const background = { type: "SOLID", color: { r: 0, g: 0, b: 0 } };
  await processLayer(
    {
      type: "FRAME",
      x: 0,
      y: 0,
      width: 10,
      height: 10,
      fills: [
        background,
        { type: "IMAGE", scaleMode: "FILL", imageHash: null, bytesBase64: "BAU=" },
        { type: "IMAGE", scaleMode: "FIT", imageHash: null, url: "https://x.example/gone.png" },
      ] as any,
    },
    null,
    { appendChild() {} } as any
  );
  expect(fills).toEqual([
    background,
    { type: "IMAGE", scaleMode: "FILL", imageHash: "frame-hash" },
  ]);
});

test("relay keys on a layer never reach the Figma node", async () => {
  const set: string[] = [];
  const frame = new Proxy({ resize() {} } as Record<string, unknown>, {
    set(target, key, value) {
      set.push(String(key));
      target[key as string] = value;
      return true;
    },
  });
  globalThis.figma = { createFrame: () => frame } as any;
  await processLayer(
    {
      type: "FRAME",
      x: 0,
      y: 0,
      width: 10,
      height: 10,
      name: "root",
      relayImages: { i0: "AQ==" },
      relaySerializer: 1,
      relaySkipped: { gradient: 2 },
    } as any,
    null,
    { appendChild() {} } as any
  );
  expect(set).toContain("name");
  expect(set.filter((key) => key.startsWith("relay"))).toEqual([]);
});
