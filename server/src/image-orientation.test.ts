import { describe, expect, test } from "bun:test";
import { jpegWithOrientation } from "./image-orientation-fixture.test.js";
import { readJpegOrientation } from "./image-orientation.js";

describe("readJpegOrientation", () => {
  test.each([1, 3, 6, 8])("reads orientation %i", (value) => {
    expect(readJpegOrientation(jpegWithOrientation(value))).toBe(value);
  });
  test("reads a little-endian block", () => {
    expect(readJpegOrientation(jpegWithOrientation(6, { little: true }))).toBe(6);
  });
  test("a JPEG without EXIF is 1", () => {
    expect(
      readJpegOrientation(Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 8, 0, 16, 3, 0, 0, 0]))
    ).toBe(1);
  });
  test("an out-of-range value, a cut block and a non-JPEG are 1", () => {
    expect(readJpegOrientation(jpegWithOrientation(9))).toBe(1);
    expect(readJpegOrientation(jpegWithOrientation(6).subarray(0, 25))).toBe(1);
    expect(readJpegOrientation(Buffer.from("not a jpeg"))).toBe(1);
  });
});
