import { describe, expect, test } from "bun:test";
import {
  errorCode,
  imageFromHash,
  nextImageFills,
  prepareImageFill,
  targetNotFound,
} from "./image-fill";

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
      "Node 1:3 (GROUP) can't take an image fill. Pass a layer that has fills (a frame, rectangle, ellipse, vector or text), or leave out targetNodeId to create a new image rectangle."
    );
    expect(() => nextImageFills(node, paint, true, MIXED)).toThrow("can't take an image fill");
  });

  test("a missing target says how to find a real one", () => {
    expect(targetNotFound("9:9")).toBe(
      "targetNodeId 9:9 not found in this file. Check the id with get_selection or get_metadata, or leave out targetNodeId to create a new image rectangle."
    );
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

  test("the refusal carries a structured code the relay reads instead of the text", () => {
    const error = (() => {
      try {
        imageFromHash(() => null, "abc");
      } catch (err) {
        return err;
      }
    })();
    expect(errorCode(error)).toBe("image-missing");
    // Any other error, whatever its words, has no code.
    expect(errorCode(new Error("image-missing: in a file named image-missing"))).toBeUndefined();
    expect(errorCode(Object.assign(new Error("x"), { code: "made-up" }))).toBeUndefined();
    expect(errorCode("image-missing")).toBeUndefined();
  });
});

describe("prepareImageFill", () => {
  test("a bad target is refused before any upload", async () => {
    let uploads = 0;
    const getImage = async () => {
      uploads += 1;
      return { hash: "h" };
    };
    const group = { id: "1:3", type: "GROUP", name: "G" };
    await expect(prepareImageFill(group, false, MIXED, "FILL", getImage)).rejects.toThrow(
      "can't take an image fill"
    );
    const text = { id: "1:4", type: "TEXT", name: "T", fills: MIXED };
    await expect(prepareImageFill(text, false, MIXED, "FILL", getImage)).rejects.toThrow(
      "replaceFills"
    );
    expect(uploads).toBe(0);
  });

  test("a good target uploads once and gets the fills", async () => {
    const rect = { id: "1:2", type: "RECTANGLE", name: "R", fills: [solid] };
    const result = await prepareImageFill(rect, false, MIXED, "FIT", async () => ({ hash: "h" }));
    expect(result.fills).toEqual([solid, { type: "IMAGE", imageHash: "h", scaleMode: "FIT" }]);
  });
});
