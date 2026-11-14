import { describe, expect, test } from "bun:test";
import { imageFromHash, nextImageFills } from "./image-fill";

const MIXED = Symbol("mixed");
const paint = { type: "IMAGE", imageHash: "h2", scaleMode: "FILL" } as const;
const solid = { type: "SOLID", color: { r: 1, g: 0, b: 0 } };

describe("nextImageFills", () => {
  test("fill keeps other fills unless replaceFills", () => {
    const node = { id: "1:2", type: "RECTANGLE", name: "R", fills: [solid] };
    expect(nextImageFills(node, paint, false, MIXED)).toEqual([solid, paint]);
    expect(nextImageFills(node, paint, true, MIXED)).toEqual([paint]);
  });

  test("node without fills is refused", () => {
    const node = { id: "1:3", type: "GROUP", name: "G" };
    expect(() => nextImageFills(node, paint, false, MIXED)).toThrow(
      "Node 1:3 (GROUP) can't take an image fill."
    );
    expect(() => nextImageFills(node, paint, true, MIXED)).toThrow("can't take an image fill");
  });

  test("mixed fills need replaceFills", () => {
    const node = { id: "1:4", type: "TEXT", name: "T", fills: MIXED };
    expect(() => nextImageFills(node, paint, false, MIXED)).toThrow("replaceFills");
    expect(nextImageFills(node, paint, true, MIXED)).toEqual([paint]);
  });
});

describe("imageFromHash", () => {
  test("getImageByHash null answers image-missing", () => {
    expect(() => imageFromHash(() => null, "abc")).toThrow(/image-missing/);
  });

  test("returns the image when Figma still has it", () => {
    const image = { hash: "abc" };
    expect(imageFromHash(() => image, "abc")).toBe(image);
  });
});
