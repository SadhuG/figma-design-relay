/** The opt-in `fields` filter: trims a JSON read's reply to the keys an agent asked for. */

/** Always survives, so a filtered tree keeps its shape. */
const ALWAYS_KEPT = "children";

export interface PickedFields {
  value: unknown;
  /** Whether any listed key (not counting `children`) was found. */
  matched: boolean;
}

/** Keeps only the listed keys, plus `children`, on every object at every depth. */
export function pickFields(value: unknown, keep: readonly string[]): PickedFields {
  let matched = false;
  const walk = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(walk);
    if (input === null || typeof input !== "object") return input;
    const kept = Object.entries(input).filter(([key]) => {
      if (key === ALWAYS_KEPT) return true;
      const listed = keep.includes(key);
      matched ||= listed;
      return listed;
    });
    return Object.fromEntries(kept.map(([key, child]) => [key, walk(child)]));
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
  /** An edit ran in Figma during the walk: no cursor, and the read should start over. */
  editRunning?: true;
}

/** A read that fits one reply never has this shape. */
export function isPagedReply(value: unknown): value is PagedReply {
  const reply = value as Partial<PagedReply> | null | undefined;
  return reply?.paged === true && Array.isArray(reply.nodes);
}

/** Filters each item's node as a whole read would be; keeps its `id`, which later items name. */
export function pickPagedFields(reply: PagedReply, keep: readonly string[]): PickedFields {
  let matched = false;
  const nodes = reply.nodes.map((item) => {
    const picked = pickFields(item.node, keep);
    matched ||= picked.matched;
    return { ...item, node: { id: item.node.id, ...(picked.value as object) } };
  });
  return { value: { ...reply, nodes }, matched };
}

/** The keys at the top level of a value; an array's come from its first object. */
export function topLevelKeys(value: unknown): string[] {
  const target = Array.isArray(value) ? value.find((v) => v && typeof v === "object") : value;
  return target && typeof target === "object" && !Array.isArray(target) ? Object.keys(target) : [];
}

/** The second text block when no listed field exists in the reply. */
export function noMatchHint(value: unknown): string {
  const keys = topLevelKeys(value);
  if (keys.length > 0) {
    return `None of these fields exist here. Keys at the top level: ${keys.join(", ")}.`;
  }
  const empty = value !== null && typeof value === "object" && Object.keys(value).length === 0;
  return `None of these fields exist here. Nothing to filter: the reply ${empty ? "is empty" : "has no objects"}.`;
}
