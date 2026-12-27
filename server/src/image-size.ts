import { afterProlog } from "./svg.js";

export type ImageHeaderFormat = "png" | "jpeg" | "gif" | "webp";

export interface ImageHeaderSize {
  width: number;
  height: number;
  format: ImageHeaderFormat;
}

type Size = [width: number, height: number];

const ascii = (b: Buffer, start: number, text: string): boolean =>
  b.toString("latin1", start, start + text.length) === text;

/** A JPEG's metadata blocks, up to its pixels: each one's marker, and where its data lies. */
function* jpegSegments(b: Buffer): Generator<{ marker: number; from: number; to: number }> {
  for (let i = 2; i + 3 < b.length;) {
    const marker = b[i + 1];
    if (b[i] !== 0xff || marker === 0xff) i += 1;
    // Standalone markers carry no length.
    else if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) i += 2;
    else {
      const to = i + 2 + b.readUInt16BE(i + 2);
      yield { marker, from: i + 4, to };
      i = Math.max(to, i + 2);
    }
  }
}

/**
 * A JPEG's EXIF orientation, 1-8: how a photo stored sideways is turned upright. 1 is as stored,
 * and so is anything missing or damaged.
 */
export function readJpegOrientation(bytes: Uint8Array): number {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length < 4 || b.readUInt16BE(0) !== 0xffd8) return 1;
  for (const { marker, from, to } of jpegSegments(b)) {
    if (marker === 0xda) return 1;
    if (marker === 0xe1 && ascii(b, from, "Exif\0\0")) {
      try {
        return orientationInTiff(b.subarray(from + 6, to));
      } catch {
        return 1; // Reads past the end of a damaged block.
      }
    }
  }
  return 1;
}

function orientationInTiff(b: Buffer): number {
  const little = ascii(b, 0, "II");
  if (!little && !ascii(b, 0, "MM")) return 1;
  const u16 = (i: number) => (little ? b.readUInt16LE(i) : b.readUInt16BE(i));
  const u32 = (i: number) => (little ? b.readUInt32LE(i) : b.readUInt32BE(i));
  if (u16(2) !== 42) return 1;
  const directory = u32(4);
  for (let n = 0; n < u16(directory); n++) {
    const entry = directory + 2 + n * 12;
    if (u16(entry) !== 0x0112) continue;
    // One SHORT (type 3) sits in the entry itself.
    const value = u16(entry + 2) === 3 && u32(entry + 4) >= 1 ? u16(entry + 8) : 1;
    return value >= 1 && value <= 8 ? value : 1;
  }
  return 1;
}

function jpegSize(b: Buffer): Size | null {
  for (const { marker, from } of jpegSegments(b)) {
    // Start-of-frame markers, except DHT (C4), JPG (C8) and DAC (CC).
    if (marker < 0xc0 || marker > 0xcf || [0xc4, 0xc8, 0xcc].includes(marker)) continue;
    const size: Size = [b.readUInt16BE(from + 3), b.readUInt16BE(from + 1)];
    // Orientations 5-8 swap the sides once decoded.
    return readJpegOrientation(b) >= 5 ? [size[1], size[0]] : size;
  }
  return null;
}

function webpSize(b: Buffer): Size | null {
  const bits = b.readUInt32LE(21);
  switch (b.toString("latin1", 8, 16)) {
    case "WEBPVP8 ": {
      const started = b.readUIntBE(23, 3) === 0x9d012a;
      return started ? [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff] : null;
    }
    case "WEBPVP8L":
      return b[20] === 0x2f ? [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1] : null;
    case "WEBPVP8X":
      return [b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1];
    default:
      return null;
  }
}

/** The format the first bytes name, whatever follows them. */
export function headerFormat(bytes: Uint8Array): ImageHeaderFormat | undefined {
  const head = Buffer.from(bytes.subarray(0, 12)).toString("latin1");
  if (head.startsWith("\x89PNG")) return "png";
  if (head.startsWith("\xff\xd8")) return "jpeg";
  if (head.startsWith("GIF8")) return "gif";
  if (head.startsWith("RIFF") && head.endsWith("WEBP")) return "webp";
  return undefined;
}

/** Width, height and format from the header alone; a JPEG's as shown upright. */
export function readImageSize(bytes: Uint8Array): ImageHeaderSize | null {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const format = headerFormat(b);
  if (!format) return null;
  let size: Size | null = null;
  try {
    if (format === "jpeg") size = jpegSize(b);
    else if (format === "webp") size = webpSize(b);
    else if (format === "gif") size = [b.readUInt16LE(6), b.readUInt16LE(8)];
    else if (ascii(b, 12, "IHDR")) size = [b.readUInt32BE(16), b.readUInt32BE(20)];
  } catch {
    return null; // The header is cut short.
  }
  if (!size || (format === "png" && size.includes(0))) return null;
  return { width: size[0], height: size[1], format };
}

/** The format by its first bytes, with two that Figma refuses; null for anything else. */
export function sniffImageFormat(bytes: Uint8Array): ImageHeaderFormat | "svg" | "avif" | null {
  const header = readImageSize(bytes);
  if (header) return header.format;
  const b = Buffer.from(bytes.subarray(0, 4096));
  if (b.length >= 16 && ascii(b, 4, "ftyp")) {
    // The major brand, a version, then the compatible brands to the end of the box.
    const brands = b.toString("latin1", 8, Math.max(12, b.readUInt32BE(0))).match(/[^]{4}/g) ?? [];
    if (brands.some((brand, i) => i !== 1 && /^avi[fs]$/.test(brand))) return "avif";
  }
  return /^<svg(?:[\s/>]|$)/i.test(afterProlog(b.toString("utf8"))) ? "svg" : null;
}
