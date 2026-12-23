import { describe, expect, test } from "bun:test";
import {
  checkResultSize,
  clampCrop,
  cropPixels,
  isOverSourceLimit,
  orientPixels,
  targetSize,
} from "./image-math.js";

test.each<[string, number[], object, number[]]>([
  ["maxSidePx keeps the proportions", [6000, 4000], { maxSidePx: 2000 }, [2000, 1333]],
  ["nothing is enlarged", [800, 600], { maxSidePx: 2000 }, [800, 600]],
  ["width alone", [1000, 500], { width: 400 }, [400, 200]],
  ["height alone", [1000, 500], { height: 100 }, [200, 100]],
  ["inside both", [2400, 1600], { width: 1200, height: 630 }, [945, 630]],
  ["the tightest bound wins", [6000, 4000], { maxSidePx: 2000, width: 500 }, [500, 333]],
  ["at least 1 px", [1000, 1], { maxSidePx: 10 }, [10, 1]],
])("targetSize: %s", (_name, [width, height], bounds, [targetWidth, targetHeight]) => {
  const target = { width: targetWidth, height: targetHeight };
  expect(targetSize(width, height, bounds)).toEqual(target);
});

test("a crop is trimmed to whole pixels inside the image, or refused when none are", () => {
  const crop = (x: number, y: number, width: number, height: number) =>
    clampCrop({ x, y, width, height }, 100, 100);
  expect(crop(-10, 50, 200, 200)).toEqual({ x: 0, y: 50, width: 100, height: 50 });
  expect(crop(0.6, 1.5, 1, 1)).toEqual({ x: 0, y: 1, width: 2, height: 2 });
  for (const args of [[100, 0, 10, 10] as const, [0, -10, 10, 10] as const]) {
    expect(() => crop(...args)).toThrow(
      "Crop area is outside the image (100×100). Pass x, y, width, height inside it."
    );
  }
});

test("result and source limits: side and pixels", () => {
  expect(() => checkResultSize(16_384, 2_400)).not.toThrow();
  expect(() => checkResultSize(16_385, 10)).toThrow(/16385×10 px/);
  expect(() => checkResultSize(6_325, 6_325)).toThrow(
    "The result would be 6325×6325 px (40.1 million pixels). The limit is 16,384 px on a side and 40 million pixels; ask for a smaller size."
  );
  expect(isOverSourceLimit(32_767, 1_000)).toBe(false);
  expect(isOverSourceLimit(8_000, 5_000)).toBe(false);
  expect(isOverSourceLimit(32_768, 1)).toBe(true);
  expect(isOverSourceLimit(8_001, 5_000)).toBe(true);
});

describe("moving pixels", () => {
  /** An image whose red channel spells `text`. */
  const image = (text: string, width: number) => ({
    rgba: new Uint8Array([...text].flatMap((c) => [c.charCodeAt(0), 0, 0, 255])),
    width,
    height: text.length / width,
  });
  const spell = ({ rgba, width }: { rgba: Uint8Array; width: number }) =>
    `${width}:${String.fromCharCode(...rgba.filter((_, i) => i % 4 === 0))}`;

  test("cropPixels copies the right rows and columns", () => {
    const cut = cropPixels(image("ABCDEFGHIJKL", 4), { x: 1, y: 1, width: 2, height: 9 });
    expect(spell(cut)).toBe("2:FGJK");
  });

  test("orientPixels turns an image upright for each EXIF orientation", () => {
    const upright = "3:ABCDEF 3:CBAFED 3:FEDCBA 3:DEFABC 2:ADBECF 2:DAEBFC 2:FCEBDA 2:CFBEAD";
    const turned = [1, 2, 3, 4, 5, 6, 7, 8].map((o) => spell(orientPixels(image("ABCDEF", 3), o)));
    expect(turned.join(" ")).toBe(upright);
    // Pixels at an odd offset in a bigger buffer.
    const { rgba, ...size } = image("ABCDEF", 3);
    const view = new Uint8Array([9, ...rgba]).subarray(1);
    expect(spell(orientPixels({ rgba: view, ...size }, 3))).toBe("3:FEDCBA");
  });
});
