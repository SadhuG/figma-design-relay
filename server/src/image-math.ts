/** Pure image maths for the server image toolkit. */

export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type OutFormat = "png" | "jpeg" | "webp";

export type SniffedFormat = "png" | "jpeg" | "webp" | "gif" | "unknown";

/** Names the format from the file's first bytes (magic numbers). */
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

/**
 * The largest size that keeps the aspect ratio, fits every bound given (`maxSidePx` on the
 * longer side, `width`, `height`) and never enlarges. Whole pixels, at least 1.
 */
export function targetSize(
  width: number,
  height: number,
  opts: { maxSidePx?: number; width?: number; height?: number }
): { width: number; height: number } {
  let scale = 1;
  if (opts.maxSidePx !== undefined)
    scale = Math.min(scale, opts.maxSidePx / Math.max(width, height));
  if (opts.width !== undefined) scale = Math.min(scale, opts.width / width);
  if (opts.height !== undefined) scale = Math.min(scale, opts.height / height);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** Longest side of an inline image block; larger images are refused by Anthropic's API. */
export const MAX_INLINE_SIDE_PX = 8_000;

/** Refuses an inline result whose longer side is over the inline limit. */
export function checkInlineSide(width: number, height: number): void {
  if (Math.max(width, height) > MAX_INLINE_SIDE_PX) {
    throw new Error(
      `Result is ${width}×${height} px; inline images are limited to 8,000 px on a side. Pass output.path to save it as a file, or a smaller maxSidePx.`
    );
  }
}

/** Said when a GIF is asked for anything but its size. */
export const GIF_REFUSAL =
  "process_image can only measure GIFs. Convert it to PNG first, then resize or crop.";

export const MAX_RESULT_SIDE_PX = 16_384;
export const MAX_PIXELS = 40_000_000;

/** The largest source the relay decodes: decoding holds every pixel in a helper's memory. */
export const MAX_SOURCE_SIDE_PX = 32_767;
export const MAX_SOURCE_PIXELS = 40_000_000;

/**
 * Whether a source, by its header's size, is over what the relay decodes. Every path that
 * decodes (the runner's transform and tiles, fitting a screenshot) checks this first, so an
 * oversized image is refused from its header and never decoded.
 */
export const isOverSourceLimit = (width: number, height: number): boolean =>
  width > MAX_SOURCE_SIDE_PX || height > MAX_SOURCE_SIDE_PX || width * height > MAX_SOURCE_PIXELS;

/** Millions of pixels to one decimal, rounded up so an over-limit size never reads as 40.0. */
export const millionPixels = (pixels: number): string =>
  (Math.ceil(pixels / 100_000) / 10).toFixed(1);

/** Refuses a result over the per-side or total pixel limit; millions shown to one decimal. */
export function checkResultSize(width: number, height: number): void {
  if (width > MAX_RESULT_SIDE_PX || height > MAX_RESULT_SIDE_PX || width * height > MAX_PIXELS) {
    const pixels = width * height;
    // Rounded up when over the limit, so an over-limit result never reads as exactly 40.0.
    const millions = (
      pixels > MAX_PIXELS ? Math.ceil(pixels / 100_000) / 10 : pixels / 1_000_000
    ).toFixed(1);
    throw new Error(
      `The result would be ${width}×${height} px (${millions} million pixels). The limit is ${MAX_RESULT_SIDE_PX.toLocaleString("en-US")} px on a side and ${MAX_PIXELS / 1_000_000} million pixels; ask for a smaller size.`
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

/** Copies a rectangle (already clamped to the image) out of RGBA pixels into its own buffer. */
export function cropPixels(
  rgba: Uint8Array,
  width: number,
  height: number,
  rect: CropRect
): { rgba: Uint8Array; width: number; height: number } {
  const whole = [rect.x, rect.y, rect.width, rect.height].every(Number.isInteger);
  if (
    !whole ||
    rect.x < 0 ||
    rect.y < 0 ||
    rect.width < 1 ||
    rect.height < 1 ||
    rect.x + rect.width > width ||
    rect.y + rect.height > height
  ) {
    // Every caller clamps first (clampCrop); this is a bug, not an image to zero-fill.
    throw new Error(
      `The crop ${rect.width}×${rect.height} at (${rect.x}, ${rect.y}) is not inside the ${width}×${height} image.`
    );
  }
  const out = new Uint8Array(rect.width * rect.height * 4);
  for (let row = 0; row < rect.height; row++) {
    const from = ((rect.y + row) * width + rect.x) * 4;
    out.set(rgba.subarray(from, from + rect.width * 4), row * rect.width * 4);
  }
  return { rgba: out, width: rect.width, height: rect.height };
}

/**
 * Turns RGBA pixels upright for an EXIF Orientation (1-8). 1 returns the input untouched; 5-8
 * swap width and height. A plain pixel copy, no resampling.
 */
export function orientPixels(
  rgba: Uint8Array,
  width: number,
  height: number,
  orientation: number
): { rgba: Uint8Array; width: number; height: number } {
  if (orientation < 2 || orientation > 8) return { rgba, width, height };
  const swap = orientation >= 5;
  const outWidth = swap ? height : width;
  const outHeight = swap ? width : height;
  const out = new Uint8Array(rgba.length);
  for (let y = 0; y < outHeight; y++) {
    for (let x = 0; x < outWidth; x++) {
      let sx: number;
      let sy: number;
      switch (orientation) {
        case 2:
          sx = width - 1 - x;
          sy = y;
          break;
        case 3:
          sx = width - 1 - x;
          sy = height - 1 - y;
          break;
        case 4:
          sx = x;
          sy = height - 1 - y;
          break;
        case 5:
          sx = y;
          sy = x;
          break;
        case 6:
          sx = y;
          sy = height - 1 - x;
          break;
        case 7:
          sx = width - 1 - y;
          sy = height - 1 - x;
          break;
        default:
          sx = width - 1 - y;
          sy = x;
      }
      const from = (sy * width + sx) * 4;
      const to = (y * outWidth + x) * 4;
      out[to] = rgba[from];
      out[to + 1] = rgba[from + 1];
      out[to + 2] = rgba[from + 2];
      out[to + 3] = rgba[from + 3];
    }
  }
  return { rgba: out, width: outWidth, height: outHeight };
}
