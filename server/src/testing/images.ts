import { deflateSync } from "node:zlib";
import { crc32 } from "../png-colour.js";

/** Image files, made byte by byte. Most hold a header only: enough to be measured. */

const u32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u16 = (n: number): number[] => u32(n).slice(2);
const little = (bytes: number[]): number[] => bytes.reverse();
export const ascii = (text: string): number[] => [...Buffer.from(text, "latin1")];

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** One PNG chunk: length, type, data, and the CRC over type and data. */
export function pngChunk(type: string, data: Iterable<number> = [], crc?: number): Uint8Array {
  const body = Uint8Array.from([...ascii(type), ...data]);
  return Uint8Array.from([...u32(body.length - 4), ...body, ...u32(crc ?? crc32(body))]);
}

export const pngOf = (...chunks: Uint8Array[]): Uint8Array =>
  Uint8Array.from([...PNG_SIGNATURE, ...chunks.flatMap((chunk) => [...chunk])]);

/** Colour types: 0 grey, 3 palette, 4 grey with alpha, 6 RGBA. */
export const ihdr = (width: number, height: number, colourType = 6): Uint8Array =>
  pngChunk("IHDR", [...u32(width), ...u32(height), 8, colourType, 0, 0, 0]);

export const png = (width: number, height: number): Uint8Array => pngOf(ihdr(width, height));

/** An iCCP chunk: a name, compression method 0, and a deflated profile that is all header. */
export function iccpChunk(space: string, size = 132): Uint8Array {
  const icc = new Uint8Array(132);
  icc.set(u32(icc.length));
  icc.set(u32(0x04300000), 8);
  icc.set(ascii(`mntr${space.padEnd(4)}XYZ `), 12);
  icc.set(ascii("acsp"), 36);
  return pngChunk("iCCP", [...ascii("P3"), 0, 0, ...deflateSync(icc.subarray(0, size))]);
}

export const gif = (width: number, height: number): Uint8Array =>
  Uint8Array.from([...ascii("GIF89a"), ...little(u16(width)), ...little(u16(height)), 0, 0, 0]);

const riff = (chunk: string, body: number[]) =>
  Uint8Array.from([...ascii("RIFF\0\0\0\0WEBP"), ...ascii(chunk), 0, 0, 0, 0, ...body]);

export const webp = {
  lossy: (w: number, h: number) =>
    riff("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, ...little(u16(w)), ...little(u16(h))]),
  lossless: (w: number, h: number) =>
    riff("VP8L", [0x2f, ...little(u32((w - 1) | ((h - 1) << 14)))]),
  extended: (w: number, h: number) =>
    riff("VP8X", [0, 0, 0, 0, ...little(u32(w - 1).slice(1)), ...little(u32(h - 1).slice(1))]),
};

/** An Exif APP1 block holding one Orientation entry. */
export function exifBlock(orientation: number, isLittle = false): number[] {
  const order = isLittle ? little : (bytes: number[]) => bytes;
  const tiff = [
    ...ascii(isLittle ? "II" : "MM"),
    ...order(u16(42)),
    ...order(u32(8)),
    ...order(u16(1)),
    ...order(u16(0x0112)),
    ...order(u16(3)),
    ...order(u32(1)),
    ...order(u16(orientation)),
    ...[0, 0, 0, 0, 0, 0],
  ];
  return [0xff, 0xe1, ...u16(tiff.length + 8), ...ascii("Exif\0\0"), ...tiff];
}

/** A JPEG up to its frame header: baseline (C0) or progressive (C2), after any other blocks. */
export const jpeg = (w: number, h: number, blocks: number[] = [], sof = 0xc0): Uint8Array =>
  Uint8Array.from([
    ...[0xff, 0xd8, ...blocks, 0xff, sof, 0, 17, 8],
    ...[...u16(h), ...u16(w), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1],
  ]);

export const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
