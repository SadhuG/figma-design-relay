import { fileURLToPath } from "node:url";
import { ImageCache, resolveImageSource } from "./image-cache.js";
import { fetchImageBytes } from "./image-fetch.js";
import { prepareImage } from "./image-prepare.js";
import type { ImageRunner } from "./image-runner.js";
import { sniffImageFormat } from "./image-size.js";

/** Most distinct images one import loads (failed ones included); fills past it are left out. */
export const MAX_HTML_IMAGES = 100;
/** Most image bytes (after shrinking) one import sends; fills past it are left out. */
export const MAX_HTML_IMAGE_BYTES = 48 * 1024 * 1024;
/** Deepest layer whose images are loaded; deeper image fills are left out. */
export const MAX_HTML_LAYER_DEPTH = 500;
/** The deepest level of a layer tree (the root is 0). */
export function htmlLayerDepth(root: unknown): number {
  let deepest = 0;
  for (const { depth } of walk(root)) if (depth > deepest) deepest = depth;
  return deepest;
}

/** Largest layers file the relay reads: embedded images (data URLs) included. */
export const MAX_LAYERS_FILE_BYTES = 80 * 1024 * 1024;
/** Largest part of a layers file that is not image data URLs: the layers themselves. */
export const MAX_LAYERS_DATA_BYTES = 16 * 1024 * 1024;

/** How many characters of a layer tree are `data:` urls in IMAGE fills (embedded images). */
export function imageDataUrlChars(root: unknown): number {
  let total = 0;
  for (const { layer } of walk(root)) {
    if (!Array.isArray(layer.fills)) continue;
    for (const fill of layer.fills) {
      if (!fill || typeof fill !== "object") continue;
      const { type, url } = fill as Fill;
      if (type === "IMAGE" && typeof url === "string" && /^data:/i.test(url)) total += url.length;
    }
  }
  return total;
}

/** Megabytes to one decimal, rounded up so a size just over a limit never reads as the limit. */
const megabytes = (bytes: number) => `${Math.ceil((bytes / (1024 * 1024)) * 10) / 10} MB`;

const NARROWER =
  "Nothing was imported. Export a narrower part of the page, e.g. htmlFigma.htmlToFigmaAsync('#main')";

/** The refusal for a layers file over 80 MB, made before it is read. */
export const layersFileRefusal = (bytes: number) =>
  `The layers file is ${megabytes(bytes)}; the relay accepts layers files up to ${megabytes(MAX_LAYERS_FILE_BYTES)}, embedded images included. ${NARROWER}, or export with htmlFigma.htmlToFigmaAsync('body', { inlineImages: false }), which keeps image web addresses for the relay to load itself instead of embedding them.`;

/** The refusal for a layers file whose non-image part is over 16 MB; images don't help here. */
export const layersDataRefusal = (bytes: number, dataBytes: number) =>
  `The layers file is ${megabytes(bytes)} and ${megabytes(dataBytes)} of it is not image data; the relay accepts ${megabytes(MAX_LAYERS_DATA_BYTES)} of layers besides embedded images. ${NARROWER}.`;

/** The refusal for a tree nested past the limit; the plugin words its own the same way. */
export const htmlDepthRefusal = (depth: number) =>
  `The layers are nested ${depth} levels deep; the relay imports at most ${MAX_HTML_LAYER_DEPTH}. Nothing was imported. Export a narrower part of the page, e.g. htmlFigma.htmlToFigmaAsync('#main'), and try again.`;

/** The `skipped` feature name for an image fill the relay could not load. */
export const IMAGE_NOT_LOADED = "image-not-loaded";
/** Failure reasons kept in `notes`; the count says how many there were in all. */
const MAX_REASONS = 3;
/** Images loaded at the same time, by a pool of workers. Results are committed in document order. */
export const HTML_IMAGE_CONCURRENCY = 4;
/**
 * How long one import's images may take to load, all together. Loading happens before the call
 * is sent (and before its job exists), so it must leave room within the relay's wait for an answer.
 */
export const HTML_IMAGE_DEADLINE_MS = 60_000;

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
  maxDepth?: number;
  deadlineMs?: number;
}

/** What the relay left out of an import: counts by feature, and a few short reasons. */
export interface HtmlImageReport {
  skipped: Record<string, number>;
  notes: string[];
}

type Fill = Record<string, unknown>;
type Layer = Record<string, unknown> & { fills?: unknown; children?: unknown };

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

/** Every layer with its depth (the root is 0), parents first, without recursion. */
function walk(root: unknown): Array<{ layer: Layer; depth: number }> {
  const out: Array<{ layer: Layer; depth: number }> = [];
  const stack: Array<{ layer: unknown; depth: number }> = [{ layer: root, depth: 0 }];
  while (stack.length > 0) {
    const { layer, depth } = stack.pop()!;
    if (!layer || typeof layer !== "object") continue;
    out.push({ layer: layer as Layer, depth });
    const children = (layer as Layer).children;
    if (Array.isArray(children)) {
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({ layer: children[i], depth: depth + 1 });
      }
    }
  }
  return out;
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

function formatSize(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${Math.round(mb)} MB` : `${bytes}-byte`;
}

type Outcome = { base64: string; bytes: number } | { error: string };

/** Figma's image fills take PNG, JPEG and GIF; an SVG would only fail in the plugin. */
export const SVG_IMAGE_REFUSAL =
  "Figma can't use an SVG file as an image fill: inline the <svg> in the page or use create_svg.";
/** Figma's image fills don't take AVIF, and the relay can't decode it. */
export const AVIF_IMAGE_REFUSAL =
  "Figma can't use an AVIF image: convert it to PNG or JPEG and point the page at the converted file.";

/**
 * Bytes Figma's createImage accepts. A WebP becomes a PNG (prepareImage already turned one over
 * 4096 px into a PNG); SVG and AVIF are refused with what to do instead. Anything unrecognised
 * goes through: the plugin reports a bad image.
 */
async function figmaReady(base64: string, runner: Pick<ImageRunner, "run">): Promise<string> {
  const bytes = Buffer.from(base64, "base64");
  const format = sniffImageFormat(bytes);
  if (format === "svg") throw new Error(SVG_IMAGE_REFUSAL);
  if (format === "avif") throw new Error(AVIF_IMAGE_REFUSAL);
  if (format !== "webp") return base64;
  const out = await runner.run<{ bytes: Uint8Array }>(bytes, { kind: "transform", format: "png" });
  return Buffer.from(out.bytes).toString("base64");
}

/**
 * Load every image an html-figma layer tree names by url, so the plugin receives bytes. Each
 * IMAGE fill with a `url` and no bytes is resolved like create_image's source (data URL, http(s)
 * through the DNS-pinned fetch, or a path or `file:` url inside the working directory) and shrunk
 * to 4096 px when larger. Each distinct url loads once and is sent once: the root layer gains
 * `relayImages` (ref → base64) and each fill a `relayImageRef` in place of its `url`. A fill that
 * can't load, that is still loading after 60 s, or that falls past 100 images, 48 MB or 500
 * levels deep, is removed from its layer and counted under `image-not-loaded`. Four load at a
 * time. The tree is changed in place.
 */
export async function resolveHtmlImages(
  root: unknown,
  deps: HtmlImageDeps
): Promise<HtmlImageReport> {
  const maxImages = deps.maxImages ?? MAX_HTML_IMAGES;
  const maxBytes = deps.maxBytes ?? MAX_HTML_IMAGE_BYTES;
  const maxDepth = deps.maxDepth ?? MAX_HTML_LAYER_DEPTH;
  const deadlineMs = deps.deadlineMs ?? HTML_IMAGE_DEADLINE_MS;
  const fetchImage = deps.fetchImage ?? fetchImageBytes;
  const cache = new ImageCache();
  if (!root || typeof root !== "object") return { skipped: {}, notes: [] };
  // Only the table built here is sent; one the JSON brought along is not trusted.
  delete (root as Layer).relayImages;

  // Distinct urls in document order, with the fills that use each.
  const users = new Map<string, Fill[]>();
  const withFills: Layer[] = [];
  const dropped = new Set<Fill>();
  const notes: string[] = [];
  const limitNotes: string[] = [];
  for (const { layer, depth } of walk(root)) {
    if (!Array.isArray(layer.fills)) continue;
    withFills.push(layer);
    for (const fill of layer.fills) {
      if (!needsLoading(fill)) continue;
      if (depth > maxDepth) {
        if (dropped.size === 0) {
          limitNotes.push(
            `Images in layers nested more than ${maxDepth} levels deep were left out.`
          );
        }
        dropped.add(fill);
        continue;
      }
      const list = users.get(fill.url);
      if (list) list.push(fill);
      else users.set(fill.url, [fill]);
    }
  }

  const load = async (url: string): Promise<Outcome> => {
    try {
      const source = await resolveImageSource(toSource(url), deps.workspaceRoot, cache, fetchImage);
      const prepared = await prepareImage(source, {
        downscale: true,
        runner: deps.runner,
        retry: "point the page at the converted file and export again",
      });
      const base64 = await figmaReady(prepared.base64, deps.runner);
      return { base64, bytes: Buffer.byteLength(base64, "base64") };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  };

  const table: Record<string, string> = {};
  let nextRef = 0;
  let totalBytes = 0;
  const urls = [...users.keys()];
  const loadable = urls.slice(0, maxImages);
  if (urls.length > maxImages) {
    limitNotes.push(
      `Only the first ${maxImages} images were loaded; images after that were left out.`
    );
  }

  // A pool of workers, each taking the next url as soon as it is free, until the deadline.
  const outcomes: Array<Outcome | undefined> = new Array(loadable.length);
  let next = 0;
  let timedOut = false;
  const worker = async () => {
    while (!timedOut && next < loadable.length) {
      const index = next++;
      const outcome = await load(loadable[index]);
      if (!timedOut) outcomes[index] = outcome;
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, deadlineMs);
  });
  const workers = Math.min(HTML_IMAGE_CONCURRENCY, loadable.length);
  try {
    await Promise.race([Promise.all(Array.from({ length: workers }, worker)), deadline]);
  } finally {
    clearTimeout(timer);
  }
  // Loads still running at the deadline carry on in the background, but their results are not
  // used: those fills are removed and counted below with the rest.
  let unloaded = 0;
  for (let i = 0; i < loadable.length; i++) if (outcomes[i] === undefined) unloaded += 1;
  if (unloaded > 0) {
    limitNotes.push(
      `${unloaded} image${unloaded === 1 ? "" : "s"} had not loaded after ${deadlineMs / 1000} s, the relay's limit for one import, and ${unloaded === 1 ? "was" : "were"} left out.`
    );
  }

  let stopped = false;
  for (let j = 0; j < loadable.length && !stopped; j++) {
    const url = loadable[j];
    const outcome = outcomes[j];
    if (outcome === undefined) continue;
    if ("error" in outcome) {
      if (notes.length < MAX_REASONS) {
        notes.push(`Image not loaded (${shortUrl(url)}): ${outcome.error.slice(0, 200)}`);
      }
      continue;
    }
    if (totalBytes + outcome.bytes > maxBytes) {
      stopped = true;
      limitNotes.push(
        `Images reached the ${formatSize(maxBytes)} limit for one import; images after that were left out.`
      );
      continue;
    }
    totalBytes += outcome.bytes;
    const ref = `i${nextRef++}`;
    table[ref] = outcome.base64;
    for (const fill of users.get(url)!) {
      fill.relayImageRef = ref;
      delete fill.url;
    }
  }
  // Failed, past a limit, or never tried: still waiting for bytes.
  for (const fills of users.values()) {
    for (const fill of fills) if (needsLoading(fill)) dropped.add(fill);
  }

  let removed = 0;
  for (const layer of withFills) {
    const fills = layer.fills as unknown[];
    const kept = fills.filter((fill) => !dropped.has(fill as Fill));
    removed += fills.length - kept.length;
    if (kept.length !== fills.length) layer.fills = kept;
  }
  if (nextRef > 0) (root as Layer).relayImages = table;

  return {
    skipped: removed > 0 ? { [IMAGE_NOT_LOADED]: removed } : {},
    notes: [...notes, ...limitNotes],
  };
}
