import { describe, expect, test } from "bun:test";
import {
  MAX_FULL_EXPORT_BYTES,
  createTotalGuard,
  entrySize,
  exportFitted,
} from "./screenshot-budget";

const png = (width: number, height: number, length = 33) => {
  const bytes = new Uint8Array(length);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
};

/** Exports a width × height layer as Figma would; `lengths` are the byte sizes of each export. */
const shoot = async (
  [width, height]: [number, number],
  requested = 2,
  { lengths = [] as number[], ...extra }: any = {}
) => {
  const scales: number[] = [];
  const exportAt = async (scale: number) => {
    scales.push(scale);
    const length = lengths[scales.length - 1];
    return png(Math.round(width * scale), Math.round(height * scale), length);
  };
  const result = await exportFitted({
    ...{ size: { width, height }, requested, format: "PNG", fit: "tiles", exportAt },
    ...{ subject: '"Page" (1:2)', hasChildren: true, ...extra },
  });
  return { ...result, scales };
};

describe("one fitted image", () => {
  test("keeps the scale asked for, or lowers it to 2,000 px on the longer side", async () => {
    const small = await shoot([400, 300], 2, { fit: "single" });
    expect(small).toMatchObject({ scales: [2], scaleUsed: 2, width: 800, height: 600 });
    expect(small.tiles).toBeUndefined();
    // Asked for tiles, a frame that is neither tall nor huge is one image all the same.
    const cases: Array<[[number, number], object, number]> = [
      [[1440, 900], { fit: "single" }, 2000 / 1440],
      [[1440, 900], {}, 2000 / 1440],
      [[4000, 1000], {}, 0.5],
      [[1440, 9000], { fit: "single" }, 2000 / 9000],
      // A JPG is never cut.
      [[1440, 9000], { format: "JPG" }, 2000 / 9000],
      // Tall, but one band holds it.
      [[100, 400], {}, 1],
    ];
    for (const [size, extra, scale] of cases) {
      const shot = await shoot(size, 2, extra);
      expect(shot.tiles).toBeUndefined();
      expect(shot.scales).toEqual([shot.scaleUsed]);
      expect(shot.scaleUsed).toBeCloseTo(scale, 10);
      expect(shot.width).toBe(Math.round(size[0] * scale));
    }
  });

  test("over the byte budget it is exported once more, smaller, and never a third time", async () => {
    const fit = await shoot([400, 300], 2, { lengths: [3_000_000, 1_000_000] });
    expect(fit.scales).toEqual([2, expect.closeTo(2 * Math.sqrt(0.5) * 0.9, 10)]);
    expect([fit.scaleUsed, fit.bytes.length]).toEqual([fit.scales[1], 1_000_000]);
    const still = await shoot([400, 300], 2, { lengths: [3_000_000, 3_000_000] });
    expect(still.scales).toHaveLength(2);
    // The size comes from the PNG itself; bytes that are none fall back to the plan.
    const exportAt = async () => new Uint8Array(40);
    expect(await shoot([400, 300], 1.5, { exportAt })).toMatchObject({ width: 600, height: 450 });
  });
});

describe("tiles", () => {
  /** Every pixel once, in reading order, no cell over 2,000 px. */
  const covers = ({ tiles = [], width, height }: Awaited<ReturnType<typeof shoot>>) => {
    expect(tiles.reduce((sum, t) => sum + t.width * t.height, 0)).toBe(width * height);
    expect(width * height).toBeLessThanOrEqual(40_000_000);
    expect(Math.max(width, height)).toBeLessThanOrEqual(32_767);
    tiles.forEach((tile, i) => {
      expect(Math.max(tile.width, tile.height)).toBeLessThanOrEqual(2000);
      expect(tile.x + tile.width).toBeLessThanOrEqual(width);
      expect(tile.y + tile.height).toBeLessThanOrEqual(height);
      const before = tiles[i - 1];
      if (before) expect(tile.y > before.y || tile.x === before.x + before.width).toBe(true);
    });
  };

  test("a tall frame is cut into bands, a wide board into a grid, at a scale worth reading", async () => {
    const cases: Array<[[number, number], number, number, number]> = [
      // Never above scale 1, and a small scale is honoured.
      [[1440, 9000], 2, 1, 5],
      [[1440, 9000], 0.75, 0.75, 4],
      [[1440, 9000], 0.25, 0.25, 2],
      [[20000, 2000], 2, 0.5, 5],
      [[20000, 2000], 0.25, 0.25, 3],
      [[9000, 6000], 2, 0.5, 6],
      [[5000, 100000], 0.25, 0.25, 13],
    ];
    for (const [size, requested, scale, count] of cases) {
      const shot = await shoot(size, requested);
      expect([size, shot.scales, shot.tiles?.length]).toEqual([size, [scale], count]);
      covers(shot);
    }
    const { tiles } = await shoot([9000, 6000]);
    expect(tiles!.slice(2, 4)).toEqual([
      { x: 4000, y: 0, width: 500, height: 2000 },
      { x: 0, y: 2000, width: 2000, height: 1000 },
    ]);
  });

  test("the bands follow the size the export really has", async () => {
    const exportAt = async () => png(2000, 12501);
    const shot = await shoot([1440, 9000], 2, { exportAt });
    expect(shot.tiles).toHaveLength(7);
    expect(shot.tiles![6]).toEqual({ x: 0, y: 12000, width: 2000, height: 501 });
  });

  // The relay and Figma decode at most 40 million pixels and 32,767 px on a side.
  test("the decode limits lower the scale, down to half size", async () => {
    for (const size of [
      // The pixel limit; its plain square root rounds up to 40,011,048 pixels.
      [1440, 30000],
      // 60 million pixels: that limit alone would still allow 48,990 px of height.
      [1000, 60000],
      // Fits at half size once rounded, though the unrounded side limit is just under half.
      [100, 65534.8],
    ] as Array<[number, number]>) {
      const shot = await shoot(size);
      expect(shot.scaleUsed).toBeWithin(0.5, 1);
      covers(shot);
    }
    // Asked for under half, a further nudge by the limits is no refusal.
    const small = await shoot([5000, 100000], 0.3);
    expect(small.scaleUsed).toBeLessThan(0.3);
    covers(small);
  });

  test("forced under half size it is refused, naming the limits and what to do", async () => {
    const side = "32,767 px on a side (the most Figma and the relay decode)";
    const pixels = "40 million pixels";
    const child = "Screenshot a child layer instead, or pass a scale under 0.5.";
    const refused = (size: string, limits: string, advice = child) =>
      `"Page" (1:2) is ${size}. Even at half size it is over ${limits}, too large to cut into tiles. ${advice}`;
    const cases: Array<[[number, number], string, object?]> = [
      [[1440, 120000], refused("1440×120000", `${side} and ${pixels}`)],
      [[400, 200000], refused("400×200000", side)],
      [[100, 65540], refused("100×65540", side)],
      [[5000, 100000], refused("5000×100000", `${side} and ${pixels}`)],
      [[30000, 8000], refused("30000×8000", pixels)],
      [
        [14000, 14000],
        refused("14000×14000", pixels, "Pass a scale under 0.5 instead."),
        { hasChildren: false },
      ],
    ];
    for (const [size, message, extra] of cases) {
      const error = await shoot(size, 1, extra).catch((e: Error) => e.message);
      expect(error).toBe(message);
    }
    // The advice holds: under half, the same layer is planned.
    expect((await shoot([14000, 14000], 0.4)).scaleUsed).toBeLessThan(0.5);
  });

  test("an export over 60 MB is refused", async () => {
    const lengths = [60_000_001];
    const refused = '"Page" (1:2) exports to 60 MB, too large to send. ';
    for (const [hasChildren, advice] of [
      [true, "Screenshot a child layer, or pass a smaller scale."],
      [false, "Pass a smaller scale."],
    ]) {
      const error = await shoot([1440, 9000], 2, { lengths, hasChildren }).catch((e) => e.message);
      expect(error).toBe(refused + advice);
    }
  });
});

// All exports of a call travel in one message, as base64 (a third larger) beside their details.
describe("the total of one call", () => {
  type Export = Parameters<ReturnType<typeof createTotalGuard>>;
  const MB = 1_000_000;
  const separate = "Screenshot them in separate calls.";
  const child = "Export a child layer";
  const smaller = `${child}, or pass a smaller scale.`;
  const raster =
    "It has no child layers to export instead: export it as PNG or JPG at a smaller scale.";

  test.each([
    // Tiled exports hold 60 MB, full-size ones 75; the last of each list is refused.
    [
      3,
      60,
      true,
      [[30 * MB], [30 * MB], [2 * MB]],
      `These 3 layers export to 62 MB together, too large to send at once. ${separate}`,
    ],
    [
      3,
      60,
      true,
      [[60 * MB], [2 * MB]],
      `The first 2 of these 3 layers already export to 62 MB together, too large to send at once. ${separate}`,
    ],
    [
      2,
      75,
      false,
      [
        [70 * MB, 200],
        [MB, 10 * MB],
      ],
      `These 2 layers come to 105 MB to send together, too large to send at once. ${separate}`,
    ],
    // Wherever it sits, a layer too large by itself is named: separate calls would not help it.
    [
      3,
      75,
      true,
      [
        [MB, 0, "1:1"],
        [76 * MB, 0, "1:2"],
      ],
      `Layer 1:2 is 76 MB on its own, too large to send. ${smaller}`,
    ],
    [
      3,
      75,
      false,
      [[74 * MB, 6 * MB]],
      `Layer 1 of these 3 comes to 105 MB to send on its own, too large to send. ${child}.`,
    ],
    [
      1,
      75,
      true,
      [[74 * MB, 6 * MB]],
      `This export comes to 105 MB to send, too large to send. ${smaller}`,
    ],
    [
      1,
      75,
      false,
      [[76 * MB, 0, "1:3", false]],
      `Layer 1:3 is 76 MB, too large to send. ${raster}`,
    ],
    [
      1,
      75,
      true,
      [[76 * MB, 0, "1:3", false]],
      "Layer 1:3 is 76 MB, too large to send. Pass a smaller scale.",
    ],
  ] as Array<[number, number, boolean, Export[], string]>)(
    "%d layers, %d MB, scalable %p: %j",
    (count, cap, scalable, exports, message) => {
      const add = createTotalGuard(count, cap === 60 ? undefined : MAX_FULL_EXPORT_BYTES, scalable);
      const last = exports.pop()!;
      for (const each of exports) add(...each);
      expect(() => add(...last)).toThrow(new Error(message));
    }
  );

  test("the message limit is 1 MB under the socket's 100 MiB, counted in base64", () => {
    const limit = 100 * 1024 * 1024 - MB;
    for (const [bytes, encoded] of [
      [3, 4],
      [4, 8],
    ]) {
      createTotalGuard(1)(bytes, limit - encoded);
      expect(() => createTotalGuard(1)(bytes, limit - encoded + 1)).toThrow("to send");
    }
  });

  test("an entry's details count in UTF-8 bytes", () => {
    const plain = entrySize({ nodeName: "" });
    expect(plain).toBe('{"nodeName":"","base64":""}'.length + 1);
    const extra = ["a", "é", "€", "😀"].map((nodeName) => entrySize({ nodeName }) - plain);
    expect(extra).toEqual([1, 2, 3, 4]);
  });
});
