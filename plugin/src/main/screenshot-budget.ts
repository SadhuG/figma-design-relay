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

/** A tall export plus its base64 must stay under the relay socket's 100 MB message limit. */
export const MAX_TILED_EXPORT_BYTES = 60_000_000;

/** Export once at `scale`; if the bytes are over budget, export once more, smaller, and keep that. */
export async function exportWithinBudget(
  exportAt: (scale: number) => Promise<Uint8Array>,
  scale: number,
  budget: ImageBudget
): Promise<{ bytes: Uint8Array; scaleUsed: number }> {
  const first = await exportAt(scale);
  if (first.length <= budget.maxBytes) return { bytes: first, scaleUsed: scale };
  const reduced = scale * Math.sqrt(budget.maxBytes / first.length) * 0.9;
  return { bytes: await exportAt(reduced), scaleUsed: reduced };
}

/** The pixel size a PNG declares in its IHDR header (bytes 16-23, big-endian), or null. */
export function readPngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (signature.some((value, i) => bytes[i] !== value)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** Full-width bands `maxSidePx` tall, the last one shorter. */
export function bandTiles(width: number, height: number, maxSidePx: number): TileRect[] {
  const tiles: TileRect[] = [];
  for (let y = 0; y < height; y += maxSidePx) {
    tiles.push({ x: 0, y, width, height: Math.min(maxSidePx, height - y) });
  }
  return tiles;
}

export interface FittedExport {
  bytes: Uint8Array;
  scaleUsed: number;
  width: number;
  height: number;
  tiles?: TileRect[];
}

/** Export one node within the image budget: a single fitted image, or one tall export plus a tile plan. */
export async function exportFitted(options: {
  width: number;
  height: number;
  requested: number;
  format: "PNG" | "JPG";
  fit: "tiles" | "single";
  budget: ImageBudget;
  exportAt: (scale: number) => Promise<Uint8Array>;
}): Promise<FittedExport> {
  const { width, height, requested, format, budget, exportAt } = options;
  const tiling = options.fit === "tiles" && format === "PNG";
  const plan = tiling ? planTiles(width, height, requested, budget) : null;

  if (plan && plan.tiles.length > 1) {
    const bytes = await exportAt(plan.scale);
    if (bytes.length > MAX_TILED_EXPORT_BYTES) {
      throw new Error(
        `This frame exports to ${Math.round(bytes.length / 1_000_000)} MB, too large to send. Screenshot a child frame, or pass a smaller scale.`
      );
    }
    const real = readPngSize(bytes) ?? {
      width: Math.round(width * plan.scale),
      height: Math.round(height * plan.scale),
    };
    return {
      bytes,
      scaleUsed: plan.scale,
      width: real.width,
      height: real.height,
      tiles: bandTiles(real.width, real.height, budget.maxSidePx),
    };
  }

  const start = plan ? plan.scale : fitScale(width, height, requested, budget);
  const { bytes, scaleUsed } = await exportWithinBudget(exportAt, start, budget);
  const real = (format === "PNG" ? readPngSize(bytes) : null) ?? {
    width: Math.round(width * scaleUsed),
    height: Math.round(height * scaleUsed),
  };
  return { bytes, scaleUsed, width: real.width, height: real.height };
}
