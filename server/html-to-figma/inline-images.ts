// The relay's own module (not upstream): fetches image fills inside the page and swaps their url
// for a data URL, so images the relay cannot reach later (same-origin pages behind a login, a
// dev server that has stopped, blob: urls) still arrive. Replaces upstream's processImages.

export interface InlineImageDeps {
  fetch(
    url: string,
    init?: { signal?: AbortSignal }
  ): Promise<{ ok: boolean; blob(): Promise<Blob> }>;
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

/** http(s), blob, protocol-relative and relative urls; not data:, file: or other schemes. */
export function isInlinableUrl(url: string): boolean {
  if (!url) return false;
  const scheme = SCHEME.exec(url);
  return scheme ? FETCHABLE_SCHEMES.has(scheme[1].toLowerCase()) : true;
}

function collectImageFills(root: LayerLike): ImageFill[] {
  const found: ImageFill[] = [];
  const visit = (layer: LayerLike) => {
    if (!layer || typeof layer !== "object") return;
    if (Array.isArray(layer.fills)) {
      for (const fill of layer.fills as ImageFill[]) {
        if (fill && fill.type === "IMAGE" && typeof fill.url === "string") found.push(fill);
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
        return response.ok ? await response.blob() : null;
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

/**
 * Embeds each inlinable IMAGE fill's image in the export, fetching each url once, a few at a
 * time. Each image is stored once, as a data URL in the root's `relayInlineImages` table
 * (ref → data URL), and every fill that uses it gains `relayInlineRef` beside its `url`, so an
 * image shared by many fills adds its bytes to the JSON once. A url whose fetch fails (network,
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
  for (const fill of collectImageFills(root)) {
    const url = fill.url as string;
    if (!isInlinableUrl(url)) continue;
    byUrl.set(url, [...(byUrl.get(url) ?? []), fill]);
  }

  const queue = [...byUrl.keys()];
  let inlined = 0;
  let failed = 0;
  const budget: Budget = { used: 0, full: false };
  const table: Record<string, string> = {};
  let nextRef = 0;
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
