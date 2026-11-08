/** Pure image maths for the panel's canvas work. */

export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type OutFormat = "png" | "jpeg" | "webp";

export type SniffedFormat = "png" | "jpeg" | "webp" | "gif" | "unknown";

/** Names the format from magic bytes; `createImageBitmap` cannot say. */
export function sniffFormat(bytes: Uint8Array): SniffedFormat {
  const at = (i: number) => bytes[i] ?? -1;
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return "png";
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return "jpeg";
  if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x38) return "gif";
  if (
    at(0) === 0x52 &&
    at(1) === 0x49 &&
    at(2) === 0x46 &&
    at(3) === 0x46 &&
    at(8) === 0x57 &&
    at(9) === 0x45 &&
    at(10) === 0x42 &&
    at(11) === 0x50
  ) {
    return "webp";
  }
  return "unknown";
}

/** Keeps the aspect ratio when one side is given, never upscales, whole pixels, at least 1. */
export function targetSize(
  width: number,
  height: number,
  opts: { maxSidePx?: number; width?: number; height?: number }
): { width: number; height: number } {
  let w = width;
  let h = height;
  if (opts.width !== undefined && opts.height !== undefined) {
    w = opts.width;
    h = opts.height;
  } else if (opts.width !== undefined) {
    w = opts.width;
    h = (height * opts.width) / width;
  } else if (opts.height !== undefined) {
    h = opts.height;
    w = (width * opts.height) / height;
  } else if (opts.maxSidePx !== undefined) {
    const scale = opts.maxSidePx / Math.max(width, height);
    w = width * scale;
    h = height * scale;
  }
  return {
    width: Math.max(1, Math.round(Math.min(w, width))),
    height: Math.max(1, Math.round(Math.min(h, height))),
  };
}

export const MAX_RESULT_SIDE_PX = 16_384;
export const MAX_PIXELS = 100_000_000;

/** Refuses a result over the per-side or total pixel limit; millions shown to one decimal. */
export function checkResultSize(width: number, height: number): void {
  if (width > MAX_RESULT_SIDE_PX || height > MAX_RESULT_SIDE_PX || width * height > MAX_PIXELS) {
    const millions = ((width * height) / 1_000_000).toFixed(1);
    throw new Error(
      `The result would be ${width}×${height} px (${millions} million pixels). The limit is 16,384 px on a side and 100 million pixels; ask for a smaller size.`
    );
  }
}

/** Trims a rectangle to the image; throws when nothing is left. */
export function clampCrop(rect: CropRect, width: number, height: number): CropRect {
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(width, Math.ceil(rect.x + rect.width));
  const y1 = Math.min(height, Math.ceil(rect.y + rect.height));
  if (x1 <= x0 || y1 <= y0) {
    throw new Error(
      `Crop area is outside the image (${width}×${height}). Pass x, y, width, height inside it.`
    );
  }
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}
