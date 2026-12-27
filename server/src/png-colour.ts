/**
 * Carries a PNG's colour description (an embedded ICC profile, or the sRGB / gamma / chromaticity
 * chunks) over to a re-encoded PNG: the encoder writes none, so a Display P3 screenshot would
 * otherwise be read as sRGB.
 */
import * as zlib from "node:zlib";
import { headerFormat } from "./image-size.js";

/** The chunks that describe a PNG's colours; each must come before PLTE and IDAT. */
const COLOUR_TYPES = new Set(["iCCP", "sRGB", "gAMA", "cHRM", "cICP"]);
const DATA_TYPES = new Set(["PLTE", "IDAT", "IEND"]);
/** Larger than any real ICC profile; a bigger one is dropped rather than inflated. */
const MAX_PROFILE_BYTES = 16 * 1024 * 1024;

/** CRC-32 as PNG uses it. (zlib.crc32 needs Node 22.) */
export function crc32(bytes: Uint8Array): number {
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return ~crc >>> 0;
}

interface Chunk {
  type: string;
  /** The whole chunk: length, type, data and CRC. */
  bytes: Buffer;
}

/** A PNG's whole chunks in order; none for any other format. */
function* chunksOf(png: Uint8Array): Generator<Chunk> {
  if (headerFormat(png) !== "png") return;
  const b = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  for (let at = 8; at + 12 <= b.length;) {
    const end = at + 12 + b.readUInt32BE(at);
    if (end > b.length) return;
    yield { type: b.toString("latin1", at + 4, at + 8), bytes: b.subarray(at, end) };
    at = end;
  }
}

/** The source PNG's colour chunks in file order; none for any other format. */
export function readColourChunks(source: Uint8Array): Chunk[] {
  const found: Chunk[] = [];
  for (const chunk of chunksOf(source)) {
    if (DATA_TYPES.has(chunk.type)) break;
    if (COLOUR_TYPES.has(chunk.type)) found.push(chunk);
  }
  return found;
}

/** The colour space an iCCP chunk's profile declares, such as "RGB " or "GRAY". */
function profileSpace(chunk: Buffer): string | undefined {
  const data = chunk.subarray(8, -4);
  const nameEnd = data.indexOf(0);
  // A 1–79 byte name, its null separator, then compression method 0 (deflate).
  if (nameEnd < 1 || nameEnd > 79 || data[nameEnd + 1] !== 0) return undefined;
  try {
    const profile = zlib.inflateSync(data.subarray(nameEnd + 2), {
      maxOutputLength: MAX_PROFILE_BYTES,
    });
    return profile.toString("latin1", 16, 20);
  } catch {
    return undefined;
  }
}

function withFreshCrc(chunk: Buffer): Buffer {
  const out = Buffer.from(chunk);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}

/**
 * The encoded PNG with the given colour chunks right after IHDR, replacing the encoder's own. PNG
 * allows a GRAY profile only in a greyscale image and an RGB one only in a colour image, so a
 * profile that doesn't fit the output's colour type, or can't be read, is dropped.
 */
export function withColourChunks(encoded: Uint8Array, colour: Chunk[]): Uint8Array {
  const [header, ...rest] = colour.length > 0 ? chunksOf(encoded) : [];
  if (header?.type !== "IHDR" || header.bytes.length < 25) return encoded;
  const isGrey = [0, 4].includes(header.bytes[17]);
  const fits = ({ type, bytes }: Chunk) =>
    type !== "iCCP" || profileSpace(bytes) === (isGrey ? "GRAY" : "RGB ");
  const joined = Buffer.concat([
    encoded.subarray(0, 8),
    header.bytes,
    ...colour.filter(fits).map(({ bytes }) => withFreshCrc(bytes)),
    ...rest.filter(({ type }) => !COLOUR_TYPES.has(type)).map(({ bytes }) => bytes),
  ]);
  return new Uint8Array(joined);
}
