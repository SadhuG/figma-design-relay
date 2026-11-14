import type { ImageDimensions, ImageResize, ResolvedImageSource } from "./image-cache.js";
import type { ImageRunner } from "./image-runner.js";
import { readImageSize } from "./image-size.js";
import { MAX_SOURCE_PIXELS } from "./image-source.js";

/** The longest side Figma accepts for an image; longer ones are shrunk to it. */
export const MAX_FIGMA_IMAGE_SIDE_PX = 4096;

const sizeText = (size: ImageDimensions) => `${size.width}×${size.height}`;

/** The refusal for an oversized image the relay will not shrink (a GIF, or `downscale: false`). */
export function oversizeRefusal(
  size: ImageDimensions,
  isGif: boolean,
  retry = "call create_image again"
): Error {
  const head = `This ${isGif ? "GIF" : "image"} is ${sizeText(size)} px; Figma accepts images up to ${MAX_FIGMA_IMAGE_SIDE_PX} px on a side.`;
  return new Error(
    isGif
      ? `${head} The relay can't shrink GIFs: convert it to PNG or JPEG at ${MAX_FIGMA_IMAGE_SIDE_PX} px or smaller in another app, then ${retry}.`
      : `${head} Leave out downscale: false so the relay shrinks it to ${MAX_FIGMA_IMAGE_SIDE_PX} px, or shrink it in another app first.`
  );
}

/** Runner failures from running out of memory or time; create_image has no size or crop option. */
const RUNNER_RESOURCE_ERROR =
  /image helper stopped|took longer than|could not be resized|could not be encoded/;

/** Swaps the runner's "smaller size or a crop" advice, which create_image can't follow, for its own. */
function shrinkAdvice(err: unknown): unknown {
  if (!(err instanceof Error) || !RUNNER_RESOURCE_ERROR.test(err.message)) return err;
  const plain = err.message.replace(/ Try a smaller [^.]*\.\s*$/, "");
  return new Error(`${plain} Shrink it with process_image or another app first.`);
}

/**
 * Load a source's bytes and make them fit Figma: read the header, refuse what the relay cannot
 * shrink, and shrink what is over 4096 px (PNG stays PNG, JPEG stays JPEG, WebP becomes PNG).
 * Bytes whose header isn't recognised go through untouched; the plugin reports a bad image.
 */
export async function prepareImage(
  image: ResolvedImageSource,
  opts: {
    downscale: boolean;
    runner: Pick<ImageRunner, "run">;
    /** What the refusal tells the caller to do after converting, when not create_image's. */
    retry?: string;
  }
): Promise<{ base64: string; resize?: ImageResize }> {
  const base64 = await image.load();
  const bytes = Buffer.from(base64, "base64");
  const header = readImageSize(bytes);
  if (!header) return { base64 };
  const originalSize = { width: header.width, height: header.height };
  const pixels = header.width * header.height;
  if (pixels > MAX_SOURCE_PIXELS) {
    throw new Error(
      `This image is ${sizeText(originalSize)} (${(pixels / 1_000_000).toFixed(1)} million pixels). The relay can shrink images up to ${MAX_SOURCE_PIXELS / 1_000_000} million pixels; shrink it in another app first.`
    );
  }
  if (Math.max(header.width, header.height) <= MAX_FIGMA_IMAGE_SIDE_PX) return { base64 };
  if (header.format === "gif" || !opts.downscale) {
    throw oversizeRefusal(originalSize, header.format === "gif", opts.retry);
  }
  const out = await opts.runner
    .run<{
      bytes: Uint8Array;
      width: number;
      height: number;
    }>(bytes, {
      kind: "transform",
      maxSidePx: MAX_FIGMA_IMAGE_SIDE_PX,
      format: header.format === "jpeg" ? "jpeg" : "png",
    })
    .catch((err) => {
      throw shrinkAdvice(err);
    });
  return {
    base64: Buffer.from(out.bytes).toString("base64"),
    resize: { originalSize, finalSize: { width: out.width, height: out.height } },
  };
}
