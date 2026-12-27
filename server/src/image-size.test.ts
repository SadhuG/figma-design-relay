import { expect, test } from "bun:test";
import { readImageSize, readJpegOrientation, sniffImageFormat } from "./image-size.js";
import { ascii, exifBlock, gif, jpeg, png, webp } from "./testing/images.js";

const APP0 = [0xff, 0xe0, 0, 4, 0x4a, 0x46];

test.each<[string, Uint8Array, number[]]>([
  ["png", png(1200, 800), [1200, 800]],
  ["jpeg", jpeg(640, 480, APP0), [640, 480]],
  ["jpeg", jpeg(3000, 2000, [...APP0, 0xff, 0xff, 0xc4, 0, 2], 0xc2), [3000, 2000]],
  ["jpeg", jpeg(6000, 4000, exifBlock(3)), [6000, 4000]],
  ["jpeg", jpeg(6000, 4000, exifBlock(6)), [4000, 6000]],
  ["gif", gif(320, 240), [320, 240]],
  ["webp", webp.lossy(500, 300), [500, 300]],
  ["webp", webp.lossless(1024, 768), [1024, 768]],
  ["webp", webp.extended(30_000, 3_000), [30_000, 3_000]],
])("reads a %s's upright size from its header", (format, bytes, [width, height]) => {
  expect(readImageSize(bytes)).toEqual({ width, height, format } as never);
  expect(sniffImageFormat(bytes)).toBe(format as never);
  // Cut short, it can't be measured.
  expect(readImageSize(bytes.subarray(0, 8))).toBeNull();
});

test("a damaged or unknown header is null", () => {
  for (const bytes of [png(0, 800), png(1200, 0), ascii("hello world"), []]) {
    expect(readImageSize(new Uint8Array(bytes))).toBeNull();
  }
});

test("readJpegOrientation reads EXIF in either byte order, else 1", () => {
  for (const value of [1, 3, 6, 8]) {
    expect(readJpegOrientation(jpeg(16, 8, exifBlock(value)))).toBe(value);
    expect(readJpegOrientation(jpeg(16, 8, exifBlock(value, true)))).toBe(value);
  }
  const cut = jpeg(16, 8, exifBlock(6)).subarray(0, 25);
  for (const bytes of [
    jpeg(16, 8),
    jpeg(16, 8, exifBlock(9)),
    cut,
    png(1, 1),
    cut.subarray(0, 1),
  ]) {
    expect(readJpegOrientation(bytes)).toBe(1);
  }
});

test("sniffImageFormat names SVG and AVIF too, which Figma refuses", () => {
  const ftyp = (major: string, ...compatible: string[]) =>
    `\0\0\0${String.fromCharCode(16 + 4 * compatible.length)}ftyp${major}\0\0\0\0${compatible.join("")}`;
  const cases: Record<string, string | null> = {
    '<svg xmlns="http://www.w3.org/2000/svg"/>': "svg",
    '\uFEFF<?xml version="1.0"?>\n<!-- logo -->\n<svg viewBox="0 0 1 1">': "svg",
    "  \n<!DOCTYPE svg>\n<svg>": "svg",
    [ftyp("avif")]: "avif",
    [ftyp("avis")]: "avif",
    [ftyp("mif1", "miaf", "avif")]: "avif",
    [ftyp("heic", "mif1")]: null,
    "<html><body>not found</body></html>": null,
    "": null,
  };
  for (const [text, format] of Object.entries(cases)) {
    expect(sniffImageFormat(Buffer.from(text, "utf8"))).toBe(format as never);
  }
});
