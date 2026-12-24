import { beforeEach, describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { ImageRunner, type HelperLike } from "./image-runner.js";
import { writeScreenshotFile } from "./save-files.js";
import {
  fitImage,
  IMAGE_BYTES_BUDGET,
  screenshotResult,
  type ScreenshotOptions,
} from "./screenshot-result.js";
import { callTool, fakeNode, tempDir, textOf } from "./testing/harness.js";
import { jpeg, png, toBase64 } from "./testing/images.js";

/** A PNG of a size in pixels and in bytes. */
const image = (width: number, height: number, bytes = 0) =>
  Uint8Array.from([...png(width, height), ...new Uint8Array(Math.max(0, bytes - 33))]);
const BIG = image(1800, 900, IMAGE_BYTES_BUDGET + 1);

const shot = (bytes = image(400, 300), more: object = {}) => ({
  ...{ nodeId: "1:2", nodeName: "Card", format: "PNG", base64: toBase64(bytes), scaleUsed: 2 },
  ...more,
});
const bands = (count: number, width = 400, height = 50) =>
  Array.from({ length: count }, (_, i) => ({ x: 0, y: i * height, width, height }));

let written: { file: string; size: number }[];
let shrinks: number[];
beforeEach(() => {
  written = [];
  shrinks = [];
});

/** One reply, over image helpers that cut 3-byte tiles and can't shrink unless told to. */
const reply = async (exports: object[], options: Partial<ScreenshotOptions> = {}) => {
  const result = await screenshotResult(
    { exports },
    {
      dir: "shots",
      write: async (file, bytes) => (written.push({ file, size: bytes.length }), file),
      cutTiles: async (_png, tiles) =>
        tiles.map(({ width, height }) => ({ bytes: new Uint8Array(3), width, height })),
      shrink: () => Promise.reject(new Error("helper stopped")),
      now: new Date(2026, 10, 13, 9, 8, 7),
      ...options,
    }
  );
  const images = result.content.flatMap((block) => (block.type === "image" ? [block.data] : []));
  return { ...result, images, text: textOf(result) };
};
const cutTo =
  (...sizes: number[]): ScreenshotOptions["cutTiles"] =>
  async (_png, tiles) =>
    tiles.map(({ width, height }, i) => ({
      bytes: new Uint8Array(sizes[i] ?? sizes[0]),
      width,
      height,
    }));
const shrinkTo =
  (bytes: number): ScreenshotOptions["shrink"] =>
  async (_bytes, _format, side) => {
    shrinks.push(side);
    const width = Math.min(side, 1000);
    return { bytes: image(width, width / 2, bytes), width, height: width / 2 };
  };

describe("images that fit a reply", () => {
  test("each is a line and an image, with the header's own pixels", async () => {
    const jpg = jpeg(40, 30);
    const { content } = await reply([
      shot(undefined, { width: 200, height: 150, scaleUsed: 1.388888 }),
      // An older plugin names no scale or size.
      shot(jpg, { format: "JPG", scaleUsed: undefined }),
    ]);
    expect(content).toEqual([
      { type: "text", text: '1:2 "Card", 400×300, scale 1.39' },
      { type: "image", data: toBase64(image(400, 300)), mimeType: "image/png" },
      { type: "text", text: '1:2 "Card", 40×30' },
      { type: "image", data: toBase64(jpg), mimeType: "image/jpeg" },
    ]);
  });

  test("a tall one is cut in reading order, each tile with its true scale", async () => {
    const tiles = bands(5, 1000, 500);
    let asked: unknown;
    const { content, images } = await reply([shot(undefined, { tiles, scaleUsed: 1 })], {
      cutTiles: async (_png, rects) => {
        asked = rects;
        const half = { bytes: new Uint8Array(1), width: 500, height: 250 };
        return rects.map(({ width, height }, i) => (i ? { ...half, width, height } : half));
      },
    });
    expect(asked).toEqual(tiles);
    expect(images).toHaveLength(5);
    expect(content[0]).toMatchObject({ text: '1:2 "Card", 500×250, scale 0.5, tile 1 of 5' });
    expect(content[2]).toMatchObject({ text: '1:2 "Card", 1000×500, scale 1, tile 2 of 5' });
  });

  // The budget counts raw bytes: as base64 these would pass 6 MB.
  test("five images of 6 MB in all still do", async () => {
    const tiles = bands(5);
    expect(
      (await reply([shot(undefined, { tiles })], { cutTiles: cutTo(1_200_000) })).images
    ).toHaveLength(5);
    expect(written).toEqual([]);
  });

  test("an SVG, or anything but a list of exports, stays JSON text", async () => {
    const svg = { nodeId: "1:2", nodeName: "Logo", format: "SVG", base64: "PHN2Zy8+" };
    expect((await reply([shot(), svg])).content).toEqual([
      { type: "text", text: JSON.stringify({ exports: [shot(), svg] }) },
    ]);
  });
});

test("one too large to decode is refused from its header, for an older plugin too", async () => {
  const never = () => Promise.reject(new Error("should not decode"));
  for (const [bytes, format, more, size] of [
    [image(8000, 6000), "PNG", { tiles: bands(2) }, "8000×6000 px (48.0 million pixels)"],
    [jpeg(8000, 6000), "JPG", {}, "8000×6000 px"],
    [image(1000, 40_000), "PNG", {}, "1000×40000 px"],
  ] as const) {
    const { isError, text } = await reply([shot(bytes, { format, ...more })], { cutTiles: never });
    expect(isError).toBe(true);
    expect(text).toStartWith(`1:2 "Card" exports at ${size}`);
    expect(text).toContain("32,767 px on a side (Figma's own limit) and 40 million pixels");
    expect(text).toEndWith("Export a child frame, or pass a smaller scale.");
    const old = await reply([shot(bytes, { format, scaleUsed: undefined })]);
    expect(old.text).toEndWith(
      "Relaunch the Figma Design Relay plugin in that file; it is older than the relay."
    );
  }
  expect(
    await fitImage({ bytes: image(8000, 6000), format: "PNG", width: 8000 }, never)
  ).toBeNull();
});

test("a cut that fails gives its message and the size, not the whole image", async () => {
  const { isError, content, text } = await reply([shot(undefined, { tiles: bands(2) })], {
    cutTiles: () => Promise.reject(new Error("The image helper ran out of time.")),
  });
  expect([isError, content.length]).toEqual([true, 1]);
  expect(text).toBe(
    'The image helper ran out of time. (1:2 "Card" exports at 400×300 px.) Retry; if it fails again, use a smaller scale, screenshot a child frame, or use save_screenshots to save it as a file.'
  );
});

describe("images too much for one reply become files, with one preview", () => {
  test("six tiles: each file named by time, layer and tile", async () => {
    const wide = { nodeName: "Big: Card!", nodeId: "I1:2;3:4", tiles: bands(6) };
    const { images, text } = await reply([shot(undefined, wide)]);
    expect(images).toHaveLength(1);
    const name = path.join("shots", "20261113-090807-big-card-I1-2-3-4-tile-");
    expect(written).toEqual([1, 2, 3, 4, 5, 6].map((n) => ({ file: `${name}${n}.png`, size: 3 })));
    const [head, first] = text.split("\n");
    expect(head).toBe(
      '6 images (0.0 MB) were too much for one reply, so they were saved as files. Tile 1 of 6 of I1:2;3:4 "Big: Card!" follows as a preview.'
    );
    expect(first).toBe(
      `- ${name}1.png (3 bytes) I1:2;3:4 "Big: Card!", 400×50, scale 2, tile 1 of 6`
    );
  });

  test("over 6 MB in all", async () => {
    const { images, text } = await reply(new Array(5).fill(shot(image(400, 300, 1_300_000))));
    expect(written).toHaveLength(5);
    expect(images).toHaveLength(1);
    expect(text).toStartWith(
      "5 images (6.5 MB) were too much for one reply, so they were saved as files. The first image follows as a preview."
    );
  });

  test("one over 1.5 MB or 2,000 px: the file is whole, the preview shrunk", async () => {
    for (const bytes of [BIG, image(3000, 1000)]) {
      const { images, text } = await reply([shot(bytes)], { shrink: shrinkTo(200_000) });
      expect(written.pop()!.size).toBe(bytes.length);
      expect(images).toEqual([toBase64(image(1000, 500, 200_000))]);
      expect(shrinks.pop()).toBe(Math.min(2000, bytes === BIG ? 1800 : 3000));
      expect(text).toStartWith(
        "An image is over the per-image limit (1.5 MB and 2,000 px on a side), so it was saved as files instead of being returned inline. The first image follows as a preview, shrunk to 1000×500; the file holds the full image."
      );
    }
    const tiled = shot(undefined, { tiles: bands(2) });
    const { text } = await reply([tiled], { shrink: shrinkTo(9), cutTiles: cutTo(1_500_001) });
    expect(text).toContain("2 images are over the per-image limit");
    expect(text).toContain(
      'Tile 1 of 2 of 1:2 "Card" follows as a preview, shrunk to 400×200; its file holds that tile at full size, and each other tile is in its own file.'
    );
  });

  test("a first image that can't be shrunk leaves the preview to a later one that fits", async () => {
    const small = image(400, 300);
    const { images, text } = await reply([shot(BIG), shot(BIG), shot(small, { nodeId: "1:3" })]);
    expect(images).toEqual([toBase64(small)]);
    expect(text).toContain(
      'The first image could not be shrunk to fit, so 1:3 "Card", 400×300, scale 2 follows as the preview.'
    );
  });

  test("with nothing that fits there is none, after three ever smaller tries", async () => {
    const { images, text } = await reply([shot(BIG)], { shrink: shrinkTo(IMAGE_BYTES_BUDGET + 1) });
    expect(images).toEqual([]);
    expect(shrinks).toHaveLength(3);
    expect(shrinks).toEqual([...new Set(shrinks)].sort((a, b) => b - a));
    expect(written).toHaveLength(1);
    expect(text).toContain("so no preview is attached. Read the files you need.");
  });

  test("a file that can't be written is an error naming those already saved", async () => {
    const { isError, content, text } = await reply(new Array(6).fill(shot()), {
      write: async (file) => {
        if (written.length === 1) throw new Error("disk full");
        written.push({ file, size: 0 });
        return file;
      },
    });
    expect([isError, content.length]).toEqual([true, 1]);
    expect(text).toMatch(/could not be saved: disk full\.\nAlready written:\n- .*\nFree some disk/);
  });
});

describe("the get_screenshot tool", () => {
  const dir = tempDir({ chdir: true });
  const answer = { exports: [shot()] };
  const take = (args: object, data: object = answer, imageRunner?: any) => {
    const node = fakeNode(() => ({ data, notice: "used another file" }));
    const args_ = { nodeIds: ["1:2"], ...args };
    return callTool(node, "get_screenshot", args_, { imageRunner }).then((result) => ({
      result,
      sent: node.sent,
    }));
  };

  test("asks for tiles, and shows the notice; raw: true is the plugin's own answer", async () => {
    const shown = await take({ format: "PNG", scale: 0 });
    expect(shown.sent[0]).toMatchObject({ params: { format: "PNG", fit: "tiles" } });
    expect(shown.sent[0].params).not.toHaveProperty("scale");
    expect(shown.result.content.map(({ type }) => type)).toEqual(["text", "image", "text"]);
    const raw = await take({ raw: true });
    expect(raw.sent[0].params).toEqual({});
    expect(raw.result.content[0]).toEqual({ type: "text", text: JSON.stringify(answer) });
  });

  test("a repeat in the same second, or a node asked for twice, never overwrites a file", async () => {
    const options = { dir: dir.file("figma-screenshots"), write: writeScreenshotFile };
    await reply(new Array(6).fill(shot()), options);
    const again = await reply(new Array(6).fill(shot()), options);
    expect(again.text).toContain("-12.png");
    expect(await readdir(options.dir)).toHaveLength(12);
  });

  test("an empty answer is an error, never a malformed reply", async () => {
    const { result } = await take({}, null as any);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("without a screenshot");
  });

  // The export waits in relay memory for the image helper. SVG and PDF never go there.
  test("takes an image place before the plugin is asked, and gives it back", async () => {
    let held = 0;
    const free = { reserve: () => (held++, { release: () => held-- }) };
    await take({}, answer, free);
    await take({}, { exports: [shot(undefined, { tiles: bands(2) })] }, free);
    expect(held).toBe(0);
    const hang = () => ({ on() {}, send() {}, kill() {} }) as unknown as HelperLike;
    const full = new ImageRunner({ spawn: hang, maxJobs: 0 });
    const busy = await take({}, answer, full);
    expect(textOf(busy.result)).toContain("busy");
    expect(busy.sent).toEqual([]);
    for (const format of ["SVG", "PDF"]) {
      expect((await take({ format }, { exports: [] }, full)).result.isError).toBeUndefined();
    }
  });
});
