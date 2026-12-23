/** Size budget for screenshots: how far to scale a node, and when to cut it into tiles. */
import { fail } from "./util";

export interface ImageBudget {
  maxSidePx: number;
  maxBytes: number;
}

export const DEFAULT_BUDGET: ImageBudget = { maxSidePx: 2000, maxBytes: 1_500_000 };

type Size = { width: number; height: number };

/** A part of the export, in export pixels. Same shape as the server's `CropRect`. */
export type TileRect = Size & { x: number; y: number };

/** The server's `MAX_SOURCE_PIXELS`: the most export pixels it will cut into tiles. */
export const MAX_TILED_PIXELS = 40_000_000;

/** The server's `MAX_SOURCE_SIDE_PX`: the longest side it, and Figma, decode. */
export const MAX_TILED_SIDE_PX = 32_767;

/** Below this scale a tiled export is refused rather than made blurry. */
export const MIN_TILED_SCALE = 0.5;

/** Tiled exports never go above this scale: agents read 1x fine, and 2x only multiplies the tiles. */
export const MAX_TILED_SCALE = 1;

const scaled = ({ width, height }: Size, scale: number): Size => ({
  width: Math.round(width * scale),
  height: Math.round(height * scale),
});

/** The largest scale at or below `requested` that keeps the longer side within the budget. */
export const fitScale = (
  width: number,
  height: number,
  requested: number,
  budget: ImageBudget
): number => Math.min(requested, budget.maxSidePx / Math.max(width, height));

/** The decode limits an export at this scale would break, in words. */
const brokenLimits = (size: Size, scale: number): string[] => {
  const { width, height } = scaled(size, scale);
  return [
    ...(Math.max(width, height) > MAX_TILED_SIDE_PX
      ? ["32,767 px on a side (the most Figma and the relay decode)"]
      : []),
    ...(width * height > MAX_TILED_PIXELS ? ["40 million pixels"] : []),
  ];
};

/** The scale a tiled plan settles on, or a refusal when only the decode limits push it too low. */
function tiledScale(
  size: Size,
  wanted: number,
  requested: number,
  subject: string,
  hasChildren: boolean
): number {
  const { width, height } = size;
  let scale = Math.min(
    wanted,
    Math.sqrt(MAX_TILED_PIXELS / (width * height)),
    MAX_TILED_SIDE_PX / Math.max(width, height)
  );
  // Rounding the export size up can push it just over a limit; nudge the scale down.
  while (brokenLimits(size, scale).length > 0) scale *= 0.999;
  // A caller's own small scale is honoured. The band width lowering it is no reason to go lower.
  if (scale === wanted || scale >= MIN_TILED_SCALE || requested < MIN_TILED_SCALE) return scale;
  const floor = Math.min(wanted, MIN_TILED_SCALE);
  if (brokenLimits(size, floor).length === 0) return floor;
  return fail(
    `${subject} is ${Math.round(width)}×${Math.round(height)}. Even at half size it is over ${brokenLimits(size, MIN_TILED_SCALE).join(" and ")}, too large to cut into tiles. ${hasChildren ? "Screenshot a child layer instead, or pass a scale under 0.5." : "Pass a scale under 0.5 instead."}`
  );
}

/** Row-major cells at most `maxSidePx` on each side, the last column and row shorter. */
export function gridTiles(
  width: number,
  height: number,
  maxSidePx: number,
  columnWidth = maxSidePx
): TileRect[] {
  const tiles: TileRect[] = [];
  for (let y = 0; y < height; y += maxSidePx) {
    let x = 0;
    do {
      const size = {
        width: Math.min(columnWidth, width - x),
        height: Math.min(maxSidePx, height - y),
      };
      tiles.push({ x, y, ...size });
      x += columnWidth;
    } while (x < width);
  }
  return tiles;
}

/** Full-width bands `maxSidePx` tall, the last one shorter. */
export const bandTiles = (width: number, height: number, maxSidePx: number): TileRect[] =>
  gridTiles(width, height, maxSidePx, width);

/**
 * Plan one tile (normal frames), full-width bands (frames taller than 3x their width), or a
 * row-major grid (wide frames that would drop under half size as a single image).
 * `subject` names the node in a refusal, which advises a child layer only if it has one.
 */
export function planTiles(
  width: number,
  height: number,
  requested: number,
  budget: ImageBudget,
  subject = "This frame",
  hasChildren = true
): { scale: number; tiles: TileRect[]; kind: "single" | "bands" | "grid" } {
  const { maxSidePx } = budget;
  const size = { width, height };
  const tall = height > 3 * width;
  if (!tall && maxSidePx / Math.max(width, height) >= MIN_TILED_SCALE) {
    const scale = fitScale(width, height, requested, budget);
    return { scale, tiles: [{ x: 0, y: 0, ...scaled(size, scale) }], kind: "single" };
  }
  const most = tall ? Math.min(MAX_TILED_SCALE, maxSidePx / width) : MIN_TILED_SCALE;
  const scale = tiledScale(size, Math.min(requested, most), requested, subject, hasChildren);
  const shot = scaled(size, scale);
  const cut = tall ? bandTiles : gridTiles;
  return {
    scale,
    tiles: cut(shot.width, shot.height, maxSidePx),
    kind: tall ? "bands" : "grid",
  };
}

/** A tall export plus its base64 must stay under the relay socket's 100 MB message limit. */
export const MAX_TILED_EXPORT_BYTES = 60_000_000;

/** The most full-size exports (save_screenshots, raw, SVG, PDF) one message may carry. */
export const MAX_FULL_EXPORT_BYTES = 75_000_000;

/** The relay's socket closes on a message over 100 MiB; 1 MB is left for the reply's wrapping. */
export const MAX_EXPORT_MESSAGE_BYTES = 100 * 1024 * 1024 - 1_000_000;

/** The length of `bytes` bytes in base64, as the reply carries them. */
export const encodedSize = (bytes: number): number => 4 * Math.ceil(bytes / 3);

/** The bytes `text` takes in UTF-8; an unpaired surrogate is sent as U+FFFD, 3 bytes. */
export const utf8Length = (text: string): number =>
  Array.from(text, (ch) => ch.codePointAt(0)!).reduce(
    (sum, code) => sum + (code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4),
    0
  );

/** What an export's entry adds to the reply besides its base64: ids, name, size, tiles. */
export const entrySize = (entry: Record<string, unknown>): number =>
  utf8Length(JSON.stringify({ ...entry, base64: "" })) + 1;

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
export function readPngSize(bytes: Uint8Array): Size | null {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 24 || signature.some((value, i) => bytes[i] !== value)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

const mb = (bytes: number): string => `${Math.round(bytes / 1_000_000)} MB`;

/**
 * Tracks the bytes of every export in one call: all nodes travel in one socket message, so their
 * total must stay under the cap, and the reply they make under MAX_EXPORT_MESSAGE_BYTES.
 * @param count - How many layers the call exports, for the message.
 * @param scalable - Whether a smaller scale would help: not for SVG or PDF, which ignore it.
 * @returns A function to call with each export's byte length, the size of its entry's other
 * fields (`entrySize`), its node id and whether it has child layers. It throws past a limit.
 */
export function createTotalGuard(
  count: number,
  cap = MAX_TILED_EXPORT_BYTES,
  scalable = true
): (bytes: number, otherFields?: number, nodeId?: string, hasChildren?: boolean) => void {
  let total = 0;
  let message = 0;
  let measured = 0;
  return (bytes, otherFields = 0, nodeId, hasChildren = true) => {
    measured++;
    const own = encodedSize(bytes) + otherFields;
    total += bytes;
    message += own;
    /** A layer over a limit by itself: separate calls would not help it. */
    const alone = (what: string) => {
      const which = count === 1 ? "This export" : `Layer ${measured} of these ${count}`;
      const advice = hasChildren
        ? `Export a child layer${scalable ? ", or pass a smaller scale" : ""}.`
        : scalable
          ? "Pass a smaller scale."
          : "It has no child layers to export instead: export it as PNG or JPG at a smaller scale.";
      fail(
        `${nodeId ? `Layer ${nodeId}` : which} ${what}${count === 1 ? "" : " on its own"}, too large to send. ${advice}`
      );
    };
    const together = (what: string) =>
      fail(
        `${measured < count ? `The first ${measured} of these ${count} layers already` : `These ${count} layers`} ${what} together, too large to send at once. Screenshot them in separate calls.`
      );
    if (bytes > cap) alone(`is ${mb(bytes)}`);
    if (own > MAX_EXPORT_MESSAGE_BYTES) alone(`comes to ${mb(own)} to send`);
    if (total > cap) together(`export to ${mb(total)}`);
    if (message > MAX_EXPORT_MESSAGE_BYTES) together(`come to ${mb(message)} to send`);
  };
}

export type FittedExport = Size & { bytes: Uint8Array; scaleUsed: number; tiles?: TileRect[] };

/** Export one node within the image budget: one fitted image, or one large export plus its tiles. */
export async function exportFitted({
  width,
  height,
  requested,
  format,
  fit,
  budget,
  subject = "This frame",
  hasChildren = true,
  exportAt,
}: Size & {
  requested: number;
  format: "PNG" | "JPG";
  fit: "tiles" | "single";
  budget: ImageBudget;
  /** Names the node in refusals, as `"name" (id)`. */
  subject?: string;
  /** Whether the node has child layers to screenshot instead. */
  hasChildren?: boolean;
  exportAt: (scale: number) => Promise<Uint8Array>;
}): Promise<FittedExport> {
  const sizeOf = (bytes: Uint8Array, scale: number): Size =>
    (format === "PNG" ? readPngSize(bytes) : null) ?? scaled({ width, height }, scale);
  const plan =
    fit === "tiles" && format === "PNG"
      ? planTiles(width, height, requested, budget, subject, hasChildren)
      : undefined;
  if (!plan || plan.tiles.length <= 1) {
    const start = plan?.scale ?? fitScale(width, height, requested, budget);
    const { bytes, scaleUsed } = await exportWithinBudget(exportAt, start, budget);
    return { bytes, scaleUsed, ...sizeOf(bytes, scaleUsed) };
  }
  const bytes = await exportAt(plan.scale);
  if (bytes.length > MAX_TILED_EXPORT_BYTES) {
    fail(
      `${subject} exports to ${mb(bytes.length)}, too large to send. ${hasChildren ? "Screenshot a child layer, or pass a smaller scale." : "Pass a smaller scale."}`
    );
  }
  const real = sizeOf(bytes, plan.scale);
  const cut = plan.kind === "grid" ? gridTiles : bandTiles;
  const tiles = cut(real.width, real.height, budget.maxSidePx);
  return { bytes, scaleUsed: plan.scale, ...real, tiles };
}
