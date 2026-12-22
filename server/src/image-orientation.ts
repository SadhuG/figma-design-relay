/**
 * Reads a JPEG's EXIF Orientation, the 1-8 code a camera writes so a photo taken sideways shows
 * upright. 1 means as stored; 3 is turned 180 degrees, 6 needs a quarter turn clockwise and 8 a
 * quarter turn counter-clockwise; 2, 4, 5 and 7 are mirrored. Anything missing or unreadable is 1.
 */

const u16 = (b: Uint8Array, i: number, little: boolean) =>
  little ? b[i] | (b[i + 1] << 8) : (b[i] << 8) | b[i + 1];
const u32 = (b: Uint8Array, i: number, little: boolean) =>
  little
    ? (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0
    : ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;

/** The Orientation in a TIFF block (the part of an Exif segment after "Exif\0\0"), or 1. */
function orientationInTiff(b: Uint8Array, start: number, end: number): number {
  if (start + 8 > end) return 1;
  const little = b[start] === 0x49 && b[start + 1] === 0x49;
  const big = b[start] === 0x4d && b[start + 1] === 0x4d;
  if (!little && !big) return 1;
  if (u16(b, start + 2, little) !== 42) return 1;
  const ifd = start + u32(b, start + 4, little);
  if (ifd + 2 > end) return 1;
  const count = u16(b, ifd, little);
  for (let n = 0; n < count; n++) {
    const entry = ifd + 2 + n * 12;
    if (entry + 12 > end) return 1;
    if (u16(b, entry, little) !== 0x0112) continue;
    // A SHORT (type 3) with one value sits in the first two bytes of the value field.
    if (u16(b, entry + 2, little) !== 3 || u32(b, entry + 4, little) < 1) return 1;
    const value = u16(b, entry + 8, little);
    return value >= 1 && value <= 8 ? value : 1;
  }
  return 1;
}

/** The EXIF Orientation (1-8) of a JPEG, or 1 when there is none or the block is damaged. */
export function readJpegOrientation(bytes: Uint8Array): number {
  const b = bytes;
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return 1;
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
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      i += 2;
      continue;
    }
    // Start of scan or end of image: the metadata is behind us.
    if (marker === 0xda || marker === 0xd9) return 1;
    const length = (b[i + 2] << 8) | b[i + 3];
    if (length < 2) return 1;
    const end = Math.min(b.length, i + 2 + length);
    const isExif =
      marker === 0xe1 &&
      end - (i + 4) >= 6 &&
      b[i + 4] === 0x45 && // E
      b[i + 5] === 0x78 && // x
      b[i + 6] === 0x69 && // i
      b[i + 7] === 0x66 && // f
      b[i + 8] === 0 &&
      b[i + 9] === 0;
    if (isExif) return orientationInTiff(b, i + 10, end);
    i += 2 + length;
  }
  return 1;
}
