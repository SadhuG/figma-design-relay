import { readJpegOrientation } from "./image-orientation.js";

export type ImageHeaderFormat = "png" | "jpeg" | "gif" | "webp";

export interface ImageHeaderSize {
  width: number;
  height: number;
  format: ImageHeaderFormat;
}

const ascii = (bytes: Uint8Array, start: number, text: string): boolean =>
  text.length + start <= bytes.length &&
  [...text].every((c, i) => bytes[start + i] === c.charCodeAt(0));

const u16le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8);
const u16be = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1];
const u24le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const u32be = (b: Uint8Array, i: number) =>
  ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;

function readPng(b: Uint8Array): ImageHeaderSize | null {
  // 8-byte signature, then the IHDR chunk: length, "IHDR", width, height.
  if (b.length < 24 || !ascii(b, 12, "IHDR")) return null;
  const width = u32be(b, 16);
  const height = u32be(b, 20);
  // The PNG spec requires both to be at least 1.
  if (width === 0 || height === 0) return null;
  return { width, height, format: "png" };
}

function readGif(b: Uint8Array): ImageHeaderSize | null {
  if (b.length < 10) return null;
  return { width: u16le(b, 6), height: u16le(b, 8), format: "gif" };
}

function readJpeg(b: Uint8Array): ImageHeaderSize | null {
  let i = 2;
  while (i + 3 < b.length) {
    if (b[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = b[i + 1];
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    // Standalone markers carry no length.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      i += 2;
      continue;
    }
    // Start-of-frame markers, except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (i + 9 > b.length) return null;
      const width = u16be(b, i + 7);
      const height = u16be(b, i + 5);
      // A photo stored sideways (EXIF orientation 5-8) is upright once decoded: report that size.
      return readJpegOrientation(b) >= 5
        ? { width: height, height: width, format: "jpeg" }
        : { width, height, format: "jpeg" };
    }
    i += 2 + u16be(b, i + 2);
  }
  return null;
}

function readWebp(b: Uint8Array): ImageHeaderSize | null {
  if (b.length < 25 || !ascii(b, 0, "RIFF") || !ascii(b, 8, "WEBP")) return null;
  if (ascii(b, 12, "VP8 ")) {
    // Lossy: frame tag (3 bytes), start code 9d 01 2a, then 14-bit width and height.
    if (b.length < 30 || b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return { width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff, format: "webp" };
  }
  if (ascii(b, 12, "VP8L")) {
    if (b[20] !== 0x2f) return null;
    const bits = (b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)) >>> 0;
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, format: "webp" };
  }
  if (ascii(b, 12, "VP8X")) {
    if (b.length < 30) return null;
    return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1, format: "webp" };
  }
  return null;
}

/** A format `sniffImageFormat` recognises: the four readImageSize reads, plus two Figma refuses. */
export type SniffedFormat = ImageHeaderFormat | "svg" | "avif";

/** AVIF's ISO-BMFF brands (still image and sequence). */
const AVIF_BRANDS = new Set(["avif", "avis"]);

/** An ISO-BMFF `ftyp` box naming an AVIF brand, as its major brand or a compatible one. */
function isAvif(b: Uint8Array): boolean {
  if (b.length < 16 || !ascii(b, 4, "ftyp")) return false;
  const boxEnd = Math.min(u32be(b, 0), b.length);
  const brandAt = (i: number) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
  if (AVIF_BRANDS.has(brandAt(8))) return true;
  // Major brand, minor version, then compatible brands to the end of the box.
  for (let i = 16; i + 4 <= boxEnd; i += 4) if (AVIF_BRANDS.has(brandAt(i))) return true;
  return false;
}

/**
 * SVG markup: after an optional BOM, whitespace, XML prolog, comments and doctype, the first
 * element is `<svg`. Only the first 4 KB are read.
 */
function isSvg(b: Uint8Array): boolean {
  let text = Buffer.from(b.subarray(0, 4096)).toString("utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  for (;;) {
    text = text.trimStart();
    if (text.startsWith("<?")) {
      const end = text.indexOf("?>");
      if (end < 0) return false;
      text = text.slice(end + 2);
    } else if (text.startsWith("<!--")) {
      const end = text.indexOf("-->");
      if (end < 0) return false;
      text = text.slice(end + 3);
    } else if (text.startsWith("<!")) {
      const end = text.indexOf(">");
      if (end < 0) return false;
      text = text.slice(end + 1);
    } else {
      break;
    }
  }
  if (!text.toLowerCase().startsWith("<svg")) return false;
  const after = text.charAt(4);
  return after === "" || after === ">" || after === "/" || after.trim() === "";
}

/**
 * The image format by its first bytes: PNG, JPEG, GIF and WebP as readImageSize reads them, SVG
 * markup, or AVIF; null for anything else.
 */
export function sniffImageFormat(bytes: Uint8Array): SniffedFormat | null {
  const header = readImageSize(bytes);
  if (header) return header.format;
  if (isAvif(bytes)) return "avif";
  if (isSvg(bytes)) return "svg";
  return null;
}

/** Reads width, height and format from the file header alone; a JPEG with an EXIF turn of 5-8 reports its upright size. Null when the bytes are not PNG, JPEG, GIF or WebP. */
export function readImageSize(bytes: Uint8Array): ImageHeaderSize | null {
  const b = bytes;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return readPng(b);
  if (b[0] === 0xff && b[1] === 0xd8) return readJpeg(b);
  if (ascii(b, 0, "GIF8")) return readGif(b);
  if (ascii(b, 0, "RIFF")) return readWebp(b);
  return null;
}
