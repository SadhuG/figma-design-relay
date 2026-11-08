/**
 * process_image's pipeline: asks the panel's canvas for the size, then the crop and resize.
 * Never names the `figma` global; code.ts passes the panel poster and the base64 codecs.
 */
import { requestUiTask } from "./ui-tasks";

/** The panel can take a while to decode and encode a large image. */
const PANEL_TIMEOUT_MS = 120_000;
/** The result travels back through the socket as base64, so it must stay under this. */
const MAX_RESULT_BYTES = 64 * 1024 * 1024;

type OutFormat = "png" | "jpeg" | "webp";

export interface ProcessImageOp {
  maxSidePx?: number;
  width?: number;
  height?: number;
  crop?: { x: number; y: number; width: number; height: number };
  format?: OutFormat;
  quality?: number;
  info?: boolean;
}

export interface ProcessImageDeps {
  post: (msg: unknown) => void;
  decodeBase64: (data: string) => Uint8Array;
  encodeBase64: (bytes: Uint8Array) => string;
}

interface Facts {
  width: number;
  height: number;
  format: string;
  bytes: number;
}

export interface ProcessImageResult extends Facts {
  /** Absent when the call only measured. */
  base64?: string;
  original: Facts;
}

interface ImageInfo {
  width: number;
  height: number;
  format: string;
}

interface ImageOut extends ImageInfo {
  bytes: Uint8Array;
}

/** Resizes, crops, converts or measures one image. */
export async function processImage(
  params: { base64: string; op?: ProcessImageOp },
  deps: ProcessImageDeps
): Promise<ProcessImageResult> {
  const op = params.op ?? {};
  const bytes = deps.decodeBase64(params.base64);
  const ask = <T>(kind: "image-info" | "resize-image" | "crop-image", payload: unknown) =>
    requestUiTask<T>(kind, payload, deps.post, PANEL_TIMEOUT_MS);

  const info = await ask<ImageInfo>("image-info", { bytes });
  const original: Facts = { ...info, bytes: bytes.length };

  const resizing = op.maxSidePx !== undefined || op.width !== undefined || op.height !== undefined;
  const converting = op.format !== undefined || op.quality !== undefined;
  if (op.info || (!resizing && !converting && !op.crop)) {
    return { ...original, original };
  }

  // Crop first, in source pixels. A crop followed by anything else goes through PNG so the
  // intermediate loses nothing; the last step applies the format and quality.
  const needsSecondStep = resizing || op.quality !== undefined;
  let current = bytes;
  let result: ImageOut | undefined;
  if (op.crop) {
    result = await ask<ImageOut>("crop-image", {
      bytes: current,
      rect: op.crop,
      format: needsSecondStep ? "png" : op.format,
    });
    current = result.bytes;
  }
  if (!op.crop || needsSecondStep) {
    const format: OutFormat =
      op.format ??
      (info.format === "png" || info.format === "jpeg" || info.format === "webp"
        ? info.format
        : "png");
    result = await ask<ImageOut>("resize-image", {
      bytes: current,
      opts: {
        maxSidePx: op.maxSidePx,
        width: op.width,
        height: op.height,
        format,
        quality: op.quality,
      },
    });
  }

  const out = result!;
  if (out.bytes.length > MAX_RESULT_BYTES) {
    const mb = (out.bytes.length / (1024 * 1024)).toFixed(1);
    throw new Error(
      `Result is ${mb} MB, over the 64 MB limit. Use format jpeg or webp, or a smaller size.`
    );
  }
  return {
    base64: deps.encodeBase64(out.bytes),
    width: out.width,
    height: out.height,
    format: out.format,
    bytes: out.bytes.length,
    original,
  };
}
