import type { ImageDimensions, ImageResize, ResolvedImageSource } from "./image-cache.js";
import { MAX_PIXELS } from "./image-math.js";
import type { ImageRunner, TransformedImage } from "./image-runner.js";
import { readImageSize } from "./image-size.js";

/** The longest side Figma accepts. */
const MAX_SIDE_PX = 4096;

/** The refusal for an oversized GIF, or an image under `downscale: false`. */
export function oversizeRefusal(
  { width, height }: ImageDimensions,
  isGif: boolean,
  retry = "call create_image again"
): Error {
  const head = `This ${isGif ? "GIF" : "image"} is ${width}×${height} px; Figma accepts images up to ${MAX_SIDE_PX} px on a side.`;
  return new Error(
    isGif
      ? `${head} The relay can't shrink GIFs: convert it to PNG or JPEG at ${MAX_SIDE_PX} px or smaller in another app, then ${retry}.`
      : `${head} Leave out downscale: false so the relay shrinks it to ${MAX_SIDE_PX} px, or shrink it in another app first.`
  );
}

/** The helper's advice to pass a smaller size or a crop, which create_image has no field for. */
function shrinkAdvice(err: unknown): unknown {
  const outOfRoom =
    /image helper stopped|took longer than|could not be resized|could not be encoded/;
  if (!(err instanceof Error) || !outOfRoom.test(err.message)) return err;
  const plain = err.message.replace(/ Try a smaller [^.]*\.\s*$/, "");
  return new Error(`${plain} Shrink it with process_image or another app first.`);
}

/**
 * A source's bytes made to fit Figma: over 4096 px a PNG or JPEG is shrunk in its own format and
 * a WebP becomes a PNG. Bytes whose header isn't recognised go through; the plugin reports them.
 */
export async function prepareImage(
  image: ResolvedImageSource,
  options: {
    downscale: boolean;
    runner: Pick<ImageRunner, "run">;
    /** What to do after converting a GIF, when not create_image's own. */
    retry?: string;
  }
): Promise<{ base64: string; resize?: ImageResize }> {
  const base64 = await image.load();
  const bytes = Buffer.from(base64, "base64");
  const header = readImageSize(bytes);
  if (!header) return { base64 };
  const { width, height, format } = header;
  const pixels = width * height;
  if (pixels > MAX_PIXELS) {
    throw new Error(
      `This image is ${width}×${height} (${(pixels / 1_000_000).toFixed(1)} million pixels). The relay can shrink images up to ${MAX_PIXELS / 1_000_000} million pixels; shrink it in another app first.`
    );
  }
  if (Math.max(width, height) <= MAX_SIDE_PX) return { base64 };
  const originalSize = { width, height };
  if (format === "gif" || !options.downscale) {
    throw oversizeRefusal(originalSize, format === "gif", options.retry);
  }
  const out = await options.runner
    .run<TransformedImage>(bytes, {
      kind: "transform",
      maxSidePx: MAX_SIDE_PX,
      format: format === "jpeg" ? "jpeg" : "png",
    })
    .catch((err) => {
      throw shrinkAdvice(err);
    });
  return {
    base64: Buffer.from(out.bytes).toString("base64"),
    resize: { originalSize, finalSize: { width: out.width, height: out.height } },
  };
}
