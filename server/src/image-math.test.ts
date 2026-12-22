import { describe, expect, test } from "bun:test";
import {
  checkResultSize,
  clampCrop,
  cropPixels,
  MAX_PIXELS,
  MAX_RESULT_SIDE_PX,
  orientPixels,
  sniffFormat,
  targetSize,
} from "./image-math.js";

describe("targetSize", () => {
  test("maxSidePx keeps the aspect ratio", () => {
    expect(targetSize(6000, 4000, { maxSidePx: 2000 })).toEqual({ width: 2000, height: 1333 });
  });
  test("never upscales", () => {
    expect(targetSize(800, 600, { maxSidePx: 2000 })).toEqual({ width: 800, height: 600 });
  });
  test("width alone derives height", () => {
    expect(targetSize(1000, 500, { width: 400 })).toEqual({ width: 400, height: 200 });
  });
  test("width and height are bounds: the image fits inside both", () => {
    expect(targetSize(2400, 1600, { width: 1200, height: 630 })).toEqual({
      width: 945,
      height: 630,
    });
    expect(targetSize(2000, 1000, { width: 3000, height: 500 })).toEqual({
      width: 1000,
      height: 500,
    });
  });
  test("maxSidePx and width together use the tighter bound", () => {
    expect(targetSize(6000, 4000, { maxSidePx: 2000, width: 500 })).toEqual({
      width: 500,
      height: 333,
    });
  });
  test("height alone derives width and is at least 1", () => {
    expect(targetSize(1000, 500, { height: 100 })).toEqual({ width: 200, height: 100 });
    expect(targetSize(1000, 1, { maxSidePx: 10 }).height).toBe(1);
  });
});

describe("clampCrop", () => {
  test("clampCrop trims to the image", () => {
    expect(clampCrop({ x: -10, y: 50, width: 200, height: 200 }, 100, 100)).toEqual({
      x: 0,
      y: 50,
      width: 100,
      height: 50,
    });
  });
  test("clampCrop throws when nothing is left", () => {
    expect(() => clampCrop({ x: 500, y: 0, width: 10, height: 10 }, 100, 100)).toThrow(
      "Crop area is outside the image (100×100). Pass x, y, width, height inside it."
    );
  });
});

describe("sniffFormat", () => {
  test("recognises magic bytes", () => {
    expect(sniffFormat(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0]))).toBe("png");
    expect(sniffFormat(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("jpeg");
    expect(sniffFormat(new TextEncoder().encode("GIF89a"))).toBe("gif");
    expect(sniffFormat(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))).toBe("webp");
    expect(sniffFormat(new TextEncoder().encode("hello world!!"))).toBe("unknown");
    expect(sniffFormat(new Uint8Array(0))).toBe("unknown");
  });
});

describe("checkResultSize", () => {
  test("checkResultSize allows 16384×2400", () => {
    expect(() => checkResultSize(16384, 2400)).not.toThrow();
  });
  test("checkResultSize refuses 16385 px on a side", () => {
    expect(() => checkResultSize(16385, 10)).toThrow(/16385×10 px/);
  });
  test("checkResultSize's message states the limits it checks", () => {
    const message = (() => {
      try {
        checkResultSize(MAX_RESULT_SIDE_PX + 1, 1);
      } catch (error) {
        return (error as Error).message;
      }
    })();
    expect(message).toContain(`${MAX_RESULT_SIDE_PX.toLocaleString("en-US")} px on a side`);
    expect(message).toContain(`${MAX_PIXELS / 1_000_000} million pixels;`);
  });
  test("checkResultSize refuses 6325×6325 and names both numbers", () => {
    expect(() => checkResultSize(6325, 6325)).toThrow(
      "The result would be 6325×6325 px (40.1 million pixels). The limit is 16,384 px on a side and 40 million pixels; ask for a smaller size."
    );
  });
});

describe("cropPixels", () => {
  test("cropPixels copies the right rows and columns", () => {
    // 4x3 image whose red channel is the pixel index.
    const rgba = new Uint8Array(4 * 3 * 4);
    for (let i = 0; i < 12; i++) rgba.set([i, 0, 0, 255], i * 4);
    const out = cropPixels(rgba, 4, 3, { x: 1, y: 1, width: 2, height: 2 });
    expect(out.width).toBe(2);
    expect(out.height).toBe(2);
    expect([...out.rgba].filter((_, i) => i % 4 === 0)).toEqual([5, 6, 9, 10]);
  });
  // Callers clamp first (clampCrop); an unclamped rectangle is a bug, not a zero-filled image.
  test("cropPixels refuses a rectangle that is not inside the image", () => {
    const rgba = new Uint8Array(4 * 3 * 4);
    for (const rect of [
      { x: 3, y: 0, width: 2, height: 1 },
      { x: 0, y: 2, width: 1, height: 2 },
      { x: -1, y: 0, width: 1, height: 1 },
      { x: 0.5, y: 0, width: 1, height: 1 },
    ]) {
      expect(() => cropPixels(rgba, 4, 3, rect)).toThrow(/not inside the 4×3 image/);
    }
    expect(cropPixels(rgba, 4, 3, { x: 0, y: 0, width: 4, height: 3 }).width).toBe(4);
  });
});

describe("orientPixels", () => {
  // A 3x2 image whose pixel value is its own letter: A B C / D E F.
  const src = new Uint8Array([..."ABCDEF"].flatMap((c) => [c.charCodeAt(0), 0, 0, 255]));
  const letters = (rgba: Uint8Array) =>
    String.fromCharCode(...Array.from({ length: rgba.length / 4 }, (_, i) => rgba[i * 4]));

  test("orientation 1 is untouched", () => {
    expect(orientPixels(src, 3, 2, 1).rgba).toBe(src);
  });
  test("orientation 6 turns a 3x2 buffer into a 2x3 one, a quarter turn clockwise", () => {
    const out = orientPixels(src, 3, 2, 6);
    expect([out.width, out.height]).toEqual([2, 3]);
    expect(letters(out.rgba)).toBe("DAEBFC");
  });
  test("orientation 8 turns it counter-clockwise", () => {
    const out = orientPixels(src, 3, 2, 8);
    expect([out.width, out.height]).toEqual([2, 3]);
    expect(letters(out.rgba)).toBe("CFBEAD");
  });
  test("orientation 3 turns it 180 degrees", () => {
    const out = orientPixels(src, 3, 2, 3);
    expect([out.width, out.height]).toEqual([3, 2]);
    expect(letters(out.rgba)).toBe("FEDCBA");
  });
  test("the mirrored orientations", () => {
    expect(letters(orientPixels(src, 3, 2, 2).rgba)).toBe("CBAFED");
    expect(letters(orientPixels(src, 3, 2, 4).rgba)).toBe("DEFABC");
    expect(letters(orientPixels(src, 3, 2, 5).rgba)).toBe("ADBECF");
    expect(letters(orientPixels(src, 3, 2, 7).rgba)).toBe("FCEBDA");
  });
});
