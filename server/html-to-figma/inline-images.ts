// The relay's own module (not upstream): fetches image fills inside the page and embeds them, so
// images the relay cannot reach later (same-origin pages behind a login, a dev server that has
// stopped, blob: urls) still arrive. Replaces upstream's processImages.

/** The part of a fetch response this module reads: the body is read as a stream, with a cap. */
export interface InlineImageResponse {
  ok: boolean;
  body: ReadableStream<Uint8Array> | null;
  headers?: { get(name: string): string | null };
}

export interface InlineImageDeps {
  fetch(url: string, init?: { signal?: AbortSignal }): Promise<InlineImageResponse>;
  readAsDataURL(blob: Blob): Promise<string>;
}

interface ImageFill {
  type: string;
  url?: unknown;
  /** The key of this fill's image in the root's `relayInlineImages` table. */
  relayInlineRef?: string;
}

interface LayerLike {
  fills?: unknown;
  children?: unknown;
}

const SCHEME = /^([a-z][a-z0-9+.-]*):/i;
const FETCHABLE_SCHEMES = new Set(["http", "https", "blob"]);

const DATA_URL = /^data:/i;

/** The bytes a data URL holds: its base64 payload decoded, or its text as it is. */
function dataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  const payload = comma < 0 ? "" : dataUrl.slice(comma + 1);
  if (!/;base64$/i.test(dataUrl.slice(0, Math.max(comma, 0)))) return payload.length;
  // Each 4 characters hold 3 bytes; the `=` padding at the end holds none.
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding);
}

/** http(s), blob, protocol-relative and relative urls; not data:, file: or other schemes. */
export function isInlinableUrl(url: string): boolean {
  if (!url) return false;
  const scheme = SCHEME.exec(url);
  return scheme ? FETCHABLE_SCHEMES.has(scheme[1].toLowerCase()) : true;
}

/** Every IMAGE fill with a url, in document order, with the layer that holds it. */
function collectImageFills(root: LayerLike): Array<{ layer: LayerLike; fill: ImageFill }> {
  const found: Array<{ layer: LayerLike; fill: ImageFill }> = [];
  const visit = (layer: LayerLike) => {
    if (!layer || typeof layer !== "object") return;
    if (Array.isArray(layer.fills)) {
      for (const fill of layer.fills as ImageFill[]) {
        if (fill && fill.type === "IMAGE" && typeof fill.url === "string") {
          found.push({ layer, fill });
        }
      }
    }
    if (Array.isArray(layer.children)) (layer.children as LayerLike[]).forEach(visit);
  };
  visit(root);
  return found;
}

export interface InlineImageOptions {
  /** Per url, for the request and the body download together (default 10 s). */
  timeoutMs?: number;
  /** Urls fetched at once (default 6). */
  concurrency?: number;
  /** A larger image keeps its url (default 5 MB). */
  maxBytes?: number;
  /**
   * Image bytes inlined in all (default 48 MB, the relay's image budget for one import). Once
   * the next image would pass it, inlining stops and the rest keep their urls, so the JSON stays
   * under the relay's 80 MB file limit.
   */
  maxTotalBytes?: number;
}

export const INLINE_IMAGE_DEFAULTS: Required<InlineImageOptions> = {
  timeoutMs: 10_000,
  concurrency: 6,
  maxBytes: 5 * 1024 * 1024,
  maxTotalBytes: 48 * 1024 * 1024,
};

/** The images inlined so far; `full` once one would have passed `maxTotalBytes`. */
interface Budget {
  used: number;
  full: boolean;
}

/**
 * Reads a body as a stream, stopping (and cancelling the download) as soon as it passes
 * `maxBytes`, so an oversized or endless image is never held whole. Null past the cap.
 */
async function readCapped(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  type: string
): Promise<Blob | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new Blob(chunks as BlobPart[], type ? { type } : {});
}

/** Fetches one url as a data URL, or null on any failure, timeout or an over-size body. */
async function loadOne(
  url: string,
  deps: InlineImageDeps,
  { timeoutMs, maxBytes, maxTotalBytes }: Required<InlineImageOptions>,
  budget: Budget
): Promise<string | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`Timed out after ${timeoutMs} ms`));
    }, timeoutMs);
  });
  try {
    // The race also covers a fake or a body that ignores the abort signal.
    const blob = await Promise.race([
      (async () => {
        const response = await deps.fetch(url, { signal: controller.signal });
        if (!response.ok || !response.body) return null;
        const type = response.headers?.get("content-type") ?? "";
        const read = await readCapped(response.body, maxBytes, type);
        // Past the cap: stop the download too.
        if (read === null) controller.abort();
        return read;
      })(),
      timedOut,
    ]);
    const size = blob && typeof blob.size === "number" ? blob.size : 0;
    if (!blob || size > maxBytes || budget.full) return null;
    if (budget.used + size > maxTotalBytes) {
      budget.full = true;
      return null;
    }
    // Reserved before the read, so images read at the same time can't pass the budget together.
    budget.used += size;
    try {
      return await deps.readAsDataURL(blob);
    } catch {
      budget.used -= size;
      return null;
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The root's report fields the import's result is built from. */
type ReportedRoot = LayerLike & {
  relaySkipped?: Record<string, number>;
  relayExportNotes?: string[];
};

/** The skipped-feature name the relay and the plugin use for an image fill left out. */
const IMAGE_NOT_LOADED = "image-not-loaded";

/**
 * Embedded fills removed from the export are counted with the serializer's own skipped CSS
 * (`relaySkipped`, which the plugin merges into the result's `skipped`) and explained in
 * `relayExportNotes`, which the relay adds to the result's `notes`.
 */
function reportDropped(root: ReportedRoot, count: number): void {
  const skipped = { ...(root.relaySkipped ?? {}) };
  skipped[IMAGE_NOT_LOADED] = (skipped[IMAGE_NOT_LOADED] ?? 0) + count;
  root.relaySkipped = skipped;
  const fills = count === 1 ? "1 image fill" : `${count} image fills`;
  root.relayExportNotes = [
    ...(root.relayExportNotes ?? []),
    `${fills} embedded in the page (data: urls) ${count === 1 ? "was" : "were"} left out of the export: over 5 MB each, or past 48 MB in all.`,
  ];
}

/**
 * Embeds each inlinable IMAGE fill's image in the export, fetching each url once, a few at a
 * time. Each image is stored once, as a data URL in the root's `relayInlineImages` table
 * (ref → data URL), and every fill that uses it gains `relayInlineRef` beside its `url`, so an
 * image shared by many fills adds its bytes to the JSON once. A `data:` url the page wrote itself
 * goes into the table the same way (its fills keep only the ref) and counts against the budget
 * first; one over the per-image cap or the budget is removed from the export with its fills. A body is read as a stream and dropped as soon as it passes `maxBytes`. A url whose fetch fails (network,
 * CORS, not ok, timeout, over the size limit, unreadable) gets no ref, and neither does any url
 * once the images inlined would pass `maxTotalBytes` (counted in `failed`): the relay loads those
 * itself.
 */
export async function inlineImages(
  root: LayerLike,
  deps: InlineImageDeps,
  options: InlineImageOptions = {}
): Promise<{ inlined: number; failed: number }> {
  const settings = { ...INLINE_IMAGE_DEFAULTS, ...options };
  const byUrl = new Map<string, ImageFill[]>();
  const embedded = new Map<string, Array<{ layer: LayerLike; fill: ImageFill }>>();
  for (const found of collectImageFills(root)) {
    const url = found.fill.url as string;
    if (DATA_URL.test(url)) {
      const list = embedded.get(url);
      if (list) list.push(found);
      else embedded.set(url, [found]);
    } else if (isInlinableUrl(url)) {
      const list = byUrl.get(url);
      if (list) list.push(found.fill);
      else byUrl.set(url, [found.fill]);
    }
  }

  const queue = [...byUrl.keys()];
  let inlined = 0;
  let failed = 0;
  const budget: Budget = { used: 0, full: false };
  const table: Record<string, string> = {};
  let nextRef = 0;
  // Data URLs the page wrote itself, in document order, pass the same limits before they are
  // kept: each within the per-image cap and the total budget goes into the table once (its
  // fills keep no copy); one past either is removed from the export with its fills, so its
  // bytes never reach the JSON, and counted as not inlined.
  const dropped = new Set<ImageFill>();
  for (const [dataUrl, uses] of embedded) {
    const size = dataUrlBytes(dataUrl);
    if (size > settings.maxBytes || budget.used + size > settings.maxTotalBytes) {
      for (const { fill } of uses) dropped.add(fill);
      failed += uses.length;
      continue;
    }
    const ref = `r${nextRef++}`;
    table[ref] = dataUrl;
    budget.used += size;
    for (const { fill } of uses) {
      fill.relayInlineRef = ref;
      delete fill.url;
      inlined++;
    }
  }
  for (const uses of embedded.values()) {
    for (const { layer } of uses) {
      if (Array.isArray(layer.fills)) {
        layer.fills = (layer.fills as ImageFill[]).filter((fill) => !dropped.has(fill));
      }
    }
  }
  if (dropped.size > 0) reportDropped(root as ReportedRoot, dropped.size);
  const worker = async () => {
    for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
      const dataUrl = budget.full ? null : await loadOne(url, deps, settings, budget);
      const ref = dataUrl ? `r${nextRef++}` : undefined;
      if (ref) table[ref] = dataUrl!;
      for (const fill of byUrl.get(url)!) {
        if (ref) {
          fill.relayInlineRef = ref;
          inlined++;
        } else {
          failed++;
        }
      }
    }
  };
  const workers = Math.max(1, Math.min(settings.concurrency, queue.length));
  await Promise.all(Array.from({ length: workers }, worker));
  if (nextRef > 0) (root as LayerLike & { relayInlineImages?: unknown }).relayInlineImages = table;
  return { inlined, failed };
}

type ReaderLike = {
  result: string | ArrayBuffer | null;
  error?: unknown;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  readAsDataURL(blob: Blob): void;
};

/** `FileReader.readAsDataURL` as a promise. */
export function readAsDataURL(
  blob: Blob,
  Reader: new () => ReaderLike = FileReader as unknown as new () => ReaderLike
): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new Reader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("Could not read the image"));
    reader.readAsDataURL(blob);
  });
}

/** The page's own fetch and FileReader. */
export const browserImageDeps = (): InlineImageDeps => ({
  fetch: (url, init) => fetch(url, init),
  readAsDataURL: (blob) => readAsDataURL(blob),
});
