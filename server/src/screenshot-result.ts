import path from "node:path";
import {
  errorResult,
  imageBlock,
  textBlock,
  textResult,
  type ExportFormat,
  type ToolResult,
} from "./content.js";
import { isOverSourceLimit, millionPixels, type CropRect } from "./image-math.js";
import { readImageSize } from "./image-size.js";
import { errorText } from "./types.js";

/** What one reply may carry, in images and raw image bytes, before the images become files. */
export const CALL_BUDGET = { images: 5, bytes: 6_000_000 };

// One image's limits: in step with DEFAULT_BUDGET in plugin/src/main/screenshot-budget.ts.
export const IMAGE_BYTES_BUDGET = 1_500_000;
const IMAGE_SIDE_BUDGET = 2000;

export interface SizedImage {
  bytes: Uint8Array;
  width: number;
  height: number;
}

/** Re-encodes an image in its own format, its longer side at most `maxSidePx`. */
export type ShrinkImage = (
  bytes: Uint8Array,
  format: "PNG" | "JPG",
  maxSidePx: number
) => Promise<SizedImage>;

/** One export as the plugin returns it. An older plugin sends no `scaleUsed` or `tiles`. */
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

export interface ScreenshotOptions {
  /** Where files go when the reply would be too large. */
  dir: string;
  /** Returns the path it used, which may be another name. */
  write: (file: string, bytes: Uint8Array) => Promise<string>;
  cutTiles: (png: Uint8Array, tiles: CropRect[]) => Promise<SizedImage[]>;
  shrink: ShrinkImage;
  /** Names the files. */
  now?: Date;
}

interface Piece {
  /** The node, as `id "name"`. */
  title: string;
  /** The file's name, without its time and extension. */
  stem: string;
  format: ExportFormat;
  bytes: Uint8Array;
  width?: number;
  height?: number;
  scale?: number;
  tile?: string;
}

/** Whether an image may go inline, by its bytes and, when known, its size. */
const fitsBudget = ({ bytes, width = 0, height = 0 }: Partial<SizedImage>): boolean =>
  bytes!.length <= IMAGE_BYTES_BUDGET && Math.max(width, height) <= IMAGE_SIDE_BUDGET;

function describe({ title, width, height, scale, tile }: Piece): string {
  const size = width !== undefined && height !== undefined && `${width}×${height}`;
  const at = scale !== undefined && `scale ${Math.round(scale * 100) / 100}`;
  return [title, size, at, tile].filter(Boolean).join(", ");
}

/**
 * The image within the per-image budget, shrunk in up to three ever smaller tries when needed.
 * Null when that fails, or when decoding it would pass the relay's limit.
 */
export async function fitImage(
  image: { bytes: Uint8Array; format: ExportFormat; width?: number; height?: number },
  shrink: ShrinkImage
): Promise<{ bytes: Uint8Array; width?: number; height?: number; shrunk: boolean } | null> {
  const { bytes, width, height } = image;
  if (fitsBudget(image)) return { bytes, width, height, shrunk: false };
  const header = readImageSize(bytes);
  if (header && isOverSourceLimit(header.width, header.height)) return null;
  let side = Math.min(IMAGE_SIDE_BUDGET, Math.max(width ?? Infinity, height ?? Infinity));
  for (let attempt = 0; attempt < 3; attempt++) {
    const out = await shrink(bytes, image.format === "JPG" ? "JPG" : "PNG", side).catch(() => null);
    if (!out) return null;
    if (fitsBudget(out)) return { ...out, shrunk: true };
    const ratio = Math.min(1, Math.sqrt(IMAGE_BYTES_BUDGET / out.bytes.length) * 0.9);
    const next = Math.floor(Math.min(side, Math.max(out.width, out.height)) * ratio);
    side = Math.max(1, Math.min(next, side - 1));
  }
  return null;
}

/**
 * The plugin's exports as MCP content: a line and an image each, a tall one cut into tiles, and
 * files plus one preview when that is too much for a reply. SVG and PDF stay JSON text.
 */
export async function screenshotResult(
  data: unknown,
  options: ScreenshotOptions
): Promise<ToolResult> {
  if (data == null) throw new Error("The plugin answered without a screenshot. Retry.");
  const { exports } = data as { exports?: ScreenshotExport[] };
  const isImage = (item?: ScreenshotExport) => item?.format === "PNG" || item?.format === "JPG";
  if (!Array.isArray(exports) || !exports.every(isImage)) return textResult(JSON.stringify(data));

  const pieces: Piece[] = [];
  for (const item of exports) {
    const { nodeId, nodeName, format, scaleUsed: scale, tiles = [] } = item;
    const bytes = new Uint8Array(Buffer.from(item.base64, "base64"));
    const header = readImageSize(bytes);
    // The header knows the real pixels; an old plugin reports design units.
    const { width, height } = header ?? item;
    const title = `${nodeId} "${nodeName}"`;
    if (header && isOverSourceLimit(header.width, header.height)) {
      const advice =
        scale === undefined
          ? "Relaunch the Figma Design Relay plugin in that file; it is older than the relay."
          : "Export a child frame, or pass a smaller scale.";
      return errorResult(
        `${title} exports at ${width}×${height} px (${millionPixels(header.width * header.height)} million pixels); the relay decodes up to 32,767 px on a side (Figma's own limit) and 40 million pixels. ${advice}`
      );
    }
    const slug = nodeName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40);
    const stem = `${slug || "node"}-${nodeId.replace(/[:;]/g, "-")}`;
    if (tiles.length < 2) {
      pieces.push({ title, stem, format, bytes, width, height, scale });
      continue;
    }
    try {
      const cut = await options.cutTiles(bytes, tiles);
      for (const [i, tile] of cut.entries()) {
        const planned = tiles[i]?.width;
        pieces.push({
          ...tile,
          title,
          stem: `${stem}-tile-${i + 1}`,
          format: "PNG",
          scale: scale !== undefined && planned ? (scale * tile.width) / planned : scale,
          tile: `tile ${i + 1} of ${cut.length}`,
        });
      }
    } catch (err) {
      return errorResult(
        `${errorText(err)} (${title} exports at ${width ?? "?"}×${height ?? "?"} px.) Retry; if it fails again, use a smaller scale, screenshot a child frame, or use save_screenshots to save it as a file.`
      );
    }
  }

  const total = pieces.reduce((sum, { bytes }) => sum + bytes.length, 0);
  const oversize = pieces.filter((piece) => !fitsBudget(piece)).length;
  if (oversize > 0 || pieces.length > CALL_BUDGET.images || total > CALL_BUDGET.bytes) {
    return saveAsFiles(pieces, total, oversize, options);
  }
  return { content: pieces.flatMap((piece) => [textBlock(describe(piece)), ...blockOf(piece)]) };
}

function blockOf({ bytes, format }: Pick<Piece, "bytes" | "format">) {
  const block = imageBlock(Buffer.from(bytes).toString("base64"), format);
  return block ? [block] : [];
}

async function saveAsFiles(
  pieces: Piece[],
  total: number,
  oversize: number,
  { dir, write, shrink, now = new Date() }: ScreenshotOptions
): Promise<ToolResult> {
  const pad = (n: number) => String(n).padStart(2, "0");
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(pad).join("");
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(pad).join("");
  const lines: string[] = [];
  try {
    for (const piece of pieces) {
      const ext = piece.format === "JPG" ? "jpg" : "png";
      const file = path.join(dir, `${day}-${time}-${piece.stem}.${ext}`);
      const used = await write(file, piece.bytes);
      lines.push(`- ${used} (${piece.bytes.length} bytes) ${describe(piece)}`);
    }
  } catch (err) {
    const saved = lines.length > 0 ? `\nAlready written:\n${lines.join("\n")}\n` : " ";
    return errorResult(
      `The screenshots were too large to return inline and could not be saved: ${errorText(err)}.${saved}Free some disk space or check that the working folder is writable, then retry.`
    );
  }
  const count = pieces.length === 1 ? "1 image" : `${pieces.length} images`;
  const reason =
    oversize > 0
      ? `${oversize === 1 ? "An image is" : `${oversize} images are`} over the per-image limit (1.5 MB and 2,000 px on a side), so ${pieces.length === 1 ? "it was" : `all ${count} were`} saved as files instead of being returned inline.`
      : `${count} (${(total / 1_000_000).toFixed(1)} MB) were too much for one reply, so they were saved as files.`;

  // The preview: the first image, shrunk if need be, else the first later one that fits as it is.
  const [first, ...later] = pieces;
  const name = first.tile ? `${first.tile.replace("t", "T")} of ${first.title}` : "The first image";
  const fitted = await fitImage(first, shrink);
  const preview = fitted ? { ...first, ...fitted } : later.find(fitsBudget);
  let said = "";
  if (fitted?.shrunk) {
    const where = first.tile
      ? "its file holds that tile at full size, and each other tile is in its own file"
      : "the file holds the full image";
    said = ` ${name} follows as a preview, shrunk to ${fitted.width}×${fitted.height}; ${where}.`;
  } else if (fitted) said = ` ${name} follows as a preview.`;
  else if (preview) {
    said = ` ${name} could not be shrunk to fit, so ${describe(preview)} follows as the preview.`;
  } else {
    lines.push(
      "No image fits the per-image limit and the first could not be shrunk, so no preview is attached. Read the files you need."
    );
  }
  const text = textBlock([reason + said, ...lines].join("\n"));
  return { content: preview ? [text, ...blockOf(preview)] : [text] };
}
