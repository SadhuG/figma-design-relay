import path from "node:path";
import { imageBlock, textBlock, type ContentBlock, type ToolResult } from "./content.js";
import type { CropRect } from "./image-math.js";
import { MAX_SOURCE_PIXELS } from "./image-source.js";
import { readImageSize } from "./image-size.js";
import type { ExportFormat } from "./tools.js";

/** What one reply may carry before the images become files: a count and a total of raw image bytes, the same unit as `IMAGE_BYTES_BUDGET`. */
export const CALL_BUDGET = { images: 5, bytes: 6_000_000 };

/**
 * The most bytes one image should weigh. Mirrors `DEFAULT_BUDGET.maxBytes` in
 * `plugin/src/main/screenshot-budget.ts`; keep the two in step.
 */
export const IMAGE_BYTES_BUDGET = 1_500_000;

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
    if (item.format === "PNG" && size && size.width * size.height > MAX_SOURCE_PIXELS) {
      const advice =
        item.scaleUsed === undefined
          ? "Relaunch the Figma Design Relay plugin in that file; it is older than the relay."
          : "Export a child frame, or pass a smaller scale.";
      return fail(
        `${item.nodeId} "${item.nodeName}" exports at ${size.width}×${size.height} px (${millions(size.width * size.height)} million pixels); the relay handles up to 40 million. ${advice}`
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
  if (pieces.length <= CALL_BUDGET.images && total <= CALL_BUDGET.bytes) {
    const content: ContentBlock[] = [];
    for (const piece of pieces) {
      content.push(textBlock(describe(piece)));
      const block = imageBlock(piece.base64, piece.format);
      if (block) content.push(block);
    }
    return { content };
  }
  return saveAsFiles(pieces, total, opts);
}

async function saveAsFiles(
  pieces: Piece[],
  total: number,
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
  const header = `${pieces.length} images (${(total / 1_000_000).toFixed(1)} MB) were too much for one reply, so they were saved as files.${pieces[0].bytes.length <= CALL_BUDGET.bytes ? " The first image follows as a preview." : ""}`;
  // A preview bigger than the call budget would defeat the fallback, so say why it is missing.
  const previewFits = pieces[0].bytes.length <= CALL_BUDGET.bytes;
  const note = previewFits
    ? ""
    : "\nThe first image alone is over the reply limit, so no preview is attached. Read the files you need.";
  const content: ContentBlock[] = [textBlock([header, ...lines].join("\n") + note)];
  const preview = previewFits ? imageBlock(pieces[0].base64, pieces[0].format) : null;
  if (preview) content.push(preview);
  return { content };
}
