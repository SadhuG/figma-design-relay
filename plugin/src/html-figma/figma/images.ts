import { retryTransient } from "../../main/retry";

export interface RetryTally {
  imageRetries: number;
  /** IMAGE fills removed because they had no bytes, or their upload failed. */
  imagesDropped?: number;
}

type Paint = Record<string, unknown>;

/** The bytes an IMAGE fill carries: html-figma's `intArr`, or the relay's `bytesBase64`. */
function imageBytes(fill: Paint): Uint8Array | undefined {
  try {
    if (Array.isArray(fill.intArr)) return new Uint8Array(fill.intArr as number[]);
    if (typeof fill.bytesBase64 === "string") return figma.base64Decode(fill.bytesBase64);
  } catch (err) {
    console.warn("Image bytes could not be decoded:", err);
  }
  return undefined;
}

const hasHash = (fill: Paint) => typeof fill.imageHash === "string" && fill.imageHash.length > 0;

/**
 * Upload a layer's IMAGE fills and swap their bytes for Figma image hashes. Local edit to
 * vendored code: it takes `bytesBase64` as well as `intArr`, runs for any layer type, and
 * drops every IMAGE fill still without a hash (no bytes, or a failed upload) so the layer's
 * other fills survive: Figma refuses the whole fills list over one bad image paint, which left
 * the default fill behind. Dropped fills are counted on `tally.imagesDropped`.
 */
export async function processImages(
  layer: object,
  tally?: RetryTally,
  retryOpts?: Parameters<typeof retryTransient>[1]
) {
  const holder = layer as { fills?: unknown };
  if (!Array.isArray(holder.fills)) return;
  const fills = holder.fills as unknown[];
  const isImage = (fill: unknown): fill is Paint =>
    !!fill && typeof fill === "object" && (fill as Paint).type === "IMAGE";

  await Promise.all(
    fills.filter(isImage).map(async (fill) => {
      const bytes = imageBytes(fill);
      // Figma rejects a paint with keys it doesn't know.
      delete fill.intArr;
      delete fill.bytesBase64;
      delete fill.url;
      if (!bytes) return;
      try {
        const { value, retries } = await retryTransient(() => figma.createImage(bytes), retryOpts);
        if (tally) tally.imageRetries += retries;
        fill.imageHash = value.hash;
      } catch (err) {
        console.warn("Image upload failed:", err);
      }
    })
  );

  const kept = fills.filter((fill) => !isImage(fill) || hasHash(fill));
  const dropped = fills.length - kept.length;
  if (dropped > 0) {
    holder.fills = kept;
    if (tally) tally.imagesDropped = (tally.imagesDropped ?? 0) + dropped;
  }
}
