// The page's images: which address an <img> layer gets, and embedding images in the export.
import type { Layer } from "./layer";
import { addSkipped, type SkippedCounts } from "./skipped";

/** An `<img>`, and its parent `<picture>`'s `<source>`s in order (none for a plain one). */
export interface ShownImage {
  src: string;
  /** The image the browser chose from the sources, `srcset` and `src`; "" until it has. */
  currentSrc: string;
  baseURI: string;
  sources: Array<{ srcset: string; type: string; media: string }>;
}

// Figma's image fills take neither, and the relay leaves both out of an import.
const REFUSED_TYPE = /^image\/(avif|svg\+xml)\b/i;
const REFUSED_URL = /^data:image\/(avif|svg\+xml)\b|^(?!data:)[^?#]*\.(avif|svg)([?#]|$)/i;
const DATA_URL = /^data:/i;

/** A srcset's addresses, made absolute, with the largest (by its `w` or `x` descriptor) last. */
const candidates = (srcset: string, baseURI: string): string[] =>
  [...srcset.matchAll(/(\S*[^,\s])(?:\s+([^,]*))?(?:,|$)/g)]
    .flatMap(([, url, size]) => {
      try {
        return [{ url: new URL(url, baseURI).href, size: parseFloat(size) || 1 }];
      } catch {
        return []; // Not an address: the browser skips it too.
      }
    })
    .sort((a, b) => a.size - b.size)
    .map(({ url }) => url);

/**
 * The address to import for an `<img>`. In a `<picture>` that is the source the browser chose,
 * which can be another picture than `src`; when it is an AVIF or SVG file, the next source for
 * this window size in another format, else `src`. An `<img>`'s own `srcset` holds the same picture
 * as its `src` in other sizes, sometimes in a format only the server names, so `src` stays,
 * unless it is only a placeholder: an SVG or AVIF file, or a data: url beside a usable address.
 * `matches` is `matchMedia`.
 */
export const shownImageUrl = (img: ShownImage, matches: (media: string) => boolean): string => {
  const { src, currentSrc: shown, baseURI } = img;
  const fitting = img.sources.filter(({ media }) => !media || matches(media));
  const usable = (url: string) => !!url && !REFUSED_URL.test(url);
  const chosen = fitting.find(({ srcset }) => candidates(srcset, baseURI).includes(shown));
  if (!chosen) {
    const placeholder = DATA_URL.test(src) && !DATA_URL.test(shown) && usable(shown);
    return (!usable(src) && shown) || placeholder ? shown : src;
  }
  if (usable(shown) && !REFUSED_TYPE.test(chosen.type)) return shown;
  const other = fitting
    .filter(({ type }) => !REFUSED_TYPE.test(type))
    .map(({ srcset }) => candidates(srcset, baseURI).filter(usable).pop())
    .find(Boolean);
  return other ?? (usable(src) ? src : shown);
};

/** The bytes a data URL holds: its base64 payload decoded, or its text as it is. */
const dataUrlBytes = (dataUrl: string): number => {
  const [, head, payload] = dataUrl.match(/^([^,]*),([^]*)$/) ?? ["", "", ""];
  if (!/;base64$/i.test(head)) return payload.length;
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding);
};

/** http(s), blob, protocol-relative and relative urls; not file: or other schemes. */
const isInlinable = (url: string): boolean =>
  /^(https?|blob):/i.test(url) || (url !== "" && !/^[a-z][a-z0-9+.-]*:/i.test(url));

export const INLINE_IMAGE_DEFAULTS = {
  /** Per url, for the request and the body download together. */
  timeoutMs: 10_000,
  concurrency: 6,
  /** A larger image keeps its url. */
  maxBytes: 5 * 1024 * 1024,
  /**
   * The relay's image budget for one import. Once the next image would pass it, the rest keep
   * their urls, so the JSON stays under the relay's 80 MB file limit.
   */
  maxTotalBytes: 48 * 1024 * 1024,
};

/** Downloads one image, cancelled as soon as it passes `maxBytes`, so it is never held whole. */
const download = async (
  url: string,
  maxBytes: number,
  controller: AbortController
): Promise<Blob | null> => {
  const { ok, body, headers } = await fetch(url, { signal: controller.signal });
  if (!ok || !body) return null;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Blob(chunks as BlobPart[], { type: headers.get("content-type") ?? "" });
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      controller.abort();
      return null;
    }
    chunks.push(value);
  }
};

const readAsDataURL = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

/**
 * Embeds each image in the export once, as a data URL in the root's `relayInlineImages` table
 * (ref → data URL); every fill that uses it gains `relayInlineRef`. A `data:` url the page wrote
 * itself goes in first, its fills keeping only the ref; one over a limit is removed from the
 * export with its fills, so its bytes never reach the JSON. A url the page can't fetch (network,
 * CORS, not ok, timeout, too large) gets no ref, for the relay to load on its side.
 */
export const inlineImages = async (
  root: Layer,
  options: Partial<typeof INLINE_IMAGE_DEFAULTS> = {}
): Promise<void> => {
  const { timeoutMs, concurrency, maxBytes, maxTotalBytes } = {
    ...INLINE_IMAGE_DEFAULTS,
    ...options,
  };
  const table: Record<string, string> = {};
  const refs = new Map<string, string>();
  const embed = (url: string, dataUrl: string): void => {
    const ref = `r${refs.size}`;
    table[ref] = dataUrl;
    refs.set(url, ref);
  };
  let used = 0;
  let full = false;
  let dropped = 0;
  const queue = new Set<string>();

  const visit = (layer: Layer, each: (layer: Layer) => void): void => {
    each(layer);
    layer.children?.forEach((child) => visit(child, each));
  };
  const seen = new Set<string>();
  visit(root, (layer) => {
    layer.fills = layer.fills?.filter(({ type, url }) => {
      if (type !== "IMAGE" || typeof url !== "string") return true;
      if (!DATA_URL.test(url)) {
        if (isInlinable(url)) queue.add(url);
        return true;
      }
      const size = dataUrlBytes(url);
      if (!seen.has(url) && size <= maxBytes && used + size <= maxTotalBytes) {
        used += size;
        embed(url, url);
      }
      seen.add(url);
      if (!refs.has(url)) dropped++;
      return refs.has(url);
    });
  });
  if (dropped > 0) {
    root.relaySkipped = { ...(root.relaySkipped as SkippedCounts | undefined) };
    addSkipped(root.relaySkipped as SkippedCounts, "image-not-loaded", dropped);
    const [fills, were] = dropped === 1 ? ["fill", "was"] : ["fills", "were"];
    root.relayExportNotes = [
      `${dropped} image ${fills} embedded in the page (data: urls) ${were} left out of the export: over 5 MB each, or past 48 MB in all.`,
    ];
  }

  const load = async (url: string): Promise<void> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The race also covers a body that ignores the abort signal.
    const timedOut = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, timeoutMs);
    });
    const blob = await Promise.race([download(url, maxBytes, controller), timedOut])
      .catch(() => null)
      .finally(() => clearTimeout(timer));
    if (!blob || full) return;
    full = used + blob.size > maxTotalBytes;
    if (full) return;
    // Reserved before the read, so images read at the same time can't pass the budget together.
    used += blob.size;
    const dataUrl = await readAsDataURL(blob).catch(() => null);
    if (dataUrl) embed(url, dataUrl);
    else used -= blob.size;
  };
  const waiting = queue.values();
  const worker = async () => {
    for (const url of waiting) if (!full) await load(url);
  };
  await Promise.all(Array.from({ length: concurrency }, worker));

  if (refs.size === 0) return;
  root.relayInlineImages = table;
  visit(root, (layer) => {
    for (const fill of layer.fills ?? []) {
      const ref = refs.get(fill.url ?? "");
      if (!ref) continue;
      fill.relayInlineRef = ref;
      if (DATA_URL.test(fill.url!)) delete fill.url;
    }
  });
};
