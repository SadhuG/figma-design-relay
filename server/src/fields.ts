/**
 * Opt-in `fields` filter for the JSON read tools. It trims a reply to the keys an agent
 * asked for, so a big read costs a fraction of its full size.
 */

/** Keys that always survive, so a filtered tree keeps its shape. */
const ALWAYS_KEPT = "children";

/** Result of {@link pickFields}. */
export interface PickedFields {
  value: unknown;
  /** True when any listed key (not counting `children`) was found on a visited object. */
  matched: boolean;
}

/**
 * Keeps only the listed keys, plus `children`, on every object at every depth.
 * Arrays are filtered element by element and primitives pass through unchanged.
 * @param value - Parsed JSON reply.
 * @param keep - Key names to keep.
 * @returns The filtered value and whether any listed key was found.
 */
export function pickFields(value: unknown, keep: readonly string[]): PickedFields {
  const wanted = new Set(keep);
  let matched = false;

  const walk = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(walk);
    if (input === null || typeof input !== "object") return input;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(input as Record<string, unknown>)) {
      const listed = wanted.has(key);
      if (listed && key !== ALWAYS_KEPT) matched = true;
      if (listed || key === ALWAYS_KEPT) out[key] = walk(child);
    }
    return out;
  };

  const result = walk(value);
  return { value: result, matched };
}

/** One item of a paged read: a serialized subtree and where it goes in the full tree. */
export interface PagedItem {
  parentId: string | null;
  index: number;
  node: { id: string; name: string; type: string; children?: unknown[]; [key: string]: unknown };
  split?: true;
}

/** A paged get_document or get_design_context reply (the plugin's `paged-read.ts`). */
export interface PagedReply {
  paged: true;
  rootId: string;
  nodes: PagedItem[];
  cursor?: string;
  note: string;
  /** The walk ended while an edit ran in Figma: no cursor, and the read should start over. */
  editRunning?: true;
}

/** True for a paged reply. A read that fits one reply never has this shape. */
export function isPagedReply(value: unknown): value is PagedReply {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { paged?: unknown }).paged === true &&
    Array.isArray((value as { nodes?: unknown }).nodes)
  );
}

/**
 * The `fields` filter for a paged reply: each item's node is filtered as a whole read would be,
 * and the envelope (cursor, note, parentId, index, split) is kept. Each item's node keeps its
 * `id` too, since later items name it as their parent.
 * @param reply - The paged reply.
 * @param keep - Key names to keep.
 * @returns The filtered reply and whether any listed key was found.
 */
export function pickPagedFields(reply: PagedReply, keep: readonly string[]): PickedFields {
  let matched = false;
  const nodes = reply.nodes.map((item) => {
    const picked = pickFields(item.node, keep);
    if (picked.matched) matched = true;
    return { ...item, node: { id: item.node.id, ...(picked.value as Record<string, unknown>) } };
  });
  return { value: { ...reply, nodes }, matched };
}

/**
 * Names the keys at the top level of a value, for the no-match hint.
 * An array reports the keys of its first object element.
 * @param value - The unfiltered reply.
 * @returns Key names, possibly empty.
 */
export function topLevelKeys(value: unknown): string[] {
  const target = Array.isArray(value) ? value.find((v) => v && typeof v === "object") : value;
  if (!target || typeof target !== "object" || Array.isArray(target)) return [];
  return Object.keys(target as Record<string, unknown>);
}

/**
 * The second text block added when no listed field exists in the reply.
 * @param value - The unfiltered reply.
 * @returns Hint text naming the keys the agent could list.
 */
export function noMatchHint(value: unknown): string {
  const keys = topLevelKeys(value);
  if (keys.length === 0) {
    const empty = Array.isArray(value)
      ? value.length === 0
      : value !== null && typeof value === "object" && Object.keys(value).length === 0;
    return `None of these fields exist here. Nothing to filter: the reply ${empty ? "is empty" : "has no objects"}.`;
  }
  return `None of these fields exist here. Keys at the top level: ${keys.join(", ")}.`;
}
