import { describe, expect, test } from "bun:test";
import {
  DEFAULT_BUDGET,
  MAX_EXPORT_MESSAGE_BYTES,
  MAX_FULL_EXPORT_BYTES,
  MAX_TILED_EXPORT_BYTES,
  MAX_TILED_PIXELS,
  MAX_TILED_SIDE_PX,
  bandTiles,
  createTotalGuard,
  encodedSize,
  gridTiles,
  exportFitted,
  exportWithinBudget,
  fitScale,
  planTiles,
  readPngSize,
  utf8Length,
} from "./screenshot-budget";

describe("fitScale", () => {
  test("small frame keeps the requested scale", () => {
    expect(fitScale(400, 300, 2, DEFAULT_BUDGET)).toBe(2);
  });

  test("1440x900 at 2 drops to 2000/1440", () => {
    expect(fitScale(1440, 900, 2, DEFAULT_BUDGET)).toBeCloseTo(2000 / 1440, 10);
  });
});

// The relay decodes an export to cut its tiles, and it decodes nothing over 32,767 px on a side
// (Figma's own decode limit) as well as 40 million pixels. A plan must fit both.
describe("planTiles and the 32,767 px side limit", () => {
  test("a very tall frame is scaled so its export is at most 32,767 px tall", () => {
    // 1,000×60,000 is 60 MP: the pixel cap alone allows 48,990 px of height.
    const { scale, tiles } = planTiles(1000, 60000, 1, DEFAULT_BUDGET);
    expect(Math.round(60000 * scale)).toBeLessThanOrEqual(MAX_TILED_SIDE_PX);
    expect(Math.round(1000 * scale) * Math.round(60000 * scale)).toBeLessThanOrEqual(
      MAX_TILED_PIXELS
    );
    const bottom = Math.max(...tiles.map((tile) => tile.y + tile.height));
    expect(bottom).toBeLessThanOrEqual(MAX_TILED_SIDE_PX);
  });

  test("a frame that would drop under half size to fit the side limit is refused, naming it", () => {
    // 400×200,000 is only 80 MP, but 200,000 px tall: half size is still 100,000 px.
    expect(() => planTiles(400, 200000, 1, DEFAULT_BUDGET, "Feed (1:2)")).toThrow(/32,767 px/);
  });

  // Round 6: 100 × 65,534.8 at half scale rounds to 50 × 32,767, inside both limits, but the
  // unrounded side cap (just under 0.5) refused it and blamed the 40 MP limit.
  // Round 7: the band width lowered the scale to 0.4 and the 40 MP cap then forced 0.283; a
  // check on the lowered scale took that for the caller's own choice and planned it silently.
  test("a default request the limits force under half scale is refused (5000 × 100000)", () => {
    expect(() => planTiles(5000, 100000, 1, DEFAULT_BUDGET)).toThrow(/Even at half size/);
  });

  test("a caller's explicit sub-half scale is still honoured", () => {
    // 0.25 keeps 5000 × 100000 at 1250 × 25000: inside both limits, so nothing is forced.
    const plan = planTiles(5000, 100000, 0.25, DEFAULT_BUDGET);
    expect(plan.scale).toBeCloseTo(0.25, 10);
    // And when the caller asked for under half, a further nudge by the limits is not a refusal.
    expect(planTiles(5000, 100000, 0.3, DEFAULT_BUDGET).scale).toBeLessThan(0.3);
  });

  test("a fractional size that fits at half scale once rounded is planned, not refused", () => {
    const plan = planTiles(100, 65534.8, 1, DEFAULT_BUDGET);
    expect(plan.scale).toBeGreaterThanOrEqual(0.5);
    expect(Math.round(65534.8 * plan.scale)).toBeLessThanOrEqual(MAX_TILED_SIDE_PX);
    const bottom = Math.max(...plan.tiles.map((tile) => tile.y + tile.height));
    expect(bottom).toBeLessThanOrEqual(MAX_TILED_SIDE_PX);
  });

  test("a refusal names only the limit the rounded half-size export breaks", () => {
    // 100 × 65,540 at half scale is 50 × 32,770: over the side limit, far under 40 MP.
    let message = "";
    try {
      planTiles(100, 65540, 1, DEFAULT_BUDGET);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("32,767 px on a side");
    expect(message).not.toContain("40 million");
  });

  test("the side limit is 32,767 px", () => {
    expect(MAX_TILED_SIDE_PX).toBe(32_767);
  });
});

describe("planTiles", () => {
  test("a frame that is not tall gets one tile at the fitted scale", () => {
    const plan = planTiles(1440, 900, 2, DEFAULT_BUDGET);
    expect(plan.scale).toBeCloseTo(2000 / 1440, 10);
    expect(plan.tiles).toEqual([{ x: 0, y: 0, width: 2000, height: 1250 }]);
  });

  test("1440x9000 at 2 tiles at scale 1 into five bands covering every pixel once", () => {
    const { scale, tiles } = planTiles(1440, 9000, 2, DEFAULT_BUDGET);
    expect(scale).toBe(1);
    expect(tiles).toHaveLength(5);
    const exportW = Math.round(1440 * scale);
    const exportH = Math.round(9000 * scale);
    expect(tiles.length).toBe(Math.ceil((9000 * scale) / 2000));
    let nextY = 0;
    for (const tile of tiles) {
      expect(tile.x).toBe(0);
      expect(tile.width).toBe(exportW);
      expect(tile.y).toBe(nextY);
      expect(tile.height).toBeGreaterThan(0);
      expect(tile.height).toBeLessThanOrEqual(2000);
      nextY += tile.height;
    }
    expect(nextY).toBe(exportH);
  });

  test("tiled exports never go above scale 1", () => {
    expect(planTiles(1440, 9000, 3, DEFAULT_BUDGET).scale).toBe(1);
    expect(planTiles(1440, 9000, 0.75, DEFAULT_BUDGET).scale).toBe(0.75);
  });

  test("tiles are in reading order", () => {
    const { tiles } = planTiles(1440, 9000, 2, DEFAULT_BUDGET);
    for (let i = 1; i < tiles.length; i++) {
      expect(tiles[i].y).toBeGreaterThan(tiles[i - 1].y);
    }
  });

  test("1440x30000 at 2 lowers the scale so the export stays within 40 million pixels", () => {
    const { scale, tiles } = planTiles(1440, 30000, 2, DEFAULT_BUDGET);
    expect(scale).toBeLessThan(1);
    expect(scale).toBeGreaterThanOrEqual(0.5);
    const total = tiles.reduce((sum, t) => sum + t.width * t.height, 0);
    expect(total).toBeLessThanOrEqual(MAX_TILED_PIXELS);
  });

  test("1440x120000 is refused with the child-layer step", () => {
    expect(() => planTiles(1440, 120000, 2, DEFAULT_BUDGET)).toThrow(
      "This frame is 1440×120000. Even at half size it is over 32,767 px on a side (the most Figma and the relay decode) and 40 million pixels, too large to cut into tiles. Screenshot a child layer instead, or pass a scale under 0.5."
    );
  });

  test("a layer with no child layers is told only to pass a scale under half", () => {
    expect(() => planTiles(14000, 14000, 2, DEFAULT_BUDGET, '"Art" (1:3)', false)).toThrow(
      /^"Art" \(1:3\) is 14000×14000\. Even at half size it is over 40 million pixels, too large to cut into tiles\. Pass a scale under 0\.5 instead\.$/
    );
    // The advice holds: under half, the same layer is planned.
    expect(planTiles(14000, 14000, 0.4, DEFAULT_BUDGET, '"Art" (1:3)', false).scale).toBeLessThan(
      0.5
    );
  });

  test("a refusal names the node when the caller gives a subject", () => {
    expect(() => planTiles(1440, 120000, 2, DEFAULT_BUDGET, '"Long page" (1:2)')).toThrow(
      '"Long page" (1:2) is 1440×120000. Even at half size'
    );
  });

  test("20000x2000 board tiles as a grid at 0.5", () => {
    const { scale, tiles } = planTiles(20000, 2000, 2, DEFAULT_BUDGET);
    expect(scale).toBe(0.5);
    // 10000x1000 export: five cells across, one row.
    expect(tiles).toHaveLength(5);
    expect(tiles[0]).toEqual({ x: 0, y: 0, width: 2000, height: 1000 });
  });

  test("grid tiles cover every pixel once in reading order", () => {
    const { scale, tiles } = planTiles(9000, 6000, 2, DEFAULT_BUDGET);
    expect(scale).toBe(0.5);
    const exportW = 4500;
    const exportH = 3000;
    expect(tiles).toHaveLength(6);
    const covered = new Set<string>();
    let area = 0;
    for (const t of tiles) {
      expect(t.width).toBeLessThanOrEqual(2000);
      expect(t.height).toBeLessThanOrEqual(2000);
      area += t.width * t.height;
      covered.add(`${t.x},${t.y}`);
    }
    expect(area).toBe(exportW * exportH);
    expect(covered.size).toBe(6);
    for (let i = 1; i < tiles.length; i++) {
      const a = tiles[i - 1];
      const b = tiles[i];
      expect(b.y > a.y || (b.y === a.y && b.x > a.x)).toBe(true);
    }
    expect(tiles.map((t) => [t.x, t.y])).toEqual([
      [0, 0],
      [2000, 0],
      [4000, 0],
      [0, 2000],
      [2000, 2000],
      [4000, 2000],
    ]);
  });

  test("a grid honours a smaller requested scale and refuses when the cap forces it under half", () => {
    expect(planTiles(20000, 2000, 0.25, DEFAULT_BUDGET).scale).toBe(0.25);
    expect(() => planTiles(30000, 8000, 2, DEFAULT_BUDGET)).toThrow("Even at half size");
  });

  test("a 1440x900 frame stays one image", () => {
    expect(planTiles(1440, 900, 2, DEFAULT_BUDGET).tiles).toHaveLength(1);
    expect(planTiles(4000, 1000, 2, DEFAULT_BUDGET).tiles).toHaveLength(1);
  });

  test("a small requested scale on a tall frame is honoured", () => {
    const { scale, tiles } = planTiles(1440, 9000, 0.25, DEFAULT_BUDGET);
    expect(scale).toBe(0.25);
    expect(tiles).toEqual([
      { x: 0, y: 0, width: 360, height: 2000 },
      { x: 0, y: 2000, width: 360, height: 250 },
    ]);
  });

  test("the rounding loop keeps a borderline frame within 40 million pixels", () => {
    const capScale = Math.sqrt(MAX_TILED_PIXELS / (1440 * 30000));
    // Without the loop this size rounds up to 40,011,048 pixels.
    expect(Math.round(1440 * capScale) * Math.round(30000 * capScale)).toBeGreaterThan(
      MAX_TILED_PIXELS
    );
    const { scale, tiles } = planTiles(1440, 30000, 2, DEFAULT_BUDGET);
    expect(scale).toBeLessThan(capScale);
    const total = tiles.reduce((sum, t) => sum + t.width * t.height, 0);
    expect(total).toBeLessThanOrEqual(MAX_TILED_PIXELS);
  });

  test("the last band is shorter", () => {
    const { tiles } = planTiles(1440, 9000, 2, DEFAULT_BUDGET);
    const last = tiles[tiles.length - 1];
    expect(last.height).toBeLessThan(2000);
    expect(tiles[0].height).toBe(2000);
  });
});

const sized = (n: number) => new Uint8Array(n);
const budget15 = { maxSidePx: 2000, maxBytes: 1_500_000 };

describe("exportWithinBudget", () => {
  test("under budget exports once", async () => {
    const scales: number[] = [];
    const result = await exportWithinBudget(
      async (s) => {
        scales.push(s);
        return sized(1000);
      },
      2,
      budget15
    );
    expect(scales).toEqual([2]);
    expect(result.scaleUsed).toBe(2);
  });

  test("over budget re-exports once at the reduced scale", async () => {
    const scales: number[] = [];
    const sizes = [3_000_000, 1_000_000];
    const result = await exportWithinBudget(
      async (s) => {
        scales.push(s);
        return sized(sizes[scales.length - 1]);
      },
      2,
      budget15
    );
    expect(scales).toHaveLength(2);
    expect(scales[1]).toBeCloseTo(2 * Math.sqrt(1.5 / 3) * 0.9, 10);
    expect(result.scaleUsed).toBe(scales[1]);
    expect(result.bytes.length).toBe(1_000_000);
  });

  test("never exports a third time", async () => {
    let calls = 0;
    const result = await exportWithinBudget(
      async () => {
        calls++;
        return sized(3_000_000);
      },
      2,
      budget15
    );
    expect(calls).toBe(2);
    expect(result.bytes.length).toBe(3_000_000);
  });
});

const pngHeader = (width: number, height: number) => {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
};

describe("readPngSize", () => {
  test("reads width and height from the IHDR header", () => {
    expect(readPngSize(pngHeader(2000, 12345))).toEqual({ width: 2000, height: 12345 });
  });

  test("returns null for bytes that are not a PNG", () => {
    expect(readPngSize(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(readPngSize(new Uint8Array(40))).toBeNull();
  });
});

describe("bandTiles", () => {
  test("cuts full-width bands with a shorter last one", () => {
    expect(bandTiles(1000, 4500, 2000)).toEqual([
      { x: 0, y: 0, width: 1000, height: 2000 },
      { x: 0, y: 2000, width: 1000, height: 2000 },
      { x: 0, y: 4000, width: 1000, height: 500 },
    ]);
  });
});

describe("gridTiles", () => {
  test("cuts row-major cells with shorter last column and row", () => {
    expect(gridTiles(2500, 2200, 2000)).toEqual([
      { x: 0, y: 0, width: 2000, height: 2000 },
      { x: 2000, y: 0, width: 500, height: 2000 },
      { x: 0, y: 2000, width: 2000, height: 200 },
      { x: 2000, y: 2000, width: 500, height: 200 },
    ]);
  });
});

describe("createTotalGuard", () => {
  test("lets exports through until the running total passes the cap, then names the count", () => {
    const add = createTotalGuard(3);
    add(MAX_TILED_EXPORT_BYTES / 2);
    add(MAX_TILED_EXPORT_BYTES / 2);
    expect(() => add(2_000_000)).toThrow(
      "These 3 layers export to 62 MB together, too large to send at once. Screenshot them in separate calls."
    );
  });

  // The socket carries base64 (a third larger) and each export's details, not the raw bytes.
  // The guard's limit is 1 MB under the socket's 100 MiB, leaving room for the reply's wrapping.
  test("refuses a reply past the guard's limit, even under the byte cap", () => {
    const add = createTotalGuard(2, MAX_FULL_EXPORT_BYTES, false);
    add(70_000_000, 200);
    expect(() => add(1_000_000, 10_000_000)).toThrow(
      "These 2 layers come to 105 MB to send together, too large to send at once. Screenshot them in separate calls."
    );
    expect(70_000_000 + 1_000_000).toBeLessThan(MAX_FULL_EXPORT_BYTES);
  });

  // Refused before the rest are exported, so the size covers only the frames measured so far.
  test("a refusal partway through names how many frames it measured", () => {
    const bytes = createTotalGuard(3);
    bytes(MAX_TILED_EXPORT_BYTES);
    expect(() => bytes(2_000_000)).toThrow(
      "The first 2 of these 3 layers already export to 62 MB together, too large to send at once. Screenshot them in separate calls."
    );
    const message = createTotalGuard(3, MAX_FULL_EXPORT_BYTES, false);
    message(70_000_000, 200);
    expect(() => message(1_000_000, 10_000_000)).toThrow(
      "The first 2 of these 3 layers already come to 105 MB to send together, too large to send at once. Screenshot them in separate calls."
    );
  });

  // Wherever it sits in the batch, a frame over a limit by itself gets the one-frame advice.
  test("a later frame too large on its own is named, with the one-frame advice", () => {
    const bytes = createTotalGuard(3, MAX_FULL_EXPORT_BYTES, true);
    bytes(1_000_000, 0, "1:1");
    expect(() => bytes(76_000_000, 0, "1:2")).toThrow(
      "Layer 1:2 is 76 MB on its own, too large to send. Export a child layer, or pass a smaller scale."
    );
    const message = createTotalGuard(3, MAX_FULL_EXPORT_BYTES, false);
    message(1_000, 100, "1:1");
    expect(() => message(74_000_000, 6_000_000, "1:2")).toThrow(
      "Layer 1:2 comes to 105 MB to send on its own, too large to send. Export a child layer."
    );
  });

  // Separate calls would not help a frame too large on its own, so it gets the one-frame advice.
  test("a first frame too large on its own is named alone, with the one-frame advice", () => {
    const bytes = createTotalGuard(3, MAX_FULL_EXPORT_BYTES, true);
    expect(() => bytes(76_000_000)).toThrow(
      "Layer 1 of these 3 is 76 MB on its own, too large to send. Export a child layer, or pass a smaller scale."
    );
    const message = createTotalGuard(3, MAX_FULL_EXPORT_BYTES, false);
    expect(() => message(74_000_000, 6_000_000)).toThrow(
      "Layer 1 of these 3 comes to 105 MB to send on its own, too large to send. Export a child layer."
    );
  });

  test("a single export over the message limit is refused with the same advice", () => {
    const add = createTotalGuard(1, MAX_FULL_EXPORT_BYTES, true);
    expect(() => add(74_000_000, 6_000_000)).toThrow(
      "This export comes to 105 MB to send, too large to send. Export a child layer, or pass a smaller scale."
    );
  });

  test("a layer with no children is told what it can do instead", () => {
    const vector = createTotalGuard(1, MAX_FULL_EXPORT_BYTES, false);
    expect(() => vector(76_000_000, 0, "1:3", false)).toThrow(
      "Layer 1:3 is 76 MB, too large to send. It has no child layers to export instead: export it as PNG or JPG at a smaller scale."
    );
    const raster = createTotalGuard(1, MAX_FULL_EXPORT_BYTES, true);
    expect(() => raster(76_000_000, 0, "1:3", false)).toThrow(
      "Layer 1:3 is 76 MB, too large to send. Pass a smaller scale."
    );
  });

  test("the message limit leaves room under the socket's 100 MiB", () => {
    expect(MAX_EXPORT_MESSAGE_BYTES).toBeLessThan(100 * 1024 * 1024);
    expect(encodedSize(MAX_FULL_EXPORT_BYTES)).toBeLessThan(MAX_EXPORT_MESSAGE_BYTES);
  });
});

describe("encodedSize and utf8Length", () => {
  test("base64 rounds up to whole groups of four", () => {
    expect([0, 1, 2, 3, 4].map(encodedSize)).toEqual([0, 4, 4, 4, 8]);
  });

  test("counts the bytes a name takes in UTF-8, not its characters", () => {
    expect(utf8Length("a")).toBe(1);
    expect(utf8Length("é")).toBe(2);
    expect(utf8Length("€")).toBe(3);
    expect(utf8Length("😀")).toBe(4);
    // An unpaired half is sent as the replacement character, three bytes.
    expect(utf8Length("\ud83d")).toBe(3);
    expect(utf8Length("a\ude00b")).toBe(5);
    expect(utf8Length("\ude00\ud83d")).toBe(6);
    expect(utf8Length('{"nodeName":"Card é"}')).toBe(22);
  });
});

describe("exportFitted", () => {
  const base = { budget: DEFAULT_BUDGET };

  test("single lowers the scale to fit the longer side", async () => {
    const scales: number[] = [];
    const result = await exportFitted({
      ...base,
      width: 1440,
      height: 900,
      requested: 2,
      format: "PNG",
      fit: "single",
      exportAt: async (s) => {
        scales.push(s);
        return pngHeader(2000, 1250);
      },
    });
    expect(scales[0]).toBeCloseTo(2000 / 1440, 10);
    expect(result).toMatchObject({ width: 2000, height: 1250 });
    expect(result.tiles).toBeUndefined();
  });

  test("tiles on a tall frame exports once and reports bands over the real height", async () => {
    const scales: number[] = [];
    const result = await exportFitted({
      ...base,
      width: 1440,
      height: 9000,
      requested: 2,
      format: "PNG",
      fit: "tiles",
      exportAt: async (s) => {
        scales.push(s);
        return pngHeader(2000, 12501);
      },
    });
    expect(scales).toHaveLength(1);
    expect(result.width).toBe(2000);
    expect(result.height).toBe(12501);
    expect(result.tiles).toHaveLength(7);
    expect(result.tiles![6]).toEqual({ x: 0, y: 12000, width: 2000, height: 501 });
  });

  test("a wide board comes back as grid cells over the real size", async () => {
    const result = await exportFitted({
      ...base,
      width: 20000,
      height: 2000,
      requested: 2,
      format: "PNG",
      fit: "tiles",
      exportAt: async () => pngHeader(10000, 1001),
    });
    expect(result.tiles).toHaveLength(5);
    expect(result.tiles![4]).toEqual({ x: 8000, y: 0, width: 2000, height: 1001 });
  });

  test("a refusal names the node", async () => {
    const promise = exportFitted({
      ...base,
      width: 1440,
      height: 120000,
      requested: 2,
      format: "PNG",
      fit: "tiles",
      subject: '"Page" (1:2)',
      exportAt: async () => sized(10),
    });
    await expect(promise).rejects.toThrow('"Page" (1:2) is 1440×120000.');
  });

  test("a JPG asked for tiles is fitted as single", async () => {
    const result = await exportFitted({
      ...base,
      width: 1440,
      height: 9000,
      requested: 2,
      format: "JPG",
      fit: "tiles",
      exportAt: async () => sized(1000),
    });
    expect(result.tiles).toBeUndefined();
    expect(result.scaleUsed).toBeCloseTo(2000 / 9000, 10);
  });

  test("a tall export over the byte cap is refused", async () => {
    const promise = exportFitted({
      ...base,
      width: 1440,
      height: 9000,
      requested: 2,
      format: "PNG",
      fit: "tiles",
      subject: '"Page" (1:2)',
      exportAt: async () => {
        const bytes = pngHeader(2000, 12500);
        const big = new Uint8Array(MAX_TILED_EXPORT_BYTES + 1);
        big.set(bytes);
        return big;
      },
    });
    await expect(promise).rejects.toThrow(
      '"Page" (1:2) exports to 60 MB, too large to send. Screenshot a child layer, or pass a smaller scale.'
    );
  });

  test("a tall export over the byte cap with no child layers is told only to pass a smaller scale", async () => {
    const promise = exportFitted({
      ...base,
      width: 1440,
      height: 9000,
      requested: 2,
      format: "PNG",
      fit: "tiles",
      subject: '"Poster" (1:3)',
      hasChildren: false,
      exportAt: async () => {
        const bytes = pngHeader(2000, 12500);
        const big = new Uint8Array(MAX_TILED_EXPORT_BYTES + 1);
        big.set(bytes);
        return big;
      },
    });
    await expect(promise).rejects.toThrow(
      /^"Poster" \(1:3\) exports to 60 MB, too large to send\. Pass a smaller scale\.$/
    );
  });
});
