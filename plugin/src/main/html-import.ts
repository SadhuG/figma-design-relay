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
  if (isRecord(relaySkipped)) {
    const counts: Record<string, number> = {};
    for (const [feature, count] of Object.entries(relaySkipped)) {
      if (typeof count === "number" && Number.isFinite(count) && count > 0) counts[feature] = count;
    }
    fields.relaySkipped = counts;
  }
  return fields;
}
