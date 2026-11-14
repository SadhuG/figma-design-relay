import { fileURLToPath } from "node:url";
import { ImageCache, resolveImageSource } from "./image-cache.js";
import { fetchImageBytes } from "./image-fetch.js";
import { prepareImage } from "./image-prepare.js";
import type { ImageRunner } from "./image-runner.js";

/** Most distinct images one import loads; fills past it are left out. */
export const MAX_HTML_IMAGES = 100;
/** Most image bytes (after shrinking) one import sends; fills past it are left out. */
export const MAX_HTML_IMAGE_BYTES = 48 * 1024 * 1024;
/** The `skipped` feature name for an image fill the relay could not load. */
export const IMAGE_NOT_LOADED = "image-not-loaded";
/** Failure reasons kept in `notes`; the count says how many there were in all. */
const MAX_REASONS = 3;
/** Images loaded at the same time. Results are committed in document order. */
const LOAD_CONCURRENCY = 4;

export interface HtmlImageDeps {
  /** The MCP server working directory: files must resolve inside it. */
  workspaceRoot: string;
  /** Shrinks images over 4096 px. */
  runner: Pick<ImageRunner, "run">;
  /** Downloads an http(s) image; defaults to the DNS-pinned fetch. */
  fetchImage?: (url: string) => Promise<Uint8Array>;
  /** Test seams for the limits. */
  maxImages?: number;
  maxBytes?: number;
}

/** What the relay left out of an import: counts by feature, and a few short reasons. */
export interface HtmlImageReport {
  skipped: Record<string, number>;
  notes: string[];
}

type Fill = Record<string, unknown>;
type Layer = { fills?: unknown; children?: unknown };

/** An IMAGE fill that names a url but carries no bytes the plugin could upload. */
function needsLoading(fill: unknown): fill is Fill & { url: string } {
  if (!fill || typeof fill !== "object") return false;
  const f = fill as Fill;
  return (
    f.type === "IMAGE" &&
    typeof f.url === "string" &&
    f.intArr === undefined &&
    f.bytesBase64 === undefined &&
    (typeof f.imageHash !== "string" || f.imageHash.length === 0)
  );
}

/** Every layer in the tree, parents first. */
function* walk(layer: unknown): Generator<Layer> {
  if (!layer || typeof layer !== "object") return;
  yield layer as Layer;
  const children = (layer as Layer).children;
  if (Array.isArray(children)) for (const child of children) yield* walk(child);
}

/** A url short enough for a note: data URLs lose their payload. */
function shortUrl(url: string): string {
  if (url.startsWith("data:")) return `${url.slice(0, url.indexOf(",") + 1 || 30)}…`;
  return url.length > 120 ? `${url.slice(0, 119)}…` : url;
}

/** A `file:` url becomes a path; anything else goes to resolveImageSource as it is. */
function toSource(url: string): string {
  return /^file:/i.test(url) ? fileURLToPath(url) : url;
}

type Outcome = { base64: string; bytes: number } | { error: string };

/**
 * Load every image an html-figma layer tree names by url, so the plugin receives bytes. Each
 * IMAGE fill with a `url` and no bytes is resolved like create_image's source (data URL, http(s)
 * through the DNS-pinned fetch, or a path or `file:` url inside the working directory), shrunk to
 * 4096 px when larger, and given `bytesBase64` in place of `url`. Each distinct url loads once.
 * A fill that can't load, or that falls past 100 images or 48 MB, is removed from its layer and
 * counted under `image-not-loaded`. The tree is changed in place.
 */
export async function resolveHtmlImages(
  root: unknown,
  deps: HtmlImageDeps
): Promise<HtmlImageReport> {
  const maxImages = deps.maxImages ?? MAX_HTML_IMAGES;
  const maxBytes = deps.maxBytes ?? MAX_HTML_IMAGE_BYTES;
  const fetchImage = deps.fetchImage ?? fetchImageBytes;
  const cache = new ImageCache();

  // Distinct urls in document order, with the fills that use each.
  const users = new Map<string, Fill[]>();
  for (const layer of walk(root)) {
    if (!Array.isArray(layer.fills)) continue;
    for (const fill of layer.fills) {
      if (!needsLoading(fill)) continue;
      const list = users.get(fill.url);
      if (list) list.push(fill);
      else users.set(fill.url, [fill]);
    }
  }
  if (users.size === 0) return { skipped: {}, notes: [] };

  const load = async (url: string): Promise<Outcome> => {
    try {
      const source = await resolveImageSource(toSource(url), deps.workspaceRoot, cache, fetchImage);
      const { base64 } = await prepareImage(source, { downscale: true, runner: deps.runner });
      return { base64, bytes: Buffer.byteLength(base64, "base64") };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  };

  const dropped = new Set<Fill>();
  const reasons: string[] = [];
  let limitNote: string | undefined;
  let totalBytes = 0;
  const urls = [...users.keys()];
  const loadable = urls.slice(0, maxImages);
  if (urls.length > maxImages) {
    limitNote = `Only the first ${maxImages} images were loaded; images after that were left out.`;
  }

  let stopped = false;
  for (let i = 0; i < loadable.length && !stopped; i += LOAD_CONCURRENCY) {
    const batch = loadable.slice(i, i + LOAD_CONCURRENCY);
    const outcomes = await Promise.all(batch.map(load));
    for (let j = 0; j < batch.length; j++) {
      const url = batch[j];
      const outcome = outcomes[j];
      const fills = users.get(url)!;
      if (stopped) {
        for (const fill of fills) dropped.add(fill);
        continue;
      }
      if ("error" in outcome) {
        if (reasons.length < MAX_REASONS) {
          reasons.push(`Image not loaded (${shortUrl(url)}): ${outcome.error.slice(0, 200)}`);
        }
        for (const fill of fills) dropped.add(fill);
        continue;
      }
      if (totalBytes + outcome.bytes > maxBytes) {
        stopped = true;
        limitNote = `Images reached the ${formatSize(maxBytes)} limit for one import; images after that were left out.`;
        for (const fill of fills) dropped.add(fill);
        continue;
      }
      totalBytes += outcome.bytes;
      for (const fill of fills) {
        fill.bytesBase64 = outcome.base64;
        delete fill.url;
      }
    }
  }
  // Everything past the image count or the byte limit is still waiting for bytes.
  for (const fills of users.values()) {
    for (const fill of fills) if (needsLoading(fill)) dropped.add(fill);
  }

  let removed = 0;
  for (const layer of walk(root)) {
    if (!Array.isArray(layer.fills)) continue;
    const kept = layer.fills.filter((fill) => !dropped.has(fill as Fill));
    removed += layer.fills.length - kept.length;
    if (kept.length !== layer.fills.length) layer.fills = kept;
  }

  const notes = limitNote ? [...reasons, limitNote] : reasons;
  return { skipped: removed > 0 ? { [IMAGE_NOT_LOADED]: removed } : {}, notes };
}

function formatSize(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${Math.round(mb)} MB` : `${bytes}-byte`;
}
