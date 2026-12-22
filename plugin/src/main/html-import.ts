/** What the relay adds to an html-figma root layer: none of it is a Figma node property. */
export interface RelayFields {
  /** The server's image table (ref → base64); fills point into it with `relayImageRef`. */
  relayImages?: Record<string, string>;
  /** Set by the relay's own serializer (`/html-to-figma.js`). */
  relaySerializer?: number;
  /** CSS the relay's serializer could not carry, by feature. */
  relaySkipped?: Record<string, number>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/**
 * Take the relay's keys off the root layer, so the renderer never assigns them to a node, and
 * return the well-formed ones.
 */
export function takeRelayFields(root: Record<string, unknown>): RelayFields {
  const { relayImages, relaySerializer, relaySkipped } = root;
  delete root.relayImages;
  delete root.relaySerializer;
  delete root.relaySkipped;

  const fields: RelayFields = {};
  if (isRecord(relayImages)) {
    const table: Record<string, string> = {};
    for (const [ref, base64] of Object.entries(relayImages)) {
      if (typeof base64 === "string") table[ref] = base64;
    }
    fields.relayImages = table;
  }
  if (typeof relaySerializer === "number") fields.relaySerializer = relaySerializer;
  if (isRecord(relaySkipped)) fields.relaySkipped = boundedCounts(relaySkipped);
  return fields;
}

/** Most features a JSON's `relaySkipped` may name; the relay's serializer names 8. */
export const MAX_SKIPPED_FEATURES = 32;
/** Longest feature name passed on to the agent; longer ones are cut. */
export const MAX_FEATURE_NAME = 64;

/**
 * The counts a JSON file may claim, bounded: the file is data the agent didn't write, and the
 * names reach the agent verbatim. At most 32 features, names cut to 64 characters, and only
 * positive whole numbers.
 */
function boundedCounts(raw: Record<string, unknown>): Record<string, number> {
  const counts = new Map<string, number>();
  for (const [name, count] of Object.entries(raw)) {
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count <= 0) continue;
    const feature = name.slice(0, MAX_FEATURE_NAME);
    if (!counts.has(feature) && counts.size >= MAX_SKIPPED_FEATURES) continue;
    counts.set(feature, (counts.get(feature) ?? 0) + count);
  }
  return Object.fromEntries(counts);
}

/** The `skipped` feature for an image fill that could not load; the relay's and Figma's drops share it. */
export const IMAGE_NOT_LOADED = "image-not-loaded";

/**
 * Deepest layer tree the plugin renders. The HTML parser stops nesting at 512 levels; pages built
 * by script can go deeper but rarely do, and the renderer's walk is recursive. Keep in step
 * with the server's MAX_HTML_LAYER_DEPTH.
 */
export const MAX_HTML_LAYER_DEPTH = 500;

export interface SkippedFeature {
  feature: string;
  count: number;
}

/**
 * The plugin's half of `skipped`: the serializer's counts plus the image fills Figma's half
 * dropped, biggest first, then by name. The server adds the images it could not load.
 */
export function skippedList(
  relaySkipped: Record<string, number> | undefined,
  imagesDropped: number | undefined
): SkippedFeature[] {
  const counts: Record<string, number> = { ...relaySkipped };
  if (imagesDropped && imagesDropped > 0) {
    counts[IMAGE_NOT_LOADED] = (counts[IMAGE_NOT_LOADED] ?? 0) + imagesDropped;
  }
  return Object.entries(counts)
    .map(([feature, count]) => ({ feature, count }))
    .sort((a, b) => b.count - a.count || a.feature.localeCompare(b.feature));
}

function childrenOf(layer: unknown): unknown[] {
  const children =
    layer && typeof layer === "object" ? (layer as { children?: unknown }).children : undefined;
  return Array.isArray(children) ? children : [];
}

/** How many layers the tree holds, without recursion. */
export function countLayers(root: unknown): number {
  if (!root || typeof root !== "object") return 0;
  let total = 0;
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const layer = stack.pop();
    if (!layer || typeof layer !== "object") continue;
    total += 1;
    for (const child of childrenOf(layer)) stack.push(child);
  }
  return total;
}

/** The deepest level of the tree (the root is 0), without recursion. */
export function htmlLayerDepth(root: unknown): number {
  let deepest = 0;
  const stack: Array<{ layer: unknown; depth: number }> = [{ layer: root, depth: 0 }];
  while (stack.length > 0) {
    const { layer, depth } = stack.pop()!;
    if (!layer || typeof layer !== "object") continue;
    if (depth > deepest) deepest = depth;
    for (const child of childrenOf(layer)) stack.push({ layer: child, depth: depth + 1 });
  }
  return deepest;
}

/** The refusal for a tree nested past the limit; the server words its own the same way. */
export const htmlDepthRefusal = (depth: number) =>
  `The layers are nested ${depth} levels deep; the relay imports at most ${MAX_HTML_LAYER_DEPTH}. Nothing was created. Export a narrower part of the page, e.g. htmlFigma.htmlToFigmaAsync('#main'), and try again.`;

/** Most notes an import's result carries. */
export const MAX_IMPORT_NOTES = 5;

/**
 * The report fields of an import's result: the serializer's counts, the image fills Figma's half
 * dropped, and the server's half (`params.relayReport`: images it could not load, their reasons,
 * the no-serializer note), merged by feature name, plus Figma's reason for the first image it
 * refused. At most five notes; Figma's reason is kept. Fields with nothing to say are left out.
 */
export function buildImportReport(
  relaySkipped: Record<string, number> | undefined,
  imagesDropped: number | undefined,
  relayReport: unknown,
  firstUploadError?: string
): { skipped?: SkippedFeature[]; notes?: string[]; note?: string } {
  const server = isRecord(relayReport) ? relayReport : {};
  const counts: Record<string, number> = { ...relaySkipped };
  if (isRecord(server.skipped)) {
    for (const [feature, count] of Object.entries(server.skipped)) {
      if (typeof count === "number" && Number.isFinite(count) && count > 0) {
        counts[feature] = (counts[feature] ?? 0) + count;
      }
    }
  }
  const skipped = skippedList(counts, imagesDropped);
  const own = firstUploadError ? [`Figma refused an image: ${firstUploadError}`] : [];
  const serverNotes = Array.isArray(server.notes)
    ? server.notes.filter((n): n is string => typeof n === "string")
    : [];
  const notes = [...serverNotes.slice(0, MAX_IMPORT_NOTES - own.length), ...own];
  return {
    ...(skipped.length > 0 ? { skipped } : {}),
    ...(notes.length > 0 ? { notes } : {}),
    ...(typeof server.note === "string" ? { note: server.note } : {}),
  };
}
