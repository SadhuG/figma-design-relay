import { retryTransient } from "../../main/retry";

/** One import's shared state for image fills; the caller reads the counts afterwards. */
export interface RetryTally {
  imageRetries: number;
  /** IMAGE fills removed because they had no bytes, or their upload failed. */
  imagesDropped?: number;
  /** The relay's image table (ref → base64), taken off the root layer before the walk. */
  relayImages?: Record<string, string>;
  /** Each ref's upload, made once per import: the hash, or undefined if it failed. */
  relayImageHashes?: Map<string, Promise<string | undefined>>;
  /** Figma's reason for the first failed upload, cut short, for the result's notes. */
  firstUploadError?: string;
}

/** Longest upload error kept for the notes. */
const MAX_UPLOAD_ERROR = 160;

type Paint = Record<string, unknown>;
type RetryOpts = Parameters<typeof retryTransient>[1];

/** The bytes an IMAGE fill carries inline: html-figma's `intArr`, or `bytesBase64`. */
function inlineBytes(fill: Paint): Uint8Array | undefined {
  try {
    if (Array.isArray(fill.intArr)) return new Uint8Array(fill.intArr as number[]);
    if (typeof fill.bytesBase64 === "string") return figma.base64Decode(fill.bytesBase64);
  } catch (err) {
    console.warn("Image bytes could not be decoded:", err);
  }
  return undefined;
}

/** Upload bytes, retrying Figma's transient error; undefined when the upload fails. */
async function upload(
  bytes: Uint8Array | undefined,
  tally: RetryTally | undefined,
  retryOpts: RetryOpts
): Promise<string | undefined> {
  if (!bytes) return undefined;
  try {
    const { value, retries } = await retryTransient(() => figma.createImage(bytes), retryOpts);
    if (tally) tally.imageRetries += retries;
    return value.hash;
  } catch (err) {
    console.warn("Image upload failed:", err);
    if (tally && tally.firstUploadError === undefined) {
      const message = err instanceof Error ? err.message : String(err);
      tally.firstUploadError =
        message.length > MAX_UPLOAD_ERROR ? `${message.slice(0, MAX_UPLOAD_ERROR - 1)}…` : message;
    }
    return undefined;
  }
}

/**
 * A table entry's hash, uploading it the first time any fill asks for it. Once the upload
 * settles the entry's bytes are freed: the cached hash serves every later fill.
 */
function relayImageHash(
  ref: string,
  tally: RetryTally | undefined,
  retryOpts: RetryOpts
): Promise<string | undefined> {
  if (!tally) return Promise.resolve(undefined);
  const cached = tally.relayImageHashes?.get(ref);
  if (cached) return cached;
  const table = tally.relayImages;
  const base64 = table && Object.prototype.hasOwnProperty.call(table, ref) ? table[ref] : undefined;
  if (typeof base64 !== "string") return Promise.resolve(undefined);
  tally.relayImageHashes ??= new Map();
  const hash = upload(inlineBytes({ bytesBase64: base64 }), tally, retryOpts).finally(() => {
    if (table) delete table[ref];
  });
  tally.relayImageHashes.set(ref, hash);
  return hash;
}

const hasHash = (fill: Paint) => typeof fill.imageHash === "string" && fill.imageHash.length > 0;

/**
 * Upload a layer's IMAGE fills and swap their bytes for Figma image hashes. Local edit to
 * vendored code: it takes the relay's `relayImageRef` into `tally.relayImages` (each ref
 * uploaded once per import) as well as inline `intArr` or `bytesBase64`, runs for any layer
 * type, and drops every IMAGE fill still without a hash (no bytes, a missing ref, or a failed
 * upload) so the layer's other fills survive: Figma refuses the whole fills list over one bad
 * image paint, which left the default fill behind. Dropped fills are counted on
 * `tally.imagesDropped`.
 */
export async function processImages(layer: object, tally?: RetryTally, retryOpts?: RetryOpts) {
  const holder = layer as { fills?: unknown };
  if (!Array.isArray(holder.fills)) return;
  const fills = holder.fills as unknown[];
  const isImage = (fill: unknown): fill is Paint =>
    !!fill && typeof fill === "object" && (fill as Paint).type === "IMAGE";

  await Promise.all(
    fills.filter(isImage).map(async (fill) => {
      const ref = fill.relayImageRef;
      const hash =
        typeof ref === "string"
          ? relayImageHash(ref, tally, retryOpts)
          : upload(inlineBytes(fill), tally, retryOpts);
      // Figma rejects a paint with keys it doesn't know.
      delete fill.relayImageRef;
      delete fill.intArr;
      delete fill.bytesBase64;
      delete fill.url;
      const value = await hash;
      if (value !== undefined) fill.imageHash = value;
    })
  );

  const kept = fills.filter((fill) => !isImage(fill) || hasHash(fill));
  const dropped = fills.length - kept.length;
  if (dropped > 0) {
    holder.fills = kept;
    if (tally) tally.imagesDropped = (tally.imagesDropped ?? 0) + dropped;
  }
}
