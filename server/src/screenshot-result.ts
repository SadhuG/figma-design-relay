import path from "node:path";
import { imageBlock, textBlock, type ContentBlock, type ToolResult } from "./content.js";
import type { CropRect } from "./image-math.js";
import { isOverSourceLimit } from "./image-math.js";
import { readImageSize } from "./image-size.js";
import type { ExportFormat } from "./tools.js";

/** What one reply may carry before the images become files: a count and a total of raw image bytes, the same unit as `IMAGE_BYTES_BUDGET`. */
export const CALL_BUDGET = { images: 5, bytes: 6_000_000 };

/**
 * The most bytes one image should weigh. Mirrors `DEFAULT_BUDGET.maxBytes` in
 * `plugin/src/main/screenshot-budget.ts`; keep the two in step.
 */
export const IMAGE_BYTES_BUDGET = 1_500_000;

/** The longest side one inline image may have. Mirrors `DEFAULT_BUDGET.maxSidePx` in the plugin. */
export const IMAGE_SIDE_BUDGET = 2000;

/** How many times a preview is shrunk before the relay gives up on it. */
const PREVIEW_ATTEMPTS = 3;

/** True when an image may go inline: within the byte budget and, when its size is known, the side budget. */
export function fitsImageBudget(bytes: number, width?: number, height?: number): boolean {
  if (bytes > IMAGE_BYTES_BUDGET) return false;
  if (width === undefined || height === undefined) return true;
  return Math.max(width, height) <= IMAGE_SIDE_BUDGET;
}

/** One export as the plugin returns it. The last four fields appear only when `fit` was sent. */
export interface ScreenshotExport {
  nodeId: string;
  nodeName: string;
  format: ExportFormat;
  base64: string;
  scaleUsed?: number;
  width?: number;
  height?: number;
  tiles?: CropRect[];
}

export interface ScreenshotData {
  exports: ScreenshotExport[];
}

export interface ScreenshotResultOptions {
  /** True returns the plugin's JSON as text, as before. */
  raw: boolean;
  /** Where the files fallback writes. */
  dir: string;
  /** Writes a file; may return the path it used when it had to pick another name. */
  write: (file: string, bytes: Uint8Array) => Promise<string | void>;
  cutTiles: (
    png: Uint8Array,
    tiles: CropRect[]
  ) => Promise<Array<{ bytes: Uint8Array; width: number; height: number }>>;
  /**
   * Re-encodes an image with its longer side at most `maxSidePx`, in the same format, for a
   * preview. Absent, an image over the per-image budget gets no preview.
   */
  shrink?: (
    bytes: Uint8Array,
    format: "PNG" | "JPG",
    maxSidePx: number
  ) => Promise<{ bytes: Uint8Array; width: number; height: number }>;
  /** Names the files; tests pass a fixed time. */
  now?: Date;
}

interface Piece {
  nodeId: string;
  nodeName: string;
  format: ExportFormat;
  bytes: Uint8Array;
  base64: string;
  width?: number;
  height?: number;
  scale?: number;
  tile?: { index: number; of: number };
}

const asText = (data: unknown): ToolResult => ({ content: [textBlock(JSON.stringify(data))] });
const fail = (message: string): ToolResult => ({ content: [textBlock(message)], isError: true });
const isImageFormat = (format: string) => format === "PNG" || format === "JPG";
const millions = (pixels: number) => (Math.ceil(pixels / 100_000) / 10).toFixed(1);

const describe = (piece: Piece): string => {
  const parts = [`${piece.nodeId} "${piece.nodeName}"`];
  if (piece.width !== undefined && piece.height !== undefined) {
    parts.push(`${piece.width}×${piece.height}`);
  }
  if (piece.scale !== undefined) parts.push(`scale ${Math.round(piece.scale * 100) / 100}`);
  if (piece.tile) parts.push(`tile ${piece.tile.index} of ${piece.tile.of}`);
  return parts.join(", ");
};

const pad = (n: number) => String(n).padStart(2, "0");
const stamp = (d: Date) =>
  `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const slug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "node";

const fileName = (piece: Piece, time: string): string => {
  const id = piece.nodeId.replace(/[:;]/g, "-");
  const tile = piece.tile ? `-tile-${piece.tile.index}` : "";
  const ext = piece.format === "JPG" ? "jpg" : "png";
  return `${time}-${slug(piece.nodeName)}-${id}${tile}.${ext}`;
};

/**
 * Turns the plugin's exports into MCP content: an image block and a metadata line per image,
 * tall exports cut into tiles, and files plus one preview when the reply would be too large.
 * @param data - What the plugin returned for `get_screenshot`.
 * @param opts - Raw mode, and the seams for cutting tiles and writing files.
 * @returns The tool result. A refusal or a failed cut is an error result, never the uncut image.
 */
export async function screenshotResult(
  data: ScreenshotData,
  opts: ScreenshotResultOptions
): Promise<ToolResult> {
  const exports = (data as { exports?: unknown }).exports;
  if (opts.raw || !Array.isArray(exports) || !exports.every((e) => isImageFormat(e?.format))) {
    return asText(data);
  }

  const pieces: Piece[] = [];
  for (const item of exports as ScreenshotExport[]) {
    const bytes = new Uint8Array(Buffer.from(item.base64, "base64"));
    const size = readImageSize(bytes);
    // The header knows the real pixels; an old plugin reports design units in width and height.
    const width = size?.width ?? item.width;
    const height = size?.height ?? item.height;
    // Checked from the header for every format, before tiles or any shrink would decode it.
    if (size && isOverSourceLimit(size.width, size.height)) {
      const advice =
        item.scaleUsed === undefined
          ? "Relaunch the Figma Design Relay plugin in that file; it is older than the relay."
          : "Export a child frame, or pass a smaller scale.";
      return fail(
        `${item.nodeId} "${item.nodeName}" exports at ${size.width}×${size.height} px (${millions(size.width * size.height)} million pixels); the relay decodes up to 32,767 px on a side (Figma's own limit) and 40 million pixels. ${advice}`
      );
    }
    const base = { nodeId: item.nodeId, nodeName: item.nodeName, scale: item.scaleUsed };
    if (item.tiles && item.tiles.length >= 2) {
      let cut;
      try {
        cut = await opts.cutTiles(bytes, item.tiles);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        return fail(
          `${reason} (${item.nodeId} "${item.nodeName}" exports at ${width ?? "?"}×${height ?? "?"} px.) Retry; if it fails again, use a smaller scale, screenshot a child frame, or use save_screenshots to save it as a file.`
        );
      }
      cut.forEach((tile, i) =>
        pieces.push({
          ...base,
          format: "PNG",
          bytes: tile.bytes,
          base64: Buffer.from(tile.bytes).toString("base64"),
          width: tile.width,
          height: tile.height,
          scale:
            item.scaleUsed !== undefined && item.tiles?.[i]?.width
              ? (item.scaleUsed * tile.width) / item.tiles[i].width
              : item.scaleUsed,
          tile: { index: i + 1, of: cut.length },
        })
      );
    } else {
      pieces.push({ ...base, format: item.format, bytes, base64: item.base64, width, height });
    }
  }

  const total = pieces.reduce((sum, p) => sum + p.bytes.length, 0);
  // Each image's real bytes and pixels are checked: the plugin's one retry can still overshoot,
  // and an older plugin sends whatever it exported.
  const oversize = pieces.filter((p) => !fitsImageBudget(p.bytes.length, p.width, p.height));
  if (oversize.length === 0 && pieces.length <= CALL_BUDGET.images && total <= CALL_BUDGET.bytes) {
    const content: ContentBlock[] = [];
    for (const piece of pieces) {
      content.push(textBlock(describe(piece)));
      const block = imageBlock(piece.base64, piece.format);
      if (block) content.push(block);
    }
    return { content };
  }
  return saveAsFiles(pieces, total, oversize.length, opts);
}

/**
 * The first image as a preview within the per-image budget: as it is when it fits, otherwise
 * shrunk (up to three tries, each smaller). Null when it cannot be brought under the budget.
 */
async function previewOf(
  piece: Piece,
  shrink: ScreenshotResultOptions["shrink"]
): Promise<{ piece: Piece; shrunk: boolean } | null> {
  const fitted = await fitImage(piece, shrink);
  if (!fitted) return null;
  if (!fitted.shrunk) return { piece, shrunk: false };
  const scale =
    piece.scale !== undefined && piece.width
      ? (piece.scale * fitted.width!) / piece.width
      : piece.scale;
  return {
    piece: {
      ...piece,
      bytes: fitted.bytes,
      base64: Buffer.from(fitted.bytes).toString("base64"),
      width: fitted.width,
      height: fitted.height,
      scale,
    },
    shrunk: true,
  };
}

/**
 * One image within the per-image budget (1.5 MB, 2,000 px): as it is when its real bytes and
 * header size fit, otherwise shrunk through `shrink` (up to three tries, each smaller). Null when
 * it cannot be brought under the budget, including when its header is over the decode limit
 * (`isOverSourceLimit`): shrinking decodes, so such an image is never handed to `shrink`.
 * get_screenshot and get_design_context both use it.
 * @param image - The bytes, format and header size (when known).
 * @param shrink - One re-encode at a longer side of at most `maxSidePx`; absent, nothing shrinks.
 */
export async function fitImage(
  image: { bytes: Uint8Array; format: ExportFormat; width?: number; height?: number },
  shrink: ScreenshotResultOptions["shrink"]
): Promise<{ bytes: Uint8Array; width?: number; height?: number; shrunk: boolean } | null> {
  const { bytes, width, height } = image;
  if (fitsImageBudget(bytes.length, width, height)) {
    return { bytes, width, height, shrunk: false };
  }
  if (!shrink) return null;
  const header = readImageSize(bytes);
  if (header && isOverSourceLimit(header.width, header.height)) return null;
  const known = width !== undefined && height !== undefined;
  let side = known ? Math.min(IMAGE_SIDE_BUDGET, Math.max(width!, height!)) : IMAGE_SIDE_BUDGET;
  for (let attempt = 0; attempt < PREVIEW_ATTEMPTS; attempt++) {
    let out: { bytes: Uint8Array; width: number; height: number };
    try {
      out = await shrink(bytes, image.format === "JPG" ? "JPG" : "PNG", side);
    } catch {
      return null;
    }
    if (fitsImageBudget(out.bytes.length, out.width, out.height)) {
      return { bytes: out.bytes, width: out.width, height: out.height, shrunk: true };
    }
    const ratio = Math.min(1, Math.sqrt(IMAGE_BYTES_BUDGET / Math.max(1, out.bytes.length)) * 0.9);
    const next = Math.floor(Math.min(side, Math.max(out.width, out.height)) * ratio);
    side = Math.max(1, Math.min(next, side - 1));
  }
  return null;
}

async function saveAsFiles(
  pieces: Piece[],
  total: number,
  oversize: number,
  opts: ScreenshotResultOptions
): Promise<ToolResult> {
  const time = stamp(opts.now ?? new Date());
  const lines: string[] = [];
  try {
    for (const piece of pieces) {
      const file = path.join(opts.dir, fileName(piece, time));
      const used = (await opts.write(file, piece.bytes)) ?? file;
      lines.push(`- ${used} (${piece.bytes.length} bytes) ${describe(piece)}`);
    }
  } catch (err) {
    const saved = lines.length > 0 ? `\nAlready written:\n${lines.join("\n")}\n` : " ";
    return fail(
      `The screenshots were too large to return inline and could not be saved: ${err instanceof Error ? err.message : String(err)}.${saved}Free some disk space or check that the working folder is writable, then retry.`
    );
  }
  const count = pieces.length === 1 ? "1 image" : `${pieces.length} images`;
  const reason =
    oversize > 0
      ? `${oversize === 1 ? "An image is" : `${oversize} images are`} over the per-image limit (1.5 MB and 2,000 px on a side), so ${pieces.length === 1 ? "it was" : `all ${count} were`} saved as files instead of being returned inline.`
      : `${count} (${(total / 1_000_000).toFixed(1)} MB) were too much for one reply, so they were saved as files.`;
  // A preview over the per-image budget would defeat the fallback: shrink the first image, else
  // use the first later one that fits as it is (a failed shrink is not retried on every image),
  // or say why none is attached.
  const preview =
    (await previewOf(pieces[0], opts.shrink)) ??
    pieces
      .slice(1)
      .filter((p) => fitsImageBudget(p.bytes.length, p.width, p.height))
      .map((p) => ({ piece: p, shrunk: false }))[0] ??
    null;
  // A tile is one band of its node's screenshot, so it is named as that, not "the first image".
  const first = pieces[0];
  const firstName = first.tile
    ? `Tile ${first.tile.index} of ${first.tile.of} of ${first.nodeId} "${first.nodeName}"`
    : "The first image";
  const which = preview?.piece === pieces[0] || preview?.shrunk ? firstName : null;
  const previewLine = !preview
    ? ""
    : preview.shrunk
      ? ` ${firstName} follows as a preview, shrunk to ${preview.piece.width}×${preview.piece.height}; ${first.tile ? "its file holds that tile at full size, and each other tile is in its own file" : "the file holds the full image"}.`
      : which
        ? ` ${firstName} follows as a preview.`
        : ` ${firstName} could not be shrunk to fit, so ${describe(preview.piece)} follows as the preview.`;
  const note = preview
    ? ""
    : "\nNo image fits the per-image limit and the first could not be shrunk, so no preview is attached. Read the files you need.";
  const content: ContentBlock[] = [textBlock([reason + previewLine, ...lines].join("\n") + note)];
  const block = preview ? imageBlock(preview.piece.base64, preview.piece.format) : null;
  if (block) content.push(block);
  return { content };
}
