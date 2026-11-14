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

test("bytesBase64 decodes", async () => {
  const decoded: string[] = [];
  globalThis.figma = {
    base64Decode: (text: string) => {
      decoded.push(text);
      return new Uint8Array([7, 8, 9]);
    },
    createImage: (bytes: Uint8Array) => {
      expect(Array.from(bytes)).toEqual([7, 8, 9]);
      return { hash: "decoded-hash" };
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
      return { hash: "shared-hash" };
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
    createImage: () => ({ hash: "h" }),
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
      return { hash: "h" };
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
