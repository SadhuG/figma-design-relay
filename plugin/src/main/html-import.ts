import { compact, isRecord, orNothing, str } from "./util";

/** The most features a JSON's `relaySkipped` may name (the relay names 8), and their longest name. */
const MAX_SKIPPED_FEATURES = 32;
const MAX_FEATURE_NAME = 64;

/**
 * Deepest layer tree the plugin renders: the renderer's walk is recursive, and the HTML parser
 * stops nesting at 512 levels. Keep in step with the server's MAX_HTML_LAYER_DEPTH.
 */
const MAX_HTML_LAYER_DEPTH = 500;

/** Most notes an import's result carries. */
const MAX_IMPORT_NOTES = 5;

const table = (value: unknown): Record<string, unknown> =>
  isRecord(value) && !Array.isArray(value) ? value : {};

/** Adds up counts by feature, taking real counts only. */
const addCounts = (counts: Map<string, number>, more: Array<[string, unknown]>) => {
  for (const [feature, count] of more) {
    if (Number.isFinite(count) && (count as number) > 0) {
      counts.set(feature, (counts.get(feature) ?? 0) + (count as number));
    }
  }
  return counts;
};

/**
 * Takes what the relay adds to an html-figma root layer off it, since none of it is a node
 * property: the image table (ref → base64; fills point into it with `relayImageRef`), and the
 * counts of CSS features its serializer could not carry. The agent didn't write the JSON yet
 * reads those names, so they are bounded.
 */
export function takeRelayFields(root: Record<string, unknown>) {
  const { relayImages, relaySkipped } = root;
  for (const key of ["relayImages", "relaySerializer", "relaySkipped"]) delete root[key];
  const skipped = new Map<string, number>();
  for (const [name, count] of Object.entries(table(relaySkipped))) {
    const feature = name.slice(0, MAX_FEATURE_NAME);
    const room = skipped.has(feature) || skipped.size < MAX_SKIPPED_FEATURES;
    if (room && Number.isSafeInteger(count)) addCounts(skipped, [[feature, count]]);
  }
  const images = Object.entries(table(relayImages)).filter(
    ([, bytes]) => typeof bytes === "string"
  );
  return { images: Object.fromEntries(images) as Record<string, string>, skipped };
}

/** How many layers a tree holds, counted without recursion; refuses one nested past the limit. */
export const countLayers = (root: unknown): number => {
  let count = 0;
  let depth = -1;
  for (let level = [root]; level.length > 0; depth++) {
    count += level.length;
    level = level
      .map((layer) => (layer as Record<string, unknown>).children)
      .flatMap((children) => (Array.isArray(children) ? (children as unknown[]) : []))
      .filter(isRecord);
  }
  if (depth <= MAX_HTML_LAYER_DEPTH) return count;
  // The server words its own refusal the same way.
  throw new Error(
    `The layers are nested ${depth} levels deep; the relay imports at most ${MAX_HTML_LAYER_DEPTH}. Nothing was created. Export a narrower part of the page, e.g. htmlFigma.htmlToFigmaAsync('#main'), and try again.`
  );
};

/**
 * The report fields of an import's result: the serializer's counts, the image fills Figma's half
 * dropped and the server's half (`params.relayReport`), biggest first, plus Figma's reason for the
 * first image it refused. Fields with nothing to say are left out.
 */
export function buildImportReport(
  skippedCss: Map<string, number>,
  relayReport: unknown,
  imagesDropped = 0,
  firstUploadError?: string
) {
  const server = table(relayReport);
  const counts = addCounts(new Map(skippedCss), [
    ...Object.entries(table(server.skipped)),
    // The relay counts an image it could not load under the same name.
    ["image-not-loaded", imagesDropped],
  ]);
  const skipped = [...counts]
    .map(([feature, count]) => ({ feature, count }))
    .sort((a, b) => b.count - a.count || a.feature.localeCompare(b.feature));
  const own = firstUploadError ? [`Figma refused an image: ${firstUploadError}`] : [];
  const notes = (Array.isArray(server.notes) ? (server.notes as unknown[]) : [])
    .filter((note) => typeof note === "string")
    .slice(0, MAX_IMPORT_NOTES - own.length)
    .concat(own);
  return compact({ skipped: orNothing(skipped), notes: orNothing(notes), note: str(server.note) });
}
