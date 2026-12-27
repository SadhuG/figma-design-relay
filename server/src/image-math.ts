export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type OutFormat = "png" | "jpeg" | "webp";

/** RGBA, four bytes a pixel. */
export interface Pixels {
  rgba: Uint8Array;
  width: number;
  height: number;
}

type Size = { width: number; height: number };

/** The most pixels the relay decodes or makes: a helper holds every one in memory. */
export const MAX_PIXELS = 40_000_000;
/** The longest side of a source. */
const MAX_SOURCE_SIDE_PX = 32_767;
export const MAX_RESULT_SIDE_PX = 16_384;

export const GIF_REFUSAL =
  "process_image can only measure GIFs. Convert it to PNG first, then resize or crop.";

/** The largest size within every bound given that keeps the proportions. Never enlarges. */
export function targetSize(
  width: number,
  height: number,
  bounds: { maxSidePx?: number; width?: number; height?: number }
): Size {
  const scale = Math.min(
    1,
    (bounds.maxSidePx ?? Infinity) / Math.max(width, height),
    (bounds.width ?? Infinity) / width,
    (bounds.height ?? Infinity) / height
  );
  const scaled = (side: number) => Math.max(1, Math.round(side * scale));
  return { width: scaled(width), height: scaled(height) };
}

/** Refuse an inline result over the 8,000 px Anthropic's API takes. */
export function checkInlineSide(width: number, height: number): void {
  if (Math.max(width, height) > 8_000) {
    throw new Error(
      `Result is ${width}×${height} px; inline images are limited to 8,000 px on a side. Pass output.path to save it as a file, or a smaller maxSidePx.`
    );
  }
}

/** Whether a source is over what the relay decodes: check its header's size before decoding. */
export const isOverSourceLimit = (width: number, height: number): boolean =>
  Math.max(width, height) > MAX_SOURCE_SIDE_PX || width * height > MAX_PIXELS;

/** To one decimal, rounded up so a size over the limit never reads as 40.0. */
export const millionPixels = (pixels: number): string =>
  (Math.ceil(pixels / 100_000) / 10).toFixed(1);

export function checkResultSize(width: number, height: number): void {
  if (Math.max(width, height) > MAX_RESULT_SIDE_PX || width * height > MAX_PIXELS) {
    throw new Error(
      `The result would be ${width}×${height} px (${millionPixels(width * height)} million pixels). The limit is 16,384 px on a side and 40 million pixels; ask for a smaller size.`
    );
  }
}

/** The whole pixels of a rectangle that are inside the image. */
export function clampCrop(rect: CropRect, width: number, height: number): CropRect {
  const x = Math.max(0, Math.floor(rect.x));
  const y = Math.max(0, Math.floor(rect.y));
  const right = Math.min(width, Math.ceil(rect.x + rect.width));
  const bottom = Math.min(height, Math.ceil(rect.y + rect.height));
  if (right <= x || bottom <= y) {
    throw new Error(
      `Crop area is outside the image (${width}×${height}). Pass x, y, width, height inside it.`
    );
  }
  return { x, y, width: right - x, height: bottom - y };
}

/** Copy the part of an image a rectangle covers. */
export function cropPixels(image: Pixels, rect: CropRect): Pixels {
  const { x, y, width, height } = clampCrop(rect, image.width, image.height);
  const rgba = new Uint8Array(width * height * 4);
  for (let row = 0; row < height; row++) {
    const from = ((y + row) * image.width + x) * 4;
    rgba.set(image.rgba.subarray(from, from + width * 4), row * width * 4);
  }
  return { rgba, width, height };
}

/** Turn an image upright for its EXIF orientation (1-8); 5-8 swap width and height. */
export function orientPixels(image: Pixels, orientation: number): Pixels {
  if (orientation < 2 || orientation > 8) return image;
  const swaps = orientation >= 5;
  const flipsX = [2, 3, 7, 8].includes(orientation);
  const flipsY = [3, 4, 6, 7].includes(orientation);
  const [width, height] = swaps ? [image.height, image.width] : [image.width, image.height];
  // Whole pixels as 32-bit words; a copy, since the source may not be aligned to four bytes.
  const from = new Uint32Array(image.rgba.slice().buffer);
  const to = new Uint32Array(from.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [sx, sy] = swaps ? [y, x] : [x, y];
      const column = flipsX ? image.width - 1 - sx : sx;
      const row = flipsY ? image.height - 1 - sy : sy;
      to[y * width + x] = from[row * image.width + column];
    }
  }
  return { rgba: new Uint8Array(to.buffer), width, height };
}
