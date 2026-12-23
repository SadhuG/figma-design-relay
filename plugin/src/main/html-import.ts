import { isRecord } from "./util";

/** What the relay adds to an html-figma root layer: none of it is a Figma node property. */
export interface RelayFields {
  /** The server's image table (ref → base64); fills point into it with `relayImageRef`. */
  relayImages?: Record<string, string>;
  /** Set by the relay's own serializer (`/html-to-figma.js`). */
  relaySerializer?: number;
  /** CSS the relay's serializer could not carry, by feature. */
  relaySkipped?: Record<string, number>;
}

/** Most features a JSON's `relaySkipped` may name; the relay's serializer names 8. */
export const MAX_SKIPPED_FEATURES = 32;
/** Longest feature name passed on to the agent; longer ones are cut. */
export const MAX_FEATURE_NAME = 64;

const isTable = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) && !Array.isArray(value);

/** Adds `count` to a feature's total, for a real count only. */
const tally = (counts: Map<string, number>, feature: string, count: unknown) => {
  if (Number.isFinite(count) && (count as number) > 0) {
    counts.set(feature, (counts.get(feature) ?? 0) + (count as number));
  }
};

/** The counts a JSON file may claim, bounded: the agent didn't write it, yet reads the names. */
const boundedCounts = (raw: Record<string, unknown>): Record<string, number> => {
  const counts = new Map<string, number>();
  for (const [name, count] of Object.entries(raw)) {
    const feature = name.slice(0, MAX_FEATURE_NAME);
    const room = counts.has(feature) || counts.size < MAX_SKIPPED_FEATURES;
    if (room && Number.isSafeInteger(count)) tally(counts, feature, count);
  }
  return Object.fromEntries(counts);
};

/** Takes the relay's keys off the root layer, so no node is given them; returns the valid ones. */
export function takeRelayFields(root: Record<string, unknown>): RelayFields {
  const { relayImages, relaySerializer, relaySkipped } = root;
  delete root.relayImages;
  delete root.relaySerializer;
  delete root.relaySkipped;
  const fields: RelayFields = {};
  if (isTable(relayImages)) {
    fields.relayImages = Object.fromEntries(
      Object.entries(relayImages).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string"
      )
    );
  }
  if (typeof relaySerializer === "number") fields.relaySerializer = relaySerializer;
  if (isTable(relaySkipped)) fields.relaySkipped = boundedCounts(relaySkipped);
  return fields;
}

/** The `skipped` feature for an image fill that could not load; the relay's and Figma's share it. */
export const IMAGE_NOT_LOADED = "image-not-loaded";

/**
 * Deepest layer tree the plugin renders: the renderer's walk is recursive, and the HTML parser
 * stops nesting at 512 levels. Keep in step with the server's MAX_HTML_LAYER_DEPTH.
 */
export const MAX_HTML_LAYER_DEPTH = 500;

export interface SkippedFeature {
  feature: string;
  count: number;
}

/** The layers of a tree level by level, without recursion. */
function* levels(root: unknown): Generator<unknown[]> {
  let level = [root].filter(isRecord);
  while (level.length > 0) {
    yield level;
    level = level
      .flatMap(({ children }) => (Array.isArray(children) ? (children as unknown[]) : []))
      .filter(isRecord);
  }
}

/** How many layers the tree holds. */
export const countLayers = (root: unknown): number =>
  [...levels(root)].reduce((sum, level) => sum + level.length, 0);

/** The deepest level of the tree (the root is 0). */
export const htmlLayerDepth = (root: unknown): number => Math.max(0, [...levels(root)].length - 1);

/** The refusal for a tree nested past the limit; the server words its own the same way. */
export const htmlDepthRefusal = (depth: number) =>
  `The layers are nested ${depth} levels deep; the relay imports at most ${MAX_HTML_LAYER_DEPTH}. Nothing was created. Export a narrower part of the page, e.g. htmlFigma.htmlToFigmaAsync('#main'), and try again.`;

/** Most notes an import's result carries. */
export const MAX_IMPORT_NOTES = 5;

/**
 * The report fields of an import's result: the serializer's counts, the image fills Figma's half
 * dropped and the server's half (`params.relayReport`), biggest first, plus Figma's reason for the
 * first image it refused. Fields with nothing to say are left out.
 */
export function buildImportReport(
  relaySkipped: Record<string, number> | undefined,
  imagesDropped: number | undefined,
  relayReport: unknown,
  firstUploadError?: string
): { skipped?: SkippedFeature[]; notes?: string[]; note?: string } {
  const server = isTable(relayReport) ? relayReport : {};
  const counts = new Map(Object.entries(relaySkipped ?? {}));
  if (isTable(server.skipped)) {
    for (const [feature, count] of Object.entries(server.skipped)) tally(counts, feature, count);
  }
  tally(counts, IMAGE_NOT_LOADED, imagesDropped);
  const skipped = [...counts]
    .map(([feature, count]) => ({ feature, count }))
    .sort((a, b) => b.count - a.count || a.feature.localeCompare(b.feature));
  const own = firstUploadError ? [`Figma refused an image: ${firstUploadError}`] : [];
  const notes = (Array.isArray(server.notes) ? (server.notes as unknown[]) : [])
    .filter((note): note is string => typeof note === "string")
    .slice(0, MAX_IMPORT_NOTES - own.length)
    .concat(own);
  return {
    ...(skipped.length > 0 ? { skipped } : {}),
    ...(notes.length > 0 ? { notes } : {}),
    ...(typeof server.note === "string" ? { note: server.note } : {}),
  };
}
