/**
 * Carries a PNG's colour description (an embedded ICC profile, or the sRGB / gamma / chromaticity
 * chunks) over to a re-encoded PNG. The codecs decode to raw pixels and encode without any colour
 * chunk, so a Display P3 screenshot would otherwise come back read as sRGB. Only PNG to PNG keeps
 * it: JPEG and WebP outputs carry no profile, which is why screenshot tiles stay PNG.
 */

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** The chunks that describe a PNG's colours; each must come before PLTE and IDAT. */
const COLOUR_TYPES = new Set(["iCCP", "sRGB", "gAMA", "cHRM", "cICP"]);

/** Chunks at or after which no colour chunk may appear. */
const DATA_TYPES = new Set(["PLTE", "IDAT", "IEND"]);

let table: Uint32Array | undefined;

/** CRC-32 as PNG uses it (ISO 3309, polynomial 0xEDB88320). */
export function crc32(bytes: Uint8Array): number {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function isPng(bytes: Uint8Array): boolean {
  return bytes.length >= 8 && SIGNATURE.every((b, i) => bytes[i] === b);
}

interface Chunk {
  type: string;
  /** The whole chunk: length, type, data and CRC. */
  bytes: Uint8Array;
}

/** The PNG's chunks in order, stopping at the first one that runs past the end of the file. */
function chunksOf(bytes: Uint8Array): Chunk[] {
  const out: Chunk[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  while (at + 12 <= bytes.length) {
    const length = view.getUint32(at);
    const end = at + 12 + length;
    if (end > bytes.length) break;
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    out.push({ type, bytes: bytes.subarray(at, end) });
    at = end;
    if (type === "IEND") break;
  }
  return out;
}

/** The source PNG's colour chunks, whole, in file order; none for any other format. */
export function readColourChunks(source: Uint8Array): Uint8Array[] {
  if (!isPng(source)) return [];
  const found: Uint8Array[] = [];
  for (const chunk of chunksOf(source)) {
    if (DATA_TYPES.has(chunk.type)) break;
    if (COLOUR_TYPES.has(chunk.type)) found.push(chunk.bytes.slice());
  }
  return found;
}

/** A copy of the chunk with its CRC computed afresh over its type and data. */
function withFreshCrc(chunk: Uint8Array): Uint8Array {
  const out = chunk.slice();
  const view = new DataView(out.buffer);
  view.setUint32(out.length - 4, crc32(out.subarray(4, out.length - 4)));
  return out;
}

/**
 * The encoded PNG with the given colour chunks right after IHDR, replacing any colour chunk the
 * encoder wrote. Returns the input itself when there is nothing to add or it is not a PNG.
 */
export function withColourChunks(encoded: Uint8Array, colour: Uint8Array[]): Uint8Array {
  if (colour.length === 0 || !isPng(encoded)) return encoded;
  const chunks = chunksOf(encoded);
  if (chunks[0]?.type !== "IHDR") return encoded;
  const parts: Uint8Array[] = [encoded.subarray(0, 8), chunks[0].bytes];
  for (const chunk of colour) parts.push(withFreshCrc(chunk));
  for (const chunk of chunks.slice(1)) if (!COLOUR_TYPES.has(chunk.type)) parts.push(chunk.bytes);
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
