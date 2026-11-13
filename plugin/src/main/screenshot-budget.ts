/** Size budget for screenshots: how far to scale a node, and when to cut it into tiles. */

export interface ImageBudget {
  maxSidePx: number;
  maxBytes: number;
}

export const DEFAULT_BUDGET: ImageBudget = {
  maxSidePx: 2000,
  maxBytes: 1_500_000,
};

/** A band of the export, in export pixels. Same shape as the server's `CropRect`. */
export interface TileRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The server's `MAX_SOURCE_PIXELS`: the most export pixels it will cut into tiles. */
export const MAX_TILED_PIXELS = 40_000_000;

/** Below this scale a tiled export is refused rather than made blurry. */
export const MIN_TILED_SCALE = 0.5;

/** The largest scale at or below `requested` that keeps the longer side within the budget. */
export function fitScale(
  width: number,
  height: number,
  requested: number,
  budget: ImageBudget
): number {
  return Math.min(requested, budget.maxSidePx / Math.max(width, height));
}

/** Plan one tile (normal frames) or full-width bands (frames taller than 3x their width). */
export function planTiles(
  width: number,
  height: number,
  requested: number,
  budget: ImageBudget
): { scale: number; tiles: TileRect[] } {
  if (height <= 3 * width) {
    const scale = fitScale(width, height, requested, budget);
    return {
      scale,
      tiles: [
        {
          x: 0,
          y: 0,
          width: Math.round(width * scale),
          height: Math.round(height * scale),
        },
      ],
    };
  }

  const wanted = Math.min(requested, budget.maxSidePx / width);
  const capScale = Math.sqrt(MAX_TILED_PIXELS / (width * height));
  let scale = Math.min(wanted, capScale);
  // Only the pixel cap can force a refusal; a caller's own small scale is always honoured.
  let capForced = capScale < wanted;
  // Rounding the export size up can push it a few thousand pixels over the cap; nudge the scale down.
  while (Math.round(width * scale) * Math.round(height * scale) > MAX_TILED_PIXELS) {
    scale *= 0.999;
    capForced = true;
  }
  if (capForced && scale < MIN_TILED_SCALE) {
    throw new Error(
      `This frame is ${Math.round(width)}×${Math.round(height)}. Even at half size it is over 40 million pixels, too large to cut into tiles. Screenshot a child frame or section instead.`
    );
  }

  const exportW = Math.round(width * scale);
  const exportH = Math.round(height * scale);
  const tiles: TileRect[] = [];
  for (let y = 0; y < exportH; y += budget.maxSidePx) {
    tiles.push({
      x: 0,
      y,
      width: exportW,
      height: Math.min(budget.maxSidePx, exportH - y),
    });
  }
  return { scale, tiles };
}
