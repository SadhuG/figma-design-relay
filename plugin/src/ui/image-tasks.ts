/** Canvas image work, run in the panel iframe (Figma's main thread has no canvas). */
import {
  checkResultSize,
  clampCrop,
  sniffFormat,
  targetSize,
  type CropRect,
  type OutFormat,
} from "./image-math";

export interface ImageResult {
  bytes: Uint8Array;
  width: number;
  height: number;
  format: OutFormat;
  /** The decoded bitmap's size, so callers need no separate image-info decode. */
  sourceWidth: number;
  sourceHeight: number;
}

export interface ResizeOpts {
  /** Source rectangle, in source pixels, drawn straight to the target size. */
  crop?: CropRect;
  maxSidePx?: number;
  width?: number;
  height?: number;
  format?: OutFormat;
  quality?: number;
}

async function decode(bytes: Uint8Array): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(new Blob([bytes as BlobPart]));
  } catch {
    throw new Error(
      `Could not read this image (${sniffFormat(bytes)}). process_image reads PNG, JPEG, WebP and GIF.`
    );
  }
}

/** Encodes a canvas; `quality` applies to jpeg and webp only. */
async function encode(
  canvas: OffscreenCanvas,
  format: OutFormat,
  quality?: number
): Promise<Uint8Array> {
  const type = `image/${format}`;
  try {
    const blob = await canvas.convertToBlob(
      format === "png" || quality === undefined ? { type } : { type, quality }
    );
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    // Release the canvas's pixel memory right away; large canvases linger until GC otherwise.
    canvas.width = canvas.height = 0;
  }
}

/** Draws a source rectangle scaled into a new canvas; jpeg gets a white backing. */
function draw(
  bitmap: ImageBitmap,
  src: CropRect,
  width: number,
  height: number,
  format: OutFormat
): OffscreenCanvas {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("The plugin panel could not create a canvas. Reopen the plugin and retry.");
  }
  ctx.imageSmoothingQuality = "high";
  if (format === "jpeg") {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(bitmap, src.x, src.y, src.width, src.height, 0, 0, width, height);
  return canvas;
}

// Keep in step with `info.format` handling in plugin/src/main/process-image.ts: png, jpeg and
// webp keep their format, anything else (GIF) becomes png. The packages share no code.
function sourceFormat(bytes: Uint8Array): OutFormat {
  const f = sniffFormat(bytes);
  return f === "png" || f === "jpeg" || f === "webp" ? f : "png";
}

export async function imageInfo(
  bytes: Uint8Array
): Promise<{ width: number; height: number; format: string }> {
  const bitmap = await decode(bytes);
  const info = { width: bitmap.width, height: bitmap.height, format: sniffFormat(bytes) };
  bitmap.close();
  return info;
}

export async function resizeImage(bytes: Uint8Array, opts: ResizeOpts): Promise<ImageResult> {
  const bitmap = await decode(bytes);
  try {
    const format = opts.format ?? sourceFormat(bytes);
    const src = opts.crop
      ? clampCrop(opts.crop, bitmap.width, bitmap.height)
      : { x: 0, y: 0, width: bitmap.width, height: bitmap.height };
    const size = targetSize(src.width, src.height, opts);
    checkResultSize(size.width, size.height);
    const canvas = draw(bitmap, src, size.width, size.height, format);
    return {
      bytes: await encode(canvas, format, opts.quality),
      ...size,
      format,
      sourceWidth: bitmap.width,
      sourceHeight: bitmap.height,
    };
  } finally {
    bitmap.close();
  }
}

export async function cropImage(
  bytes: Uint8Array,
  rect: CropRect,
  format?: OutFormat
): Promise<ImageResult> {
  const bitmap = await decode(bytes);
  try {
    const out = format ?? sourceFormat(bytes);
    const r = clampCrop(rect, bitmap.width, bitmap.height);
    checkResultSize(r.width, r.height);
    const canvas = draw(bitmap, r, r.width, r.height, out);
    return {
      bytes: await encode(canvas, out),
      width: r.width,
      height: r.height,
      format: out,
      sourceWidth: bitmap.width,
      sourceHeight: bitmap.height,
    };
  } finally {
    bitmap.close();
  }
}

/** Cuts one PNG per rectangle, decoding the source once. */
export async function cropTiles(png: Uint8Array, tiles: CropRect[]): Promise<Uint8Array[]> {
  const bitmap = await decode(png);
  try {
    const out: Uint8Array[] = [];
    for (const tile of tiles) {
      const r = clampCrop(tile, bitmap.width, bitmap.height);
      out.push(await encode(draw(bitmap, r, r.width, r.height, "png"), "png"));
    }
    return out;
  } finally {
    bitmap.close();
  }
}

/**
 * Runs tasks strictly one after another, so two big canvases are never alive at once.
 * A failing task rejects its own caller only; the chain carries on.
 */
export function createTaskQueue<R>(
  run: (kind: string, payload: any) => Promise<R>
): (kind: string, payload: any) => Promise<R> {
  let tail: Promise<unknown> = Promise.resolve();
  return (kind, payload) => {
    const result = tail.then(() => run(kind, payload));
    tail = result.catch(() => undefined);
    return result;
  };
}

/** Dispatches a main-thread `ui-task` to the matching function. */
export async function runImageTask(kind: string, payload: any): Promise<unknown> {
  switch (kind) {
    case "image-info":
      return imageInfo(payload.bytes);
    case "resize-image":
      return resizeImage(payload.bytes, payload.opts ?? {});
    case "crop-image":
      return cropImage(payload.bytes, payload.rect, payload.format);
    case "crop-tiles":
      return cropTiles(payload.png, payload.tiles);
    default:
      throw new Error(
        `The plugin panel does not know the task "${kind}". Rebuild and relaunch the plugin.`
      );
  }
}

/** The entry the panel uses: image tasks queue behind each other. */
export const queuedImageTask = createTaskQueue(runImageTask);
