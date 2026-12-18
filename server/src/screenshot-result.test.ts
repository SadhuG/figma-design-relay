import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CALL_BUDGET,
  IMAGE_BYTES_BUDGET,
  fitImage,
  screenshotResult,
  type ScreenshotData,
} from "./screenshot-result.js";
import { MAX_SOURCE_PIXELS } from "./image-source.js";
import { isInsideWorkspace } from "./workspace-path.js";

/** A PNG that is only a header: enough for the size check, which reads nothing else. */
const pngHeader = (width: number, height: number, padding = 0): Uint8Array => {
  const bytes = new Uint8Array(33 + padding);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
};
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

let dir: string;
let written: Array<{ path: string; bytes: Uint8Array }>;
let cutCalls: number;
const write = async (file: string, bytes: Uint8Array) => {
  written.push({ path: file, bytes });
};
const cutTiles = async (_png: Uint8Array, tiles: Array<{ width: number; height: number }>) => {
  cutCalls += 1;
  return tiles.map((t) => ({
    bytes: Uint8Array.from([1, 2, 3]),
    width: t.width,
    height: t.height,
  }));
};

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "relay-shot-"));
  written = [];
  cutCalls = 0;
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const single = (extra: Record<string, unknown> = {}): ScreenshotData => ({
  exports: [
    {
      nodeId: "1:2",
      nodeName: "Card",
      format: "PNG",
      base64: b64(pngHeader(400, 300)),
      scaleUsed: 2,
      width: 400,
      height: 300,
      ...extra,
    },
  ],
});

test("the byte budget matches the plugin's default and the call budget is pinned", () => {
  expect(IMAGE_BYTES_BUDGET).toBe(1_500_000);
  expect(CALL_BUDGET).toEqual({ images: 5, bytes: 6_000_000 });
});

test("PNG becomes an image block plus a metadata line", async () => {
  const result = await screenshotResult(single(), { raw: false, dir, write, cutTiles });
  expect(result.isError).toBeUndefined();
  expect(result.content).toHaveLength(2);
  const [meta, image] = result.content;
  expect(meta.type).toBe("text");
  const text = (meta as { text: string }).text;
  expect(text).toContain("1:2");
  expect(text).toContain("Card");
  expect(text).toContain("400×300");
  expect(text).toContain("scale 2");
  expect(image).toMatchObject({ type: "image", mimeType: "image/png" });
  expect(cutCalls).toBe(0);
});

test("an export from an older plugin is still an image, with no scale label", async () => {
  const data = single();
  delete (data.exports[0] as Record<string, unknown>).scaleUsed;
  delete (data.exports[0] as Record<string, unknown>).width;
  delete (data.exports[0] as Record<string, unknown>).height;
  const result = await screenshotResult(data, { raw: false, dir, write, cutTiles });
  expect(result.content[1].type).toBe("image");
  const text = (result.content[0] as { text: string }).text;
  expect(text).toContain("400×300");
  expect(text).not.toContain("scale");
});

test("a tiled export is cut in reading order and labelled 'tile 2 of 5'", async () => {
  const tiles = [0, 1, 2, 3, 4].map((i) => ({ x: 0, y: i * 100, width: 400, height: 100 }));
  const seen: unknown[] = [];
  const result = await screenshotResult(single({ width: 400, height: 500, tiles }), {
    raw: false,
    dir,
    write,
    cutTiles: async (png, rects) => {
      seen.push(rects);
      return cutTiles(png, rects);
    },
  });
  expect(seen).toEqual([tiles]);
  expect(result.content).toHaveLength(10);
  expect((result.content[2] as { text: string }).text).toContain("tile 2 of 5");
  expect((result.content[0] as { text: string }).text).toContain("tile 1 of 5");
  expect(result.content.filter((b) => b.type === "image")).toHaveLength(5);
});

test("a tiled export over 40 million pixels is refused before cutTiles runs", async () => {
  const side = Math.ceil(Math.sqrt(MAX_SOURCE_PIXELS)) + 1;
  const data = single({
    base64: b64(pngHeader(side, side)),
    width: side,
    height: side,
    tiles: [
      { x: 0, y: 0, width: side, height: 10 },
      { x: 0, y: 10, width: side, height: 10 },
    ],
  });
  const result = await screenshotResult(data, { raw: false, dir, write, cutTiles });
  expect(cutCalls).toBe(0);
  expect(result.isError).toBe(true);
  const text = (result.content[0] as { text: string }).text;
  expect(text).toContain("million pixels");
  expect(text).toContain("child frame");
});

/** A JPEG that is only a start marker and a frame header: enough for the size check. */
const jpegHeader = (width: number, height: number): Uint8Array =>
  Uint8Array.from([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
    3,
  ]);

// Every caller checks the header before any decode: shrinking means decoding first.
test("an 8,000×6,000 JPG is refused from its header, before any shrink", async () => {
  let shrinks = 0;
  const data = single({ format: "JPG", base64: b64(jpegHeader(8000, 6000)) });
  const result = await screenshotResult(data, {
    raw: false,
    dir,
    write,
    cutTiles,
    shrink: async () => {
      shrinks += 1;
      throw new Error("should not decode");
    },
  });
  expect(result.isError).toBe(true);
  expect(shrinks).toBe(0);
  const text = result.content.map((block: { text?: string }) => block.text ?? "").join("\n");
  expect(text).toContain("40 million");
});

test("fitImage never asks to shrink an image over 40 million pixels", async () => {
  let shrinks = 0;
  const fitted = await fitImage(
    { bytes: pngHeader(8000, 6000), format: "PNG", width: 8000, height: 6000 },
    async () => {
      shrinks += 1;
      throw new Error("should not decode");
    }
  );
  expect(fitted).toBeNull();
  expect(shrinks).toBe(0);
});

// Under 40 million pixels but over Figma's 32,767 px decode limit on a side: refused from the
// header too, and the reply names that limit rather than only the pixel count.
test("a PNG over 32,767 px on a side is refused, naming the side limit", async () => {
  const data = single({ base64: b64(pngHeader(1000, 40000)) });
  const result = await screenshotResult(data, { raw: false, dir, write, cutTiles });
  expect(result.isError).toBe(true);
  const text = result.content.map((block: { text?: string }) => block.text ?? "").join("\n");
  expect(text).toContain("32,767 px on a side");
  expect(cutCalls).toBe(0);
});

test("an untiled PNG over 40 million pixels is refused too", async () => {
  const side = Math.ceil(Math.sqrt(MAX_SOURCE_PIXELS)) + 1;
  const data = single({ base64: b64(pngHeader(side, side)) });
  const result = await screenshotResult(data, { raw: false, dir, write, cutTiles });
  expect(result.isError).toBe(true);
});

test("a cutTiles failure returns its message and the size, not the uncut image", async () => {
  const data = single({
    base64: b64(pngHeader(400, 500)),
    width: 400,
    height: 500,
    tiles: [
      { x: 0, y: 0, width: 400, height: 250 },
      { x: 0, y: 250, width: 400, height: 250 },
    ],
  });
  const result = await screenshotResult(data, {
    raw: false,
    dir,
    write,
    cutTiles: async () => {
      throw new Error("The image helper ran out of time.");
    },
  });
  expect(result.isError).toBe(true);
  expect(result.content.every((b) => b.type === "text")).toBe(true);
  const text = (result.content[0] as { text: string }).text;
  expect(text).toContain("The image helper ran out of time.");
  expect(text).toContain("400×500");
  expect(text).toContain("Retry");
  expect(text).toContain("use save_screenshots to save it as a file");
  expect(text).not.toContain("raw: true");
});

test("SVG stays text", async () => {
  const data: ScreenshotData = {
    exports: [{ nodeId: "1:2", nodeName: "Logo", format: "SVG", base64: "PHN2Zy8+" }],
  };
  const result = await screenshotResult(data, { raw: false, dir, write, cutTiles });
  expect(result.content).toEqual([{ type: "text", text: JSON.stringify(data) }]);
});

test("raw: true returns today's JSON text", async () => {
  const data = single({
    tiles: [
      { x: 0, y: 0, width: 400, height: 150 },
      { x: 0, y: 150, width: 400, height: 150 },
    ],
  });
  const result = await screenshotResult(data, { raw: true, dir, write, cutTiles });
  expect(result.content).toEqual([{ type: "text", text: JSON.stringify(data) }]);
  expect(cutCalls).toBe(0);
});

test("over the call budget, files are written inside the working directory and one preview is returned", async () => {
  const tiles = [0, 1, 2, 3, 4, 5].map((i) => ({ x: 0, y: i * 50, width: 400, height: 50 }));
  const data = single({
    nodeName: "Big: Card!",
    nodeId: "I1:2;3:4",
    width: 400,
    height: 300,
    tiles,
  });
  const real = async (file: string, bytes: Uint8Array) => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
  };
  const result = await screenshotResult(data, {
    raw: false,
    dir: path.join(dir, "figma-screenshots"),
    write: real,
    cutTiles,
    now: new Date(2026, 10, 13, 9, 8, 7),
  });
  expect(result.isError).toBeUndefined();
  expect(result.content).toHaveLength(2);
  expect(result.content[1].type).toBe("image");
  const text = (result.content[0] as { text: string }).text;
  const paths = [...text.matchAll(/^- (.+?\.png) /gm)].map((m) => m[1]);
  expect(paths).toHaveLength(6);
  for (const file of paths) {
    expect(isInsideWorkspace(dir, file)).toBe(true);
    expect((await stat(file)).size).toBe(3);
  }
  expect(path.basename(paths[1])).toBe("20261113-090807-big-card-I1-2-3-4-tile-2.png");
  expect(await readFile(paths[0])).toEqual(Buffer.from([1, 2, 3]));
});

test("more than 6 MB in total also falls back to files", async () => {
  const big = pngHeader(400, 300, 1_300_000);
  const data: ScreenshotData = {
    exports: ["1:1", "1:2", "1:3", "1:4", "1:5"].map((nodeId) => ({
      nodeId,
      nodeName: "N",
      format: "PNG",
      base64: b64(big),
      width: 400,
      height: 300,
    })),
  };
  const result = await screenshotResult(data, { raw: false, dir, write, cutTiles });
  expect(written).toHaveLength(5);
  expect(result.content.filter((b) => b.type === "image")).toHaveLength(1);
});

/** Stands in for the image runner: returns a small PNG of the size asked for. */
const shrinkTo =
  (bytesOut: number, calls: number[] = []) =>
  async (_bytes: Uint8Array, _format: string, maxSidePx: number) => {
    calls.push(maxSidePx);
    const width = Math.min(maxSidePx, 1000);
    const height = Math.round(width / 2);
    const out = pngHeader(width, height, Math.max(0, bytesOut - 33));
    return { bytes: out, width, height };
  };

const imageBlocks = (result: { content: Array<{ type: string }> }) =>
  result.content.filter((b) => b.type === "image") as Array<{ type: "image"; data: string }>;

test("an image over 1.5 MB (a retry that still overshoots) is saved as a file with a fitted preview", async () => {
  const big = pngHeader(1800, 900, IMAGE_BYTES_BUDGET);
  const calls: number[] = [];
  const result = await screenshotResult(single({ base64: b64(big), width: 1800, height: 900 }), {
    raw: false,
    dir,
    write,
    cutTiles,
    shrink: shrinkTo(200_000, calls),
  });
  expect(result.isError).toBeUndefined();
  expect(written).toHaveLength(1);
  expect(written[0].bytes.length).toBe(big.length);
  const images = imageBlocks(result);
  expect(images).toHaveLength(1);
  expect(images[0].data).not.toBe(b64(big));
  expect(Buffer.from(images[0].data, "base64").length).toBeLessThanOrEqual(IMAGE_BYTES_BUDGET);
  expect(calls[0]).toBeLessThanOrEqual(2000);
  const text = (result.content[0] as { text: string }).text;
  expect(text).toContain("1.5 MB");
  expect(text).toContain("shrunk to");
});

test("an older plugin's image over 2,000 px is saved, not inlined, even when it is small in bytes", async () => {
  const data = single({ base64: b64(pngHeader(3000, 1000)), width: 3000, height: 1000 });
  delete (data.exports[0] as Record<string, unknown>).scaleUsed;
  const result = await screenshotResult(data, {
    raw: false,
    dir,
    write,
    cutTiles,
    shrink: shrinkTo(50_000),
  });
  expect(written).toHaveLength(1);
  const images = imageBlocks(result);
  expect(images).toHaveLength(1);
  expect(images[0].data).not.toBe(data.exports[0].base64);
});

test("a preview that still overshoots after shrinking is dropped, and the reply says why", async () => {
  const calls: number[] = [];
  const result = await screenshotResult(
    single({ base64: b64(pngHeader(1800, 900, IMAGE_BYTES_BUDGET)) }),
    { raw: false, dir, write, cutTiles, shrink: shrinkTo(IMAGE_BYTES_BUDGET + 1, calls) }
  );
  expect(written).toHaveLength(1);
  expect(imageBlocks(result)).toHaveLength(0);
  expect(calls.length).toBeGreaterThan(1);
  // Every retry asks for a smaller side.
  for (let i = 1; i < calls.length; i++) expect(calls[i]).toBeLessThan(calls[i - 1]);
  expect((result.content[0] as { text: string }).text).toContain("no preview is attached");
});

test("when the first image cannot be shrunk, the next one that fits is the preview", async () => {
  const small = pngHeader(400, 300);
  const data: ScreenshotData = {
    exports: [
      {
        nodeId: "1:1",
        nodeName: "Huge",
        format: "PNG",
        base64: b64(pngHeader(1800, 900, IMAGE_BYTES_BUDGET)),
      },
      {
        nodeId: "1:2",
        nodeName: "Also huge",
        format: "PNG",
        base64: b64(pngHeader(1800, 900, IMAGE_BYTES_BUDGET)),
      },
      { nodeId: "1:3", nodeName: "Card", format: "PNG", base64: b64(small) },
    ],
  };
  const tried: number[] = [];
  const result = await screenshotResult(data, {
    raw: false,
    dir,
    write,
    cutTiles,
    shrink: async (bytes) => {
      tried.push(bytes.length);
      throw new Error("helper stopped");
    },
  });
  expect(written).toHaveLength(3);
  const images = imageBlocks(result);
  expect(images).toHaveLength(1);
  expect(images[0].data).toBe(b64(small));
  expect(tried).toHaveLength(1);
  const text = (result.content[0] as { text: string }).text;
  expect(text).toContain('1:3 "Card"');
  expect(text).not.toContain("no preview is attached");
});

test("a failed shrink leaves the file saved and no preview", async () => {
  const result = await screenshotResult(
    single({ base64: b64(pngHeader(1800, 900, IMAGE_BYTES_BUDGET)) }),
    {
      raw: false,
      dir,
      write,
      cutTiles,
      shrink: async () => {
        throw new Error("helper stopped");
      },
    }
  );
  expect(result.isError).toBeUndefined();
  expect(written).toHaveLength(1);
  expect(imageBlocks(result)).toHaveLength(0);
});

test("a tile the runner could not bring under 1.5 MB is never inlined", async () => {
  const result = await screenshotResult(
    single({ width: 1440, height: 4000, tiles: fiveBands.slice(0, 2) }),
    {
      raw: false,
      dir,
      write,
      cutTiles: async (_png, tiles) =>
        tiles.map((t, i) => ({
          bytes: new Uint8Array(i === 1 ? IMAGE_BYTES_BUDGET + 1 : 1000),
          width: t.width,
          height: t.height,
        })),
      shrink: shrinkTo(10_000),
    }
  );
  expect(written).toHaveLength(2);
  expect(imageBlocks(result)).toHaveLength(1);
});

test("a failed file write returns its message, not the images", async () => {
  const tiles = [0, 1, 2, 3, 4, 5].map((i) => ({ x: 0, y: i * 50, width: 400, height: 50 }));
  const result = await screenshotResult(single({ tiles }), {
    raw: false,
    dir,
    write: async () => {
      throw new Error("disk full");
    },
    cutTiles,
  });
  expect(result.isError).toBe(true);
  const failure = (result.content[0] as { text: string }).text;
  expect(failure).toContain("disk full");
  expect(failure).toContain("Free some disk space");
});

const bigCut =
  (size: number) => async (_png: Uint8Array, tiles: Array<{ width: number; height: number }>) =>
    tiles.map((t) => ({ bytes: new Uint8Array(size), width: t.width, height: t.height }));
const fiveBands = [0, 1, 2, 3, 4].map((i) => ({ x: 0, y: i * 2000, width: 1440, height: 2000 }));

test("five 1.2 MB tiles stay inline: the call budget counts raw bytes, not base64", async () => {
  const result = await screenshotResult(single({ width: 1440, height: 10000, tiles: fiveBands }), {
    raw: false,
    dir,
    write,
    cutTiles: bigCut(1_200_000),
  });
  expect(written).toHaveLength(0);
  expect(result.content.filter((b) => b.type === "image")).toHaveLength(5);
});

test("the metadata line prefers the header's pixels over the plugin's width and height", async () => {
  const result = await screenshotResult(single({ width: 200, height: 150 }), {
    raw: false,
    dir,
    write,
    cutTiles,
  });
  const text = (result.content[0] as { text: string }).text;
  expect(text).toContain("400×300");
  expect(text).not.toContain("200×150");
});

test("the fallback skips a preview over the per-image budget it cannot shrink, and says why", async () => {
  const result = await screenshotResult(single({ width: 1440, height: 10000, tiles: fiveBands }), {
    raw: false,
    dir,
    write,
    cutTiles: bigCut(IMAGE_BYTES_BUDGET + 1),
  });
  expect(written).toHaveLength(5);
  expect(result.content.filter((b) => b.type === "image")).toHaveLength(0);
  const text = (result.content[0] as { text: string }).text;
  expect(text).toContain("no preview is attached");
  expect(text).not.toContain("follows as a preview");
});

test("the fallback's preview is shrunk to the per-image budget, not just the call budget", async () => {
  const result = await screenshotResult(single({ width: 1440, height: 10000, tiles: fiveBands }), {
    raw: false,
    dir,
    write,
    cutTiles: bigCut(IMAGE_BYTES_BUDGET + 1),
    shrink: shrinkTo(300_000),
  });
  expect(written).toHaveLength(5);
  const images = imageBlocks(result);
  expect(images).toHaveLength(1);
  expect(Buffer.from(images[0].data, "base64").length).toBeLessThanOrEqual(IMAGE_BYTES_BUDGET);
});

// The preview of a tiled screenshot is one band of it, not "the first image" of the call.
test("a tiled screenshot's preview names its tile and node", async () => {
  const tiles = [0, 1, 2, 3, 4, 5].map((i) => ({ x: 0, y: i * 50, width: 400, height: 50 }));
  const plain = await screenshotResult(
    single({ nodeId: "1:9", nodeName: "Long", width: 400, height: 300, tiles }),
    { raw: false, dir, write, cutTiles }
  );
  const text = (plain.content[0] as { text: string }).text;
  expect(text).toContain('Tile 1 of 6 of 1:9 "Long" follows as a preview');
  expect(text).not.toContain("The first image");

  const shrunk = await screenshotResult(
    single({ nodeId: "1:9", nodeName: "Long", width: 1440, height: 10000, tiles: fiveBands }),
    { raw: false, dir, write, cutTiles: bigCut(IMAGE_BYTES_BUDGET + 1), shrink: shrinkTo(300_000) }
  );
  const shrunkText = (shrunk.content[0] as { text: string }).text;
  expect(shrunkText).toContain('Tile 1 of 5 of 1:9 "Long" follows as a preview, shrunk to');
  expect(shrunkText).toContain("its file holds that tile at full size");
  expect(shrunkText).not.toContain("the full image");
});

test("an untiled screenshot's preview is still called the first image", async () => {
  const result = await screenshotResult(
    {
      exports: ["1:1", "1:2", "1:3", "1:4", "1:5"].map((nodeId) => ({
        nodeId,
        nodeName: "N",
        format: "PNG",
        base64: b64(pngHeader(400, 300, 1_300_000)),
        width: 400,
        height: 300,
      })),
    },
    { raw: false, dir, write, cutTiles }
  );
  expect((result.content[0] as { text: string }).text).toContain(
    "The first image follows as a preview."
  );
});

test("scale is rounded to two decimals", async () => {
  const result = await screenshotResult(single({ scaleUsed: 1.388888 }), {
    raw: false,
    dir,
    write,
    cutTiles,
  });
  const text = (result.content[0] as { text: string }).text;
  expect(text).toContain("scale 1.39");
  expect(text).not.toContain("1.388");
});

test("a tile the runner shrank reports its true scale", async () => {
  const result = await screenshotResult(
    single({
      scaleUsed: 1,
      width: 1000,
      height: 1000,
      tiles: [
        { x: 0, y: 0, width: 1000, height: 500 },
        { x: 0, y: 500, width: 1000, height: 500 },
      ],
    }),
    {
      raw: false,
      dir,
      write,
      cutTiles: async () => [
        { bytes: Uint8Array.from([1]), width: 1000, height: 500 },
        { bytes: Uint8Array.from([1]), width: 500, height: 250 },
      ],
    }
  );
  expect((result.content[0] as { text: string }).text).toContain("scale 1,");
  expect((result.content[2] as { text: string }).text).toContain("scale 0.5,");
});

test("a 40 MP refusal from an old plugin says to relaunch it; a current plugin gets the child-frame advice", async () => {
  const side = Math.ceil(Math.sqrt(MAX_SOURCE_PIXELS)) + 1;
  const old = single({ base64: b64(pngHeader(side, side)) });
  delete (old.exports[0] as Record<string, unknown>).scaleUsed;
  const oldText = (
    (await screenshotResult(old, { raw: false, dir, write, cutTiles })).content[0] as {
      text: string;
    }
  ).text;
  expect(oldText).toContain(
    "Relaunch the Figma Design Relay plugin in that file; it is older than the relay."
  );
  const current = single({ base64: b64(pngHeader(side, side)) });
  const text = (
    (await screenshotResult(current, { raw: false, dir, write, cutTiles })).content[0] as {
      text: string;
    }
  ).text;
  expect(text).toContain("child frame");
  expect(text).not.toContain("Relaunch");
});
