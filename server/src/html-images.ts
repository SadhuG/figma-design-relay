import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolveImageSource } from "./image-cache.js";
import { prepareImage } from "./image-prepare.js";
import type { ImageRunner } from "./image-runner.js";
import { sniffImageFormat } from "./image-size.js";
import { errorText } from "./types.js";
import { readWorkspaceFile } from "./workspace-path.js";

const MB = 1024 * 1024;
/** What one import may bring; fills past the image limits are left out. */
const LIMITS = {
  /** Distinct images, failed ones included. */
  maxImages: 100,
  /** Image bytes, after shrinking. */
  maxBytes: 48 * MB,
  /** The deepest layer (the root is 0). */
  maxDepth: 500,
  /** Loading happens before the call is sent, so it must leave room within the relay's wait. */
  deadlineMs: 60_000,
};
/** Largest layers file, embedded images included; and its largest part that is not images. */
const MAX_FILE_BYTES = 80 * MB;
const MAX_DATA_BYTES = 16 * MB;
/** Failure reasons kept in `notes`, and notes kept from the export. */
const MAX_REASONS = 3;
/** Images loading at once, and how far past the next one to place an image may start. */
const CONCURRENCY = 4;
const LOOKAHEAD = 2 * CONCURRENCY;

type Fill = Record<string, unknown>;
type Layer = Record<string, unknown> & { fills?: unknown; children?: unknown };

/** What the relay left out of an import: counts by feature, and a few short reasons. */
export interface HtmlImageReport {
  skipped: Record<string, number>;
  notes: string[];
}

export interface HtmlImageDeps {
  workspaceRoot: string;
  runner: Pick<ImageRunner, "run">;
  fetchImage?: (url: string) => Promise<Uint8Array>;
  /** Test seam. */
  limits?: Partial<typeof LIMITS>;
}

/** Every layer with its depth, parents first, without recursion. */
function* walk(root: unknown): Generator<{ layer: Layer; fills: unknown[]; depth: number }> {
  const stack = [{ layer: root as Layer, depth: 0 }];
  while (stack.length > 0) {
    const { layer, depth } = stack.pop()!;
    if (!layer || typeof layer !== "object") continue;
    yield { layer, fills: Array.isArray(layer.fills) ? layer.fills : [], depth };
    if (!Array.isArray(layer.children)) continue;
    for (const child of [...layer.children].reverse())
      stack.push({ layer: child, depth: depth + 1 });
  }
}

const isDataUrl = (value: unknown): value is string =>
  typeof value === "string" && /^data:/i.test(value);

/** The browser export's images, each once: ref → data URL. Anything else in it is ignored. */
function inlineImages(root: Layer): Map<string, string> {
  const table = root.relayInlineImages;
  if (!table || typeof table !== "object" || Array.isArray(table)) return new Map();
  return new Map(Object.entries(table).filter((entry) => isDataUrl(entry[1])));
}

/** How many characters of a layer tree are embedded images, in its fills and its table. */
export function imageDataUrlChars(root: Layer): number {
  let total = 0;
  for (const image of inlineImages(root).values()) total += image.length;
  for (const { fills } of walk(root)) {
    for (const fill of fills as Array<Fill | null>) {
      if (fill?.type === "IMAGE" && isDataUrl(fill.url)) total += fill.url.length;
    }
  }
  return total;
}

/** An IMAGE fill that names an image but carries no bytes the plugin could upload. */
function needsLoading(fill: unknown): fill is Fill {
  if (!fill || typeof fill !== "object") return false;
  const { type, url, relayInlineRef, intArr, bytesBase64, imageHash } = fill as Fill;
  const named = typeof url === "string" || typeof relayInlineRef === "string";
  const hasBytes = intArr !== undefined || bytesBase64 !== undefined;
  return type === "IMAGE" && named && !hasBytes && (typeof imageHash !== "string" || !imageHash);
}

const cut = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** A url short enough for a note: data URLs lose their payload. */
const shortUrl = (url: string): string =>
  url.startsWith("data:") ? `${url.slice(0, url.indexOf(",") + 1 || 30)}…` : cut(url, 120);

/** An image's base64 bytes as Figma's createImage accepts them. */
async function loadImage(url: string, deps: HtmlImageDeps): Promise<string> {
  const { runner } = deps;
  const source = await resolveImageSource(
    /^file:/i.test(url) ? fileURLToPath(url) : url,
    deps.workspaceRoot,
    deps.fetchImage
  );
  const { base64 } = await prepareImage(source, {
    downscale: true,
    runner,
    retry: "point the page at the converted file and export again",
  });
  const bytes = Buffer.from(base64, "base64");
  switch (sniffImageFormat(bytes)) {
    case "svg":
      throw new Error(
        "Figma can't use an SVG file as an image fill: inline the <svg> in the page or use create_svg."
      );
    case "avif":
      throw new Error(
        "Figma can't use an AVIF image: convert it to PNG or JPEG and point the page at the converted file."
      );
    case "webp": {
      const op = { kind: "transform", format: "png" } as const;
      const out = await runner.run<{ bytes: Uint8Array }>(bytes, op);
      return Buffer.from(out.bytes).toString("base64");
    }
    default:
      return base64; // The plugin reports a bad image.
  }
}

/** Runs at most `free` tasks at a time, in the order they were given. */
function limiter(free: number) {
  const waiting: Array<() => void> = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (free > 0) free--;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
}

type Outcome = { base64: string } | { error: string };

/**
 * Load every image an html-figma layer tree names, so the plugin receives bytes. A fill's image
 * comes from the root's `relayInlineImages` table, or from its own `url`, which is resolved like
 * create_image's source. Each distinct image is sent once: the root gains `relayImages`
 * (ref → base64) and each fill a `relayImageRef` in place of its `url`. A fill that can't load,
 * or falls past a limit, is removed and counted. Images are placed in document order, and
 * loading stops at the first one the byte limit can't fit. The tree is changed in place.
 */
export async function resolveHtmlImages(
  root: Layer,
  deps: HtmlImageDeps
): Promise<HtmlImageReport> {
  const { maxImages, maxBytes, maxDepth, deadlineMs } = { ...LIMITS, ...deps.limits };
  const inline = inlineImages(root);
  // What the browser export left out, in its own words.
  const exported = Array.isArray(root.relayExportNotes) ? root.relayExportNotes : [];
  const exportNotes = exported
    .filter((note): note is string => typeof note === "string" && note !== "")
    .slice(0, MAX_REASONS)
    .map((note) => cut(note, 300));
  // Never sent on; and a table of images the JSON brought along is not trusted.
  for (const field of ["relayImages", "relayInlineImages", "relayExportNotes"]) delete root[field];

  const failures: string[] = [];
  const limits: string[] = [];
  // Distinct images in document order, with the fills that use each.
  const images = new Map<string, { source: string; label: string; fills: Fill[] }>();
  let tooDeep = false;
  for (const { fills, depth } of walk(root)) {
    for (const fill of fills.filter(needsLoading)) {
      if (depth > maxDepth) {
        tooDeep = true;
        continue;
      }
      const ref = fill.relayInlineRef as string;
      const url = typeof fill.url === "string" ? fill.url : undefined;
      const embedded = inline.get(ref);
      // A ref the table doesn't hold falls back to the fill's own url.
      const source = embedded ?? url;
      if (source === undefined) continue;
      const key = embedded === undefined ? `url:${url}` : `inline:${ref}`;
      const image = images.get(key) ?? { source, label: url ?? source, fills: [] };
      images.set(key, image);
      image.fills.push(fill);
    }
  }
  if (tooDeep) {
    limits.push(`Images in layers nested more than ${maxDepth} levels deep were left out.`);
  }
  if (images.size > maxImages) {
    limits.push(`Only the first ${maxImages} images were loaded; images after that were left out.`);
  }

  const wanted = [...images.values()].slice(0, maxImages);
  const table: Record<string, string> = {};
  let total = 0;
  let stopped = false;
  const place = (index: number, outcome: Outcome): void => {
    const { label, fills } = wanted[index];
    if ("error" in outcome) {
      if (failures.length < MAX_REASONS) {
        failures.push(`Image not loaded (${shortUrl(label)}): ${outcome.error.slice(0, 200)}`);
      }
      return;
    }
    total += Buffer.byteLength(outcome.base64, "base64");
    if (total > maxBytes) {
      stopped = true;
      const size = maxBytes >= MB ? `${Math.round(maxBytes / MB)} MB` : `${maxBytes}-byte`;
      limits.push(
        `Images reached the ${size} limit for one import; images after that were left out.`
      );
      return;
    }
    const ref = `i${Object.keys(table).length}`;
    table[ref] = outcome.base64;
    for (const fill of fills) {
      fill.relayImageRef = ref;
      delete fill.url;
      delete fill.relayInlineRef;
    }
  };

  const limited = limiter(CONCURRENCY);
  const loads: Array<Promise<unknown>> = [];
  const loaded: Array<Outcome | undefined> = [];
  const start = (index: number) =>
    limited(async () => {
      if (stopped) return;
      loaded[index] = await loadImage(wanted[index].source, deps).then(
        (base64) => ({ base64 }),
        (err) => ({ error: errorText(err) })
      );
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => (timer = setTimeout(resolve, deadlineMs)));
  let next = 0;
  for (; next < wanted.length && !stopped; next++) {
    while (loads.length < Math.min(wanted.length, next + LOOKAHEAD)) {
      loads.push(start(loads.length));
    }
    await Promise.race([loads[next], deadline]);
    const outcome = loaded[next];
    if (!outcome) break; // Out of time.
    place(next, outcome);
    loaded[next] = undefined;
  }
  clearTimeout(timer);
  // Past the deadline, what loaded behind a slow image is still placed; the rest is not waited for.
  let late = 0;
  for (; next < wanted.length && !stopped; next++) {
    const outcome = loaded[next];
    if (outcome) place(next, outcome);
    else late++;
  }
  stopped = true;
  if (late > 0) {
    const [images, was] = late === 1 ? ["image", "was"] : ["images", "were"];
    limits.push(
      `${late} ${images} had not loaded after ${deadlineMs / 1000} s, the relay's limit for one import, and ${was} left out.`
    );
  }

  let removed = 0;
  for (const { layer, fills } of walk(root)) {
    const kept = fills.filter((fill) => !needsLoading(fill));
    if (kept.length === fills.length) continue;
    removed += fills.length - kept.length;
    layer.fills = kept;
  }
  if (Object.keys(table).length > 0) root.relayImages = table;
  return {
    skipped: removed > 0 ? { "image-not-loaded": removed } : {},
    notes: [...exportNotes, ...failures, ...limits],
  };
}

/** Rounded up, so a size just over a limit never reads as the limit. */
const megabytes = (bytes: number): string => `${Math.ceil((bytes / MB) * 10) / 10} MB`;

const NARROWER =
  "Nothing was imported. Export a narrower part of the page, e.g. htmlFigma.htmlToFigmaAsync('#main')";

/**
 * Loads an import_html_layers source and its images: the layer tree as the plugin should get it,
 * what the relay left out, and the SHA-256 of the file (the call's identity for a requestKey).
 */
export async function loadHtmlImport(
  source: string,
  workspaceRoot: string,
  deps: Omit<HtmlImageDeps, "workspaceRoot">
): Promise<{ layers: Layer; images: HtmlImageReport; sourceSha256: string }> {
  const { bytes, size } = await readWorkspaceFile(workspaceRoot, source, {
    maxBytes: MAX_FILE_BYTES,
    refusals: {
      outside: (root) => `layers source must be inside the MCP server working directory: ${root}`,
      notFound: `Layers source not found: ${source}`,
      notFile: `Layers source is not a regular file: ${source}`,
      tooBig: (size) =>
        `The layers file is ${megabytes(size)}; the relay accepts layers files up to ${megabytes(MAX_FILE_BYTES)}, embedded images included. ${NARROWER}, or export with htmlFigma.htmlToFigmaAsync('body', { inlineImages: false }), which keeps image web addresses for the relay to load itself instead of embedding them.`,
      changed: (when) =>
        `The layers file changed while it was being ${when}: ${source}. Wait until nothing is writing it, then retry.`,
    },
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, size).toString("utf8"));
  } catch {
    throw new Error(`Layers source is not valid JSON: ${source}`);
  }
  // htmlToFigma() returns a single root layer; tolerate a one-element array.
  const layers = (Array.isArray(parsed) ? parsed[0] : parsed) as Layer | null | undefined;
  if (typeof layers !== "object" || typeof layers?.type !== "string") {
    throw new Error(
      "Layers JSON must be an html-figma LayerNode tree (object with a `type` field)"
    );
  }
  const dataBytes = size - imageDataUrlChars(layers);
  if (dataBytes > MAX_DATA_BYTES) {
    throw new Error(
      `The layers file is ${megabytes(size)} and ${megabytes(dataBytes)} of it is not image data; the relay accepts ${megabytes(MAX_DATA_BYTES)} of layers besides embedded images. ${NARROWER}.`
    );
  }
  let deepest = 0;
  for (const { depth } of walk(layers)) deepest = Math.max(deepest, depth);
  if (deepest > LIMITS.maxDepth) {
    // The plugin words its own refusal the same way.
    throw new Error(
      `The layers are nested ${deepest} levels deep; the relay imports at most ${LIMITS.maxDepth}. ${NARROWER}, and try again.`
    );
  }
  const images = await resolveHtmlImages(layers, { workspaceRoot, ...deps });
  return { layers, images, sourceSha256: createHash("sha256").update(bytes).digest("hex") };
}
