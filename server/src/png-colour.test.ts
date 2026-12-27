import { expect, test } from "bun:test";
import { crc32, readColourChunks, withColourChunks } from "./png-colour.js";
import { ascii, iccpChunk, ihdr, jpeg, pngChunk, pngOf, webp } from "./testing/images.js";

const idat = pngChunk("IDAT", [1, 2, 3, 4]);
const iend = pngChunk("IEND");
const rgb = iccpChunk("RGB");
const grey = iccpChunk("GRAY");
const srgb = pngChunk("sRGB", [0]);
const gama = pngChunk("gAMA", [0, 0, 0xb1, 0x8f]);
const chrm = pngChunk("cHRM", Array(32).fill(1));
const cicp = pngChunk("cICP", [1, 13, 0, 1]);

/** The output of an encoder's PNG given a source's colour chunks. */
const carry = (source: Uint8Array[], colourType = 6, encoder: Uint8Array[] = []) =>
  withColourChunks(
    pngOf(ihdr(2, 2, colourType), ...encoder, idat, iend),
    readColourChunks(pngOf(ihdr(2, 2), ...source, idat, srgb, iend))
  );

test("crc32 matches the PNG standard's value for an empty IEND chunk", () => {
  expect(crc32(Uint8Array.from(ascii("IEND")))).toBe(0xae426082);
});

test("every colour chunk before the image data goes right after IHDR, whole", () => {
  const colour = [rgb, gama, chrm, cicp];
  expect(carry(colour)).toEqual(pngOf(ihdr(2, 2), ...colour, idat, iend));
  // In place of the encoder's own.
  expect(carry([rgb], 6, [srgb, gama])).toEqual(pngOf(ihdr(2, 2), rgb, idat, iend));
  const broken = pngChunk("gAMA", [0, 0, 0xb1, 0x8f], 0x12345678);
  expect(carry([broken])).toEqual(pngOf(ihdr(2, 2), gama, idat, iend));
});

// The PNG spec allows a GRAY profile only in a greyscale image, and an RGB one only in colour.
test("a profile goes along only when it fits the output's colour type", () => {
  const cases: Array<[Uint8Array, number, boolean]> = [
    [grey, 6, false],
    [grey, 0, true],
    [grey, 4, true],
    [rgb, 0, false],
    [rgb, 3, true],
    [iccpChunk("CMYK"), 6, false],
    [iccpChunk("RGB", 12), 6, false],
    [pngChunk("iCCP", [...ascii("P3"), 0, 0, 9, 8, 7]), 6, false],
    [pngChunk("iCCP", ascii("NoNameEnd")), 6, false],
  ];
  for (const [profile, colourType, kept] of cases) {
    const colour = kept ? [profile, gama] : [gama];
    const expected = pngOf(ihdr(2, 2, colourType), ...colour, idat, iend);
    expect(carry([profile, gama], colourType)).toEqual(expected);
  }
});

test("a file that isn't a whole PNG gives no chunks and takes none", () => {
  expect(readColourChunks(jpeg(2, 2))).toEqual([]);
  expect(readColourChunks(pngOf(ihdr(2, 2), rgb).subarray(0, 60))).toEqual([]);
  const plain = pngOf(ihdr(2, 2), srgb, idat, iend);
  expect(withColourChunks(plain, [])).toBe(plain);
  const other = webp.lossy(2, 2);
  expect(withColourChunks(other, readColourChunks(pngOf(ihdr(2, 2), rgb, iend)))).toBe(other);
});
