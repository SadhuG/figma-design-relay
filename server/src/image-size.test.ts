import { jpegWithOrientation } from "./image-orientation-fixture.test.js";
import { describe, expect, test } from "bun:test";
import { readImageSize, sniffImageFormat } from "./image-size.js";

const text = (s: string) => [...s].map((c) => c.charCodeAt(0));
const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const le16 = (n: number) => [n & 255, (n >> 8) & 255];

const png = (w: number, h: number) =>
  new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...be32(13),
    ...text("IHDR"),
    ...be32(w),
    ...be32(h),
    8,
    6,
    0,
    0,
    0,
  ]);

const jpeg = (w: number, h: number, sof = 0xc0) =>
  new Uint8Array([
    0xff,
    0xd8,
    // An APP0 segment first, so the scan must skip it.
    0xff,
    0xe0,
    0x00,
    0x04,
    0x4a,
    0x46,
    0xff,
    sof,
    0x00,
    0x11,
    8,
    (h >> 8) & 255,
    h & 255,
    (w >> 8) & 255,
    w & 255,
    3,
    1,
    0x22,
    0,
    2,
    0x11,
    1,
    3,
    0x11,
    1,
  ]);

const gif = (w: number, h: number) =>
  new Uint8Array([...text("GIF89a"), ...le16(w), ...le16(h), 0, 0, 0]);

const riff = (chunk: string, body: number[]) =>
  new Uint8Array([
    ...text("RIFF"),
    0,
    0,
    0,
    0,
    ...text("WEBP"),
    ...text(chunk),
    0,
    0,
    0,
    0,
    ...body,
  ]);

const webpLossy = (w: number, h: number) =>
  riff("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(w), ...le16(h)]);

const webpLossless = (w: number, h: number) => {
  const bits = ((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14);
  return riff("VP8L", [
    0x2f,
    bits & 255,
    (bits >> 8) & 255,
    (bits >> 16) & 255,
    (bits >>> 24) & 255,
  ]);
};

const webpExtended = (w: number, h: number) => {
  const c = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255];
  return riff("VP8X", [0, 0, 0, 0, ...c(w - 1), ...c(h - 1)]);
};

describe("readImageSize", () => {
  test("reads a PNG header", () => {
    expect(readImageSize(png(1200, 800))).toEqual({ width: 1200, height: 800, format: "png" });
  });
  test("reads a JPEG past an APP0 segment, baseline and progressive", () => {
    expect(readImageSize(jpeg(640, 480))).toEqual({ width: 640, height: 480, format: "jpeg" });
    expect(readImageSize(jpeg(3000, 2000, 0xc2))).toEqual({
      width: 3000,
      height: 2000,
      format: "jpeg",
    });
  });
  test("a JPEG's size is the upright one: EXIF orientations 5-8 swap it", () => {
    const sideways = (o: number) =>
      readImageSize(jpegWithOrientation(o, { width: 6000, height: 4000 }));
    expect(sideways(1)).toEqual({ width: 6000, height: 4000, format: "jpeg" });
    expect(sideways(3)).toEqual({ width: 6000, height: 4000, format: "jpeg" });
    expect(sideways(6)).toEqual({ width: 4000, height: 6000, format: "jpeg" });
    expect(sideways(8)).toEqual({ width: 4000, height: 6000, format: "jpeg" });
  });
  test("reads a GIF screen descriptor", () => {
    expect(readImageSize(gif(320, 240))).toEqual({ width: 320, height: 240, format: "gif" });
  });
  test("reads lossy, lossless and extended WebP", () => {
    expect(readImageSize(webpLossy(500, 300))).toEqual({ width: 500, height: 300, format: "webp" });
    expect(readImageSize(webpLossless(1024, 768))).toEqual({
      width: 1024,
      height: 768,
      format: "webp",
    });
    expect(readImageSize(webpExtended(30000, 3000))).toEqual({
      width: 30000,
      height: 3000,
      format: "webp",
    });
  });
  // The PNG spec requires both to be at least 1; a zero is a damaged header.
  test("a PNG header with a zero width or height returns null", () => {
    expect(readImageSize(png(0, 800))).toBeNull();
    expect(readImageSize(png(1200, 0))).toBeNull();
  });
  test("garbage returns null", () => {
    expect(readImageSize(new Uint8Array([1, 2, 3, 4, 5]))).toBeNull();
    expect(readImageSize(new Uint8Array(0))).toBeNull();
    expect(readImageSize(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
  });
});

describe("sniffImageFormat", () => {
  const BOM = String.fromCharCode(0xfeff);
  const bytes = (s: string) => new Uint8Array(Buffer.from(s, "utf8"));
  const ftyp = (brand: string, compatible: string[] = []) =>
    new Uint8Array([
      ...be32(16 + 4 * compatible.length),
      ...text("ftyp"),
      ...text(brand),
      0,
      0,
      0,
      0,
      ...compatible.flatMap(text),
    ]);

  test("names the formats readImageSize reads", () => {
    expect(sniffImageFormat(png(10, 10))).toBe("png");
  });

  test("SVG text, with or without a prolog, comment or BOM", () => {
    expect(sniffImageFormat(bytes('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe("svg");
    expect(
      sniffImageFormat(bytes(BOM + '<?xml version="1.0"?>\n<!-- logo -->\n<svg viewBox="0 0 1 1">'))
    ).toBe("svg");
    expect(sniffImageFormat(bytes("  \n<!DOCTYPE svg>\n<svg>"))).toBe("svg");
  });

  test("AVIF by its ftyp box, as the major or a compatible brand", () => {
    expect(sniffImageFormat(ftyp("avif"))).toBe("avif");
    expect(sniffImageFormat(ftyp("avis"))).toBe("avif");
    expect(sniffImageFormat(ftyp("mif1", ["miaf", "avif"]))).toBe("avif");
    expect(sniffImageFormat(ftyp("heic", ["mif1"]))).toBeNull();
  });

  test("anything else is unknown", () => {
    expect(sniffImageFormat(bytes("<html><body>not found</body></html>"))).toBeNull();
    expect(sniffImageFormat(bytes("hello"))).toBeNull();
    expect(sniffImageFormat(new Uint8Array())).toBeNull();
  });
});
