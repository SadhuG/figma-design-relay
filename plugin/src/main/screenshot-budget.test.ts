import { describe, expect, test } from "bun:test";
import { DEFAULT_BUDGET, MAX_TILED_PIXELS, fitScale, planTiles } from "./screenshot-budget";

describe("fitScale", () => {
  test("small frame keeps the requested scale", () => {
    expect(fitScale(400, 300, 2, DEFAULT_BUDGET)).toBe(2);
  });

  test("1440x900 at 2 drops to 2000/1440", () => {
    expect(fitScale(1440, 900, 2, DEFAULT_BUDGET)).toBeCloseTo(2000 / 1440, 10);
  });
});

describe("planTiles", () => {
  test("a frame that is not tall gets one tile at the fitted scale", () => {
    const plan = planTiles(1440, 900, 2, DEFAULT_BUDGET);
    expect(plan.scale).toBeCloseTo(2000 / 1440, 10);
    expect(plan.tiles).toEqual([{ x: 0, y: 0, width: 2000, height: 1250 }]);
  });

  test("1440x9000 at 2 tiles into ceil(9000 * s / 2000) bands covering every pixel once", () => {
    const { scale, tiles } = planTiles(1440, 9000, 2, DEFAULT_BUDGET);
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

  test("1440x120000 is refused with the child-frame step", () => {
    expect(() => planTiles(1440, 120000, 2, DEFAULT_BUDGET)).toThrow(
      "This frame is 1440×120000. Even at half size it is over 40 million pixels, too large to cut into tiles. Screenshot a child frame or section instead."
    );
  });

  test("a small requested scale on a tall frame is honoured", () => {
    const { scale, tiles } = planTiles(1440, 9000, 0.25, DEFAULT_BUDGET);
    expect(scale).toBe(0.25);
    expect(tiles).toEqual(
      [{ x: 0, y: 0, width: 360, height: 2250 }].flatMap(() => [
        { x: 0, y: 0, width: 360, height: 2000 },
        { x: 0, y: 2000, width: 360, height: 250 },
      ])
    );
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
