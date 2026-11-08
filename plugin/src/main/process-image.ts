/**
 * process_image's pipeline: asks the panel's canvas for the size, then the work in one pass.
 * Never names the `figma` global; code.ts passes the panel poster and the base64 codecs.
 */
import { sniffFormat } from "../ui/image-math";
import { requestUiTask } from "./ui-tasks";

/** One budget for the whole call, so several panel steps stay inside the bridge's 180 s timeout. */
const DEADLINE_MS = 150_000;
/**
 * The result travels back through the socket as base64, so it must stay under this.
 * Keep in step with MAX_RESULT_BYTES in server/src/image-source.ts (no code is shared across packages).
 */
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
  /** Total time for all panel steps; tests shorten it. */
  deadlineMs?: number;
  now?: () => number;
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
  sourceWidth: number;
  sourceHeight: number;
}

/** Resizes, crops, converts or measures one image. */
export async function processImage(
  params: { base64: string; op?: ProcessImageOp },
  deps: ProcessImageDeps
): Promise<ProcessImageResult> {
  const op = params.op ?? {};
  const bytes = deps.decodeBase64(params.base64);
  const deadlineMs = deps.deadlineMs ?? DEADLINE_MS;
  const now = deps.now ?? Date.now;
  const started = now();
  const tooSlow = () =>
    new Error(
      `The image work took longer than ${deadlineMs / 1000} s. Ask for a smaller size or split the work into smaller steps.`
    );
  const ask = async <T>(kind: "image-info" | "resize-image" | "crop-image", payload: unknown) => {
    const left = deadlineMs - (now() - started);
    if (left <= 0) throw tooSlow();
    try {
      return await requestUiTask<T>(kind, payload, deps.post, Math.max(1, left));
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("The plugin panel did not answer")) {
        throw tooSlow();
      }
      throw err;
    }
  };

  const resizing = op.maxSidePx !== undefined || op.width !== undefined || op.height !== undefined;
  const converting = op.format !== undefined || op.quality !== undefined;
  if (op.info || (!resizing && !converting && !op.crop)) {
    const info = await ask<ImageInfo>("image-info", { bytes });
    const original: Facts = { ...info, bytes: bytes.length };
    return { ...original, original };
  }

  // One panel task per call: each decodes the source, and a big image is expensive to decode.
  // The result carries the decoded size, so no separate image-info is needed.
  let result: ImageOut;
  if (op.crop && !resizing && op.quality === undefined) {
    result = await ask<ImageOut>("crop-image", { bytes, rect: op.crop, format: op.format });
  } else {
    // Keep in step with sourceFormat in plugin/src/ui/image-tasks.ts: png, jpeg and webp keep
    // their format, anything else (GIF) becomes png. The packages share no code.
    const sniffed = sniffFormat(bytes);
    const format: OutFormat =
      op.format ??
      (sniffed === "png" || sniffed === "jpeg" || sniffed === "webp" ? sniffed : "png");
    result = await ask<ImageOut>("resize-image", {
      bytes,
      opts: {
        maxSidePx: op.maxSidePx,
        width: op.width,
        height: op.height,
        crop: op.crop,
        format,
        quality: op.quality,
      },
    });
  }
  const original: Facts = {
    width: result.sourceWidth,
    height: result.sourceHeight,
    format: sniffFormat(bytes),
    bytes: bytes.length,
  };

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
