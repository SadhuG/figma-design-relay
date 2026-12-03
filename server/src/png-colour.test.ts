import { describe, expect, test } from "bun:test";
import { crc32, readColourChunks, withColourChunks } from "./png-colour.js";

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** One PNG chunk: length, type, data, CRC over type and data. */
function chunk(type: string, data: Uint8Array | number[], crc?: number): Uint8Array {
  const body = Uint8Array.from([...new TextEncoder().encode(type), ...data]);
  const out = new Uint8Array(body.length + 8);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length - 4);
  out.set(body, 4);
  view.setUint32(out.length - 4, crc ?? crc32(body));
  return out;
}

function png(...chunks: Uint8Array[]): Uint8Array {
  return Uint8Array.from([...SIGNATURE, ...chunks.flatMap((c) => [...c])]);
}

const ihdr = chunk("IHDR", [0, 0, 0, 2, 0, 0, 0, 2, 8, 6, 0, 0, 0]);
const idat = chunk("IDAT", [1, 2, 3, 4]);
const iend = chunk("IEND", []);
// A made-up profile: name, separator, compression method, then "compressed" bytes.
const iccp = chunk("iCCP", [...new TextEncoder().encode("Display P3"), 0, 0, 9, 8, 7, 6, 5]);
const srgb = chunk("sRGB", [0]);
const gama = chunk("gAMA", [0, 0, 0xb1, 0x8f]);

/** The chunk types of a PNG, in order. */
function types(bytes: Uint8Array): string[] {
  const out: string[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = view.getUint32(at);
    out.push(new TextDecoder().decode(bytes.subarray(at + 4, at + 8)));
    at += length + 12;
  }
  return out;
}

/** True when every chunk's stored CRC matches its type and data. */
function crcsValid(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = view.getUint32(at);
    const stored = view.getUint32(at + 8 + length);
    if (crc32(bytes.subarray(at + 4, at + 8 + length)) !== stored) return false;
    at += length + 12;
  }
  return true;
}

function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

describe("crc32", () => {
  test("matches the PNG standard's value for an empty IEND chunk", () => {
    expect(crc32(new TextEncoder().encode("IEND"))).toBe(0xae426082);
  });
});

describe("readColourChunks", () => {
  test("collects iCCP, sRGB, gAMA and cHRM from before the image data, whole", () => {
    const chrm = chunk("cHRM", new Array(32).fill(1));
    const found = readColourChunks(png(ihdr, iccp, gama, chrm, srgb, idat, iend));
    expect(found.map((c) => [...c])).toEqual([[...iccp], [...gama], [...chrm], [...srgb]]);
  });

  test("a PNG without colour chunks, or a file that is not a PNG, gives none", () => {
    expect(readColourChunks(png(ihdr, idat, iend))).toEqual([]);
    expect(readColourChunks(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]))).toEqual([]);
  });

  test("a truncated chunk stops the walk instead of reading past the end", () => {
    const cut = png(ihdr, iccp).subarray(0, 8 + ihdr.length + 10);
    expect(readColourChunks(cut)).toEqual([]);
  });
});

describe("withColourChunks", () => {
  test("puts the source's colour chunks right after IHDR, with valid CRCs", () => {
    const out = withColourChunks(png(ihdr, idat, iend), [iccp, gama]);
    expect(types(out)).toEqual(["IHDR", "iCCP", "gAMA", "IDAT", "IEND"]);
    expect(contains(out, iccp)).toBe(true);
    expect(crcsValid(out)).toBe(true);
  });

  test("replaces the encoder's own colour chunks instead of doubling them", () => {
    const out = withColourChunks(png(ihdr, srgb, gama, idat, iend), [iccp]);
    expect(types(out)).toEqual(["IHDR", "iCCP", "IDAT", "IEND"]);
  });

  test("a source chunk with a wrong CRC is written with the right one", () => {
    const broken = chunk("iCCP", [65, 0, 0, 1, 2], 0x12345678);
    const out = withColourChunks(png(ihdr, idat, iend), [broken]);
    expect(types(out)).toEqual(["IHDR", "iCCP", "IDAT", "IEND"]);
    expect(crcsValid(out)).toBe(true);
  });

  test("with no chunks to add, or an output that is not a PNG, the bytes come back unchanged", () => {
    const plain = png(ihdr, srgb, idat, iend);
    expect(withColourChunks(plain, [])).toBe(plain);
    const webp = new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 ");
    expect(withColourChunks(webp, [iccp])).toBe(webp);
  });
});
