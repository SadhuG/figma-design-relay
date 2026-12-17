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

/**
 * The server's `MAX_SOURCE_SIDE_PX`: the longest side it decodes to cut tiles, Figma's own
 * 32,767 px decode limit. A tall band plan can be under 40 MP and still over it.
 */
export const MAX_TILED_SIDE_PX = 32_767;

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

/** Tiled exports never go above this scale: agents read 1x fine, and 2x only multiplies the tiles. */
export const MAX_TILED_SCALE = 1;

/**
 * The scale a tiled plan settles on, within both decode limits (40 million pixels and 32,767 px
 * on a side), or a refusal when only those limits push it under the floor, naming the one that
 * did.
 */
function tiledScale(
  width: number,
  height: number,
  wanted: number,
  capScale: number,
  subject: string,
  requested: number,
  hasChildren: boolean
): number {
  const sideScale = MAX_TILED_SIDE_PX / Math.max(width, height);
  const limit = Math.min(capScale, sideScale);
  let scale = Math.min(wanted, limit);
  // Only the decode limits can force a refusal; a caller's own small scale is always honoured.
  let capForced = limit < wanted;
  const over = (s: number) =>
    Math.round(width * s) * Math.round(height * s) > MAX_TILED_PIXELS ||
    Math.max(Math.round(width * s), Math.round(height * s)) > MAX_TILED_SIDE_PX;
  // Rounding the export size up can push it just over a limit; nudge the scale down.
  while (over(scale)) {
    scale *= 0.999;
    capForced = true;
  }
  // Only the caller's ORIGINAL request opts in to sub-half output: `wanted` may already be under
  // half because the band width lowered it, which is no reason to let the limits go lower still.
  if (capForced && scale < MIN_TILED_SCALE && requested >= MIN_TILED_SCALE) {
    // The cutoff and the reason use the same rounded-pixel test as the export: a fractional size
    // whose export at the planned floor rounds inside both limits is planned there, not refused.
    const floor = Math.min(wanted, MIN_TILED_SCALE);
    if (!over(floor)) return floor;
    const halfW = Math.round(width * MIN_TILED_SCALE);
    const halfH = Math.round(height * MIN_TILED_SCALE);
    // Name every limit the half-size export would still break.
    const broken = [
      ...(Math.max(halfW, halfH) > MAX_TILED_SIDE_PX
        ? ["32,767 px on a side (the most Figma and the relay decode)"]
        : []),
      ...(halfW * halfH > MAX_TILED_PIXELS ? ["40 million pixels"] : []),
    ];
    throw new Error(
      `${subject} is ${Math.round(width)}×${Math.round(height)}. Even at half size it is over ${broken.join(" and ")}, too large to cut into tiles. ${hasChildren ? "Screenshot a child layer instead, or pass a scale under 0.5." : "Pass a scale under 0.5 instead."}`
    );
  }
  return scale;
}

/**
 * Plan one tile (normal frames), full-width bands (frames taller than 3x their width), or a
 * row-major grid (wide frames that would drop under half size as a single image).
 * `subject` starts any refusal; callers pass the node's name and id. `hasChildren: false` (a layer
 * with no child layers) drops the advice to screenshot a child layer.
 */
export function planTiles(
  width: number,
  height: number,
  requested: number,
  budget: ImageBudget,
  subject = "This frame",
  hasChildren = true
): { scale: number; tiles: TileRect[]; kind: "single" | "bands" | "grid" } {
  const capScale = Math.sqrt(MAX_TILED_PIXELS / (width * height));
  if (height > 3 * width) {
    const wanted = Math.min(requested, MAX_TILED_SCALE, budget.maxSidePx / width);
    const scale = tiledScale(width, height, wanted, capScale, subject, requested, hasChildren);
    const tiles = bandTiles(
      Math.round(width * scale),
      Math.round(height * scale),
      budget.maxSidePx
    );
    return { scale, tiles, kind: "bands" };
  }

  if (budget.maxSidePx / Math.max(width, height) < MIN_TILED_SCALE) {
    const wanted = Math.min(requested, MIN_TILED_SCALE);
    const scale = tiledScale(width, height, wanted, capScale, subject, requested, hasChildren);
    const tiles = gridTiles(
      Math.round(width * scale),
      Math.round(height * scale),
      budget.maxSidePx
    );
    return { scale, tiles, kind: "grid" };
  }

  const scale = fitScale(width, height, requested, budget);
  return {
    scale,
    tiles: [{ x: 0, y: 0, width: Math.round(width * scale), height: Math.round(height * scale) }],
    kind: "single",
  };
}

/** A tall export plus its base64 must stay under the relay socket's 100 MB message limit. */
export const MAX_TILED_EXPORT_BYTES = 60_000_000;

/**
 * The most full-size exports (save_screenshots, raw, SVG, PDF) one message may carry: their
 * base64 is a third larger, and the socket refuses a message over 100 MiB by closing.
 */
export const MAX_FULL_EXPORT_BYTES = 75_000_000;

/**
 * The most one reply may take on the socket: the relay's socket closes on a message over
 * 100 MiB (the `ws` default), and 1 MB is left for the reply's own wrapping.
 */
export const MAX_EXPORT_MESSAGE_BYTES = 100 * 1024 * 1024 - 1_000_000;

/** The length of `bytes` bytes in base64, as the reply carries them. */
export const encodedSize = (bytes: number): number => 4 * Math.ceil(bytes / 3);

/** The bytes `text` takes in UTF-8 (a layer's name may hold any character). */
export function utf8Length(text: string): number {
  let length = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const next = text.charCodeAt(i + 1);
    if (code < 0x80) length += 1;
    else if (code < 0x800) length += 2;
    else if (code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      // A surrogate pair is one 4-byte character.
      length += 4;
      i++;
    }
    // Any other character, an unpaired surrogate half included (sent as U+FFFD), is 3 bytes.
    else length += 3;
  }
  return length;
}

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
export function readPngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (signature.some((value, i) => bytes[i] !== value)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** Row-major cells at most `maxSidePx` on each side, the last column and row shorter. */
export function gridTiles(width: number, height: number, maxSidePx: number): TileRect[] {
  const tiles: TileRect[] = [];
  for (let y = 0; y < height; y += maxSidePx) {
    for (let x = 0; x < width; x += maxSidePx) {
      tiles.push({
        x,
        y,
        width: Math.min(maxSidePx, width - x),
        height: Math.min(maxSidePx, height - y),
      });
    }
  }
  return tiles;
}

/** Full-width bands `maxSidePx` tall, the last one shorter. */
export function bandTiles(width: number, height: number, maxSidePx: number): TileRect[] {
  const tiles: TileRect[] = [];
  for (let y = 0; y < height; y += maxSidePx) {
    tiles.push({ x: 0, y, width, height: Math.min(maxSidePx, height - y) });
  }
  return tiles;
}

/**
 * Tracks the bytes of every export in one call: all nodes travel in one socket message, so the
 * total, not each node, must stay under the cap.
 * @param count - How many layers the call exports, for the message.
 * @param cap - The most bytes they may add up to.
 * @param scalable - Whether a smaller scale would help: not for SVG or PDF, which ignore it.
 * @returns A function to call with each export's byte length, the size of its entry's other
 * fields (`entrySize`), its node id and whether it has child layers (to name and advise a layer
 * too large by itself). It throws once the bytes pass the cap, or once the reply they make, in
 * base64 with those fields, passes `MAX_EXPORT_MESSAGE_BYTES`.
 */
export function createTotalGuard(
  count: number,
  cap = MAX_TILED_EXPORT_BYTES,
  scalable = true
): (bytes: number, otherFields?: number, nodeId?: string, hasChildren?: boolean) => void {
  let total = 0;
  let message = 0;
  let measured = 0;
  const mb = (value: number) => `${Math.round(value / 1_000_000)} MB`;
  /**
   * A layer over a limit by itself: separate calls would not help it, so the advice is its own,
   * and a layer with nothing inside it is not told to export a child.
   */
  const alone = (what: string, nodeId?: string, hasChildren = true): Error => {
    const advice = hasChildren
      ? `Export a child layer${scalable ? ", or pass a smaller scale" : ""}.`
      : scalable
        ? "Pass a smaller scale."
        : "It has no child layers to export instead: export it as PNG or JPG at a smaller scale.";
    return new Error(
      `${nodeId ? `Layer ${nodeId}` : count === 1 ? "This export" : `Layer ${measured} of these ${count}`} ${what}${count === 1 ? "" : " on its own"}, too large to send. ${advice}`
    );
  };
  /** Layers that fit one by one but not together: "The first 2 of these 3 layers already …". */
  const together = (what: string): Error =>
    new Error(
      `${measured < count ? `The first ${measured} of these ${count} layers already` : `These ${count} layers`} ${what}, too large to send at once. Screenshot them in separate calls.`
    );
  return (bytes, otherFields = 0, nodeId, hasChildren) => {
    measured++;
    const ownMessage = encodedSize(bytes) + otherFields;
    total += bytes;
    message += ownMessage;
    if (bytes > cap) throw alone(`is ${mb(bytes)}`, nodeId, hasChildren);
    if (ownMessage > MAX_EXPORT_MESSAGE_BYTES)
      throw alone(`comes to ${mb(ownMessage)} to send`, nodeId, hasChildren);
    if (total > cap) throw together(`export to ${mb(total)} together`);
    if (message > MAX_EXPORT_MESSAGE_BYTES)
      throw together(`come to ${mb(message)} to send together`);
  };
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
  /** Names the node in refusals, as `"name" (id)`. */
  subject?: string;
  /** Whether the node has child layers to screenshot instead; when false, refusals say only to pass a smaller scale. */
  hasChildren?: boolean;
  exportAt: (scale: number) => Promise<Uint8Array>;
}): Promise<FittedExport> {
  const { width, height, requested, format, budget, exportAt } = options;
  const tiling = options.fit === "tiles" && format === "PNG";
  const subject = options.subject ?? "This frame";
  const plan = tiling
    ? planTiles(width, height, requested, budget, subject, options.hasChildren !== false)
    : null;

  if (plan && plan.tiles.length > 1) {
    const bytes = await exportAt(plan.scale);
    if (bytes.length > MAX_TILED_EXPORT_BYTES) {
      throw new Error(
        `${subject} exports to ${Math.round(bytes.length / 1_000_000)} MB, too large to send. ${options.hasChildren === false ? "Pass a smaller scale." : "Screenshot a child layer, or pass a smaller scale."}`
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
      tiles:
        plan.kind === "grid"
          ? gridTiles(real.width, real.height, budget.maxSidePx)
          : bandTiles(real.width, real.height, budget.maxSidePx),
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
