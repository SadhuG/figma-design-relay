// Paged reads (R-VIS-02): get_document and get_design_context answer a read too large for one
// reply in parts that end on whole layers, each with a cursor for the next. A read that fits in
// READ_PAGE_CHARS answers exactly as before. Figma-free: the serializer and the page lookups are
// passed in.
import type { SerializedNode } from "./serializer";

/** A reply's budget, in characters of serialized JSON. */
export const READ_PAGE_CHARS = 150_000;

/** How many pages a session watches for changes at once; the least recently read stops first. */
export const MAX_WATCHED_PAGES = 16;

/**
 * The deepest a cursor reaches, in levels of nesting: the encoder never hands out a deeper one
 * and the decoder accepts every one it could. Far deeper than design files nest (an HTML import
 * stops at 500).
 */
export const MAX_CURSOR_PATH = 1024;
/**
 * The longest cursor text, which also bounds what the decoder will parse: room for a path of
 * MAX_CURSOR_PATH six-digit indices, the root id and the rest, in base64.
 */
export const MAX_CURSOR_CHARS = 16_384;

export const CURSOR_STALE =
  "Cursor refused: the document changed since this cursor; read again from the start.";
/** A first part whose page changed while it was read: refused with no cursor. */
export const PAGE_CHANGED_DURING_READ = (tool: "get_document" | "get_design_context"): string =>
  `The page changed while this read ran, so no cursor was handed out (the next part could repeat a layer and miss another). Call ${tool} again without a cursor to read from the start.`;
export const CURSOR_MALFORMED =
  "Cursor refused: it is not a cursor this relay handed out. Pass the cursor from the last reply unchanged, or omit it to read from the start.";

export type PagedTool = "get_document" | "get_design_context";

// --- Budget ---

/** Characters a walk may still spend; `spent` is the serialized length of what it has finished. */
export interface ReadBudget {
  spent: number;
  limit: number;
  /** Nodes being serialized now, at most `readWindow(budget)` (see `acquire`). */
  active?: number;
  /** Nodes waiting for a place in the window, first come first served. */
  queue?: (() => void)[];
}

/** A node's serialized length, guessed low, for sizing the window from the budget left. */
export const NODE_CHARS_GUESS = 150;
/** The fewest nodes a budgeted walk serializes at once, however little budget is left. */
export const MIN_READ_WINDOW = 64;
/** The most nodes a budgeted walk serializes at once. */
export const MAX_READ_WINDOW = 1000;

/**
 * How many nodes a budgeted walk may serialize at once: as many as the budget left could still
 * hold at NODE_CHARS_GUESS characters each, between MIN_READ_WINDOW and MAX_READ_WINDOW. A parent
 * starts all its children together, so without a window every node of a wide page would be under
 * way before the first leaf added its length, and the walk would do almost all of a full read
 * before it could stop. Sized by the budget left, a page of about a thousand nodes or fewer runs
 * as parallel as an unbudgeted read, and a big one stops close to the budget.
 */
export function readWindow(budget: ReadBudget): number {
  const room = Math.floor((budget.limit - budget.spent) / NODE_CHARS_GUESS);
  return Math.min(MAX_READ_WINDOW, Math.max(MIN_READ_WINDOW, room));
}

/** Waits for a place in the budget's window. */
export async function acquire(budget: ReadBudget): Promise<void> {
  const active = budget.active ?? 0;
  if (active < readWindow(budget)) {
    budget.active = active + 1;
    return;
  }
  // `release` counts this node in before it resumes.
  await new Promise<void>((resolve) => (budget.queue ??= []).push(resolve));
}

/** Gives a place back, then lets in as many waiters as the window now has room for. */
export function release(budget: ReadBudget): void {
  budget.active = Math.max(0, (budget.active ?? 1) - 1);
  const queue = budget.queue;
  while (queue && queue.length > 0 && budget.active < readWindow(budget)) {
    budget.active++;
    queue.shift()!();
  }
}

/** Thrown by the serializer once a budgeted walk passes its limit. */
export class OverBudget extends Error {
  constructor() {
    super("The read passed its character budget.");
  }
}

/** Throws once a budget is spent: a walk that runs concurrently stops at its next node. */
export function checkBudget(budget: ReadBudget | undefined): void {
  if (budget && budget.spent > budget.limit) throw new OverBudget();
}

/** Adds a node's own characters to the budget, then checks it. */
export function charge(budget: ReadBudget | undefined, chars: number): void {
  if (!budget) return;
  budget.spent += chars;
  checkBudget(budget);
}

// --- Cursor ---

/** What a cursor carries: the read's root, where the next part starts, and the page's version. */
export interface ReadCursor {
  rootId: string;
  /** Visible-child indexes from the root to the first node of the next part. */
  path: number[];
  version: number;
  /** get_design_context's depth; absent for get_document. */
  depth?: number;
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_TEXT = /^[A-Za-z0-9+/]*={0,2}$/;
const NON_ASCII = /[\u007f-\uffff]/g;

/** Base64 of ASCII text. The plugin sandbox has no btoa, so it is spelled out. */
const toBase64 = (ascii: string): string => {
  let out = "";
  for (let i = 0; i < ascii.length; i += 3) {
    const a = ascii.charCodeAt(i);
    const b = i + 1 < ascii.length ? ascii.charCodeAt(i + 1) : 0;
    const c = i + 2 < ascii.length ? ascii.charCodeAt(i + 2) : 0;
    const n = (a << 16) | (b << 8) | c;
    out += BASE64[(n >> 18) & 63] + BASE64[(n >> 12) & 63];
    out += i + 1 < ascii.length ? BASE64[(n >> 6) & 63] : "=";
    out += i + 2 < ascii.length ? BASE64[n & 63] : "=";
  }
  return out;
};

const fromBase64 = (text: string): string | null => {
  if (text.length === 0 || text.length % 4 !== 0 || !BASE64_TEXT.test(text)) return null;
  let out = "";
  for (let i = 0; i < text.length; i += 4) {
    const digits = [0, 1, 2, 3].map((k) => (text[i + k] === "=" ? 0 : BASE64.indexOf(text[i + k])));
    const n = (digits[0] << 18) | (digits[1] << 12) | (digits[2] << 6) | digits[3];
    out += String.fromCharCode((n >> 16) & 255);
    if (text[i + 2] !== "=") out += String.fromCharCode((n >> 8) & 255);
    if (text[i + 3] !== "=") out += String.fromCharCode(n & 255);
  }
  return out;
};

/**
 * The opaque cursor text: base64 of the cursor's JSON, with any non-ASCII escaped first. A cursor
 * the decoder would refuse (deeper than MAX_CURSOR_PATH, or longer than MAX_CURSOR_CHARS) is
 * never handed out: the read stops with what to do instead.
 */
export function encodeCursor(cursor: ReadCursor): string {
  const json = JSON.stringify(cursor).replace(
    NON_ASCII,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
  const text = toBase64(json);
  if (cursor.path.length > MAX_CURSOR_PATH || text.length > MAX_CURSOR_CHARS) {
    throw new Error(
      `This part of the read ends ${cursor.path.length} levels deep, past the ${MAX_CURSOR_PATH} a cursor can hold, so no cursor was handed out. Read the deep layers by their own id (nodeId), or pass a smaller depth.`
    );
  }
  return text;
}

const isIndex = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Reads a cursor an agent sent back, refusing anything this relay could not have handed out. */
export function decodeCursor(value: unknown): ReadCursor {
  const refuse = () => new Error(CURSOR_MALFORMED);
  if (typeof value !== "string" || value.length > MAX_CURSOR_CHARS) throw refuse();
  const json = fromBase64(value.trim());
  if (json === null) throw refuse();
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw refuse();
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw refuse();
  const { rootId, path, version, depth } = raw as Record<string, unknown>;
  if (typeof rootId !== "string" || rootId.length === 0 || rootId.length > 512) throw refuse();
  if (!Array.isArray(path) || path.length > MAX_CURSOR_PATH || !path.every(isIndex)) {
    throw refuse();
  }
  if (typeof version !== "number" || !Number.isFinite(version)) throw refuse();
  if (depth !== undefined && !isIndex(depth)) throw refuse();
  const cursor: ReadCursor = { rootId, path: [...path], version };
  if (depth !== undefined) cursor.depth = depth;
  return cursor;
}

// --- Versions ---

/** A page whose edits by people and other plugins the relay can hear. */
export interface WatchablePage {
  id: string;
  on(type: "nodechange", handler: () => void): void;
  off(type: "nodechange", handler: () => void): void;
}

/**
 * A version per page, for cursors. It goes up on the page's nodechange (edits by people and
 * other plugins) and after every finished editing request (Figma sends no nodechange for this
 * plugin's own edits). Only pages a cursor was handed out on, or a first read is walking now, are
 * watched, at most `max` of them:
 * a page that stops being watched loses its version, so its cursors are refused. Versions come
 * from one counter seeded with the clock, so a cursor from before a plugin restart never matches.
 */
export class ReadVersions {
  private seq: number;
  private readonly watched = new Map<string, { version: number; stop: () => void }>();

  constructor(
    seed: number = Date.now(),
    private readonly max: number = MAX_WATCHED_PAGES
  ) {
    this.seq = seed;
  }

  /** The page's version, or undefined when it is not watched. */
  current(pageId: string): number | undefined {
    return this.watched.get(pageId)?.version;
  }

  /** Starts (or keeps) watching a page a cursor is about to be handed out on; returns its version. */
  watch(page: WatchablePage): number {
    const known = this.watched.get(page.id);
    if (known) {
      // Most recently read goes last, so eviction takes the least recently read.
      this.watched.delete(page.id);
      this.watched.set(page.id, known);
      return known.version;
    }
    const handler = () => this.bump(page.id);
    let stop = () => {};
    try {
      page.on("nodechange", handler);
      stop = () => page.off("nodechange", handler);
    } catch {
      // Unwatchable: edits through the relay still move the version.
    }
    const entry = { version: ++this.seq, stop };
    this.watched.set(page.id, entry);
    while (this.watched.size > this.max) {
      const [oldest, evicted] = this.watched.entries().next().value as [
        string,
        { version: number; stop: () => void },
      ];
      try {
        evicted.stop();
      } catch {
        // Already gone with its page.
      }
      this.watched.delete(oldest);
    }
    return entry.version;
  }

  /** First reads walking each page now, and pages watched only for them (no cursor yet). */
  private readonly readers = new Map<string, number>();
  private readonly provisional = new Set<string>();

  /**
   * Watches a page before a first read walks it, so a change during the walk is heard; returns
   * its version. `endRead` lets the watch go again unless a cursor was handed out on the page.
   */
  beginRead(page: WatchablePage): number {
    const fresh = !this.watched.has(page.id);
    const version = this.watch(page);
    if (fresh) this.provisional.add(page.id);
    this.readers.set(page.id, (this.readers.get(page.id) ?? 0) + 1);
    return version;
  }

  /** A first read ends; `cursor` says whether it handed one out (the page then stays watched). */
  endRead(pageId: string, cursor: boolean): void {
    const left = (this.readers.get(pageId) ?? 1) - 1;
    if (left > 0) this.readers.set(pageId, left);
    else this.readers.delete(pageId);
    if (cursor) this.provisional.delete(pageId);
    if (left > 0 || !this.provisional.delete(pageId)) return;
    const entry = this.watched.get(pageId);
    if (!entry) return;
    try {
      entry.stop();
    } catch {
      // Already gone with its page.
    }
    this.watched.delete(pageId);
  }

  /** A change on one page. */
  bump(pageId: string): void {
    const entry = this.watched.get(pageId);
    if (entry) entry.version = ++this.seq;
  }

  /**
   * Finished editing requests, watched page or not. A first read captures it before its walk, so
   * an edit to a page nobody watched yet still makes the cursor that read hands out stale.
   */
  edits = 0;

  /**
   * Editing requests running now, including jobs the edit queue released while they still run
   * (R12). Reads skip the queue and Figma sends no nodechange for this plugin's own edits, so a
   * paged read that ends while this is above 0 hands out no cursor.
   */
  running = 0;

  /** An editing request starts: it may change any page from now on. */
  editStarted(): void {
    this.running++;
    this.retire();
  }

  /** A finished editing request: it may have changed any page. */
  editFinished(): void {
    this.running = Math.max(0, this.running - 1);
    this.edits++;
    this.retire();
  }

  private retire(): void {
    for (const entry of this.watched.values()) entry.version = ++this.seq;
  }
}

// --- The walk ---

/** The part of a scene node the walk reads. */
export interface PageableNode {
  id: string;
  type: string;
  visible?: boolean;
  removed?: boolean;
}

/** One entry of a part: a whole serialized subtree, or a split node whose children follow. */
export interface PagedItem {
  /** The node whose `children[index]` this is; null for the read's root. */
  parentId: string | null;
  index: number;
  node: SerializedNode;
  /** Set when the node was too large for a part: its `children` is empty and they come as items. */
  split?: true;
}

/** A paged reply. The last part has no cursor, and neither has a part read while an edit ran. */
export interface PagedRead {
  paged: true;
  rootId: string;
  nodes: PagedItem[];
  cursor?: string;
  note: string;
  /** Set when an edit ran as the walk ended: no cursor, and the read should start over (R12). */
  editRunning?: true;
}

/** Where a node sits for the serializer: its depth below the root and the read's depth limit. */
export interface WalkAt {
  depth: number;
  maxDepth?: number;
  budget?: ReadBudget;
}

export interface ReadDeps<N extends PageableNode> {
  /** The whole subtree, charging `at.budget` as it goes (it throws OverBudget past the limit). */
  serialize(node: N, at: WalkAt): Promise<SerializedNode>;
  /** The node's own fields with `children: []`, for a node split across items. */
  shell(node: N, at: WalkAt): Promise<SerializedNode>;
}

export interface CursorDeps<N extends PageableNode> {
  versions: ReadVersions;
  /** The page a node is on, or null when it is on none. */
  pageOf(node: N): WatchablePage | null;
  /** The node for an id, ready to read (a page loaded), or null when it is gone. */
  resolve(id: string): Promise<N | null>;
}

/** The walk descends where the serializer does: into children, until the depth limit. */
const descends = (node: PageableNode, depth: number, maxDepth?: number): boolean =>
  node.type !== "TEXT" && "children" in node && (maxDepth === undefined || depth < maxDepth);

const visibleChildren = <N extends PageableNode>(node: N): N[] =>
  ((node as unknown as { children: N[] }).children ?? []).filter(
    (child) => child.visible !== false
  );

/** `,"split":true` on a split item. */
const SPLIT_CHARS = 13;

/**
 * Walks from `from` (a cursor's path; undefined for the start) in document order, adding whole
 * subtrees until the next one would pass the budget. Each subtree is serialized under one part's
 * budget and abandoned as soon as it passes it, so the walk never serializes much past a part. A
 * subtree that fits a part but not the room left starts the next part. One larger than a part is
 * split: its shell goes out and the walk descends. A leaf larger than a part goes out alone.
 */
export async function walkPages<N extends PageableNode>(
  root: N,
  from: readonly number[] | undefined,
  options: { budget: number; maxDepth?: number },
  deps: ReadDeps<N>
): Promise<{ items: PagedItem[]; next?: number[] }> {
  const { budget, maxDepth } = options;
  const items: PagedItem[] = [];
  let used = 0;
  let next: number[] | undefined;

  const emit = async (
    node: N,
    depth: number,
    path: number[],
    parentId: string | null,
    index: number
  ): Promise<boolean> => {
    // The root alone, if it fits, is today's reply with no item around it.
    const overhead = parentId === null ? 0 : JSON.stringify({ parentId, index, node: 0 }).length;
    const room = budget - used - overhead;
    const stop = () => {
      next = path;
      return false;
    };
    if (used > 0 && room <= 0) return stop();
    // Measured against a whole part, not the room left, so a subtree too large for any part is
    // split here rather than left to open a near-empty part of its own.
    const trial: ReadBudget = { spent: 0, limit: budget - overhead };
    let whole: SerializedNode | undefined;
    try {
      whole = await deps.serialize(node, { depth, maxDepth, budget: trial });
    } catch (err) {
      if (!(err instanceof OverBudget)) throw err;
    }
    if (whole) {
      // It fits a fresh part: here if there is room, else at the start of the next.
      if (trial.spent > room) return stop();
      items.push({ parentId, index, node: whole });
      used += overhead + trial.spent;
      return true;
    }
    if (!descends(node, depth, maxDepth)) {
      // A leaf larger than a part goes out alone.
      if (used > 0) return stop();
      const alone = await deps.serialize(node, { depth, maxDepth });
      items.push({ parentId, index, node: alone });
      used += overhead + JSON.stringify(alone).length;
      return true;
    }
    const shell = await deps.shell(node, { depth, maxDepth });
    const shellChars = overhead + SPLIT_CHARS + JSON.stringify(shell).length;
    if (used > 0 && shellChars > room) return stop();
    items.push({ parentId, index, node: shell, split: true });
    used += shellChars;
    return emitChildren(node, depth, path, 0);
  };

  const emitChildren = async (
    node: N,
    depth: number,
    path: number[],
    start: number
  ): Promise<boolean> => {
    const children = visibleChildren(node);
    for (let i = start; i < children.length; i++) {
      if (!(await emit(children[i], depth + 1, [...path, i], node.id, i))) return false;
    }
    return true;
  };

  // The nodes on a cursor's path went out as split shells in earlier parts.
  const resume = async (
    node: N,
    depth: number,
    path: number[],
    rest: readonly number[]
  ): Promise<boolean> => {
    const children = descends(node, depth, maxDepth) ? visibleChildren(node) : [];
    const at = rest[0];
    if (at >= children.length) throw new Error(CURSOR_STALE);
    if (rest.length === 1) return emitChildren(node, depth, path, at);
    if (!(await resume(children[at], depth + 1, [...path, at], rest.slice(1)))) return false;
    return emitChildren(node, depth, path, at + 1);
  };

  if (from === undefined || from.length === 0) await emit(root, 0, [], null, 0);
  else await resume(root, 0, [], from);
  return next ? { items, next } : { items };
}

const noteFor = (tool: PagedTool, cursor: string | undefined): string =>
  cursor
    ? `Part of a read too large for one reply, cut on whole layers. Rebuild the tree: put each node at children[index] of the node whose id is parentId; a node marked split has its children in later items. For the next part, call ${tool} again with this reply's cursor.`
    : `Last part of a paged read; no cursor follows. Put each node at children[index] of the node whose id is parentId; a node marked split has its children in later items.`;

const paged = (
  tool: PagedTool,
  rootId: string,
  nodes: PagedItem[],
  cursor: string | undefined
): PagedRead => {
  const read: PagedRead = { paged: true, rootId, nodes, note: noteFor(tool, cursor) };
  if (cursor) read.cursor = cursor;
  return read;
};

/**
 * A part whose walk ended while an edit ran (R12): what it read goes out, with no cursor, since
 * the next part could show the page at another moment of that edit.
 */
const editRunningPart = (tool: PagedTool, rootId: string, nodes: PagedItem[]): PagedRead => ({
  paged: true,
  rootId,
  nodes,
  note: `An edit was running in this file while this part was read, so no cursor follows and these layers may not match the rest of the page. Wait for the edit to finish (get_job shows a running job), then call ${tool} again without a cursor to read from the start.`,
  editRunning: true,
});

/** A whole read put in the paged shape, for a caller that has already gone over the budget. */
export function wholeAsPaged(tool: PagedTool, whole: SerializedNode): PagedRead {
  return paged(tool, whole.id, [{ parentId: null, index: 0, node: whole }], undefined);
}

/**
 * The first read of `root`: `{ whole }` (today's reply, unchanged) when it fits the budget,
 * else the first part and a cursor.
 */
export async function readFromStart<N extends PageableNode>(
  tool: PagedTool,
  root: N,
  maxDepth: number | undefined,
  read: ReadDeps<N>,
  cursors: Pick<CursorDeps<N>, "versions" | "pageOf">,
  budget: number = READ_PAGE_CHARS
): Promise<{ whole: SerializedNode } | PagedRead> {
  const page = cursors.pageOf(root);
  // Watched before the walk, so a change made while the first part is read is heard.
  const before = page ? cursors.versions.beginRead(page) : undefined;
  let cursor: string | undefined;
  try {
    const editsBefore = cursors.versions.edits;
    const { items, next } = await walkPages(root, undefined, { budget, maxDepth }, read);
    if (!next && items.length === 1 && !items[0].split) return { whole: items[0].node };
    // An edit still running could change the page between this part and the next (R12).
    if (next && cursors.versions.running > 0) return editRunningPart(tool, root.id, items);
    if (next) {
      // A page changed during this walk (its version moved, or a relay edit finished) would join
      // this part to the next with a layer twice and one missing: no cursor, read again.
      const version = page ? cursors.versions.current(page.id) : undefined;
      if (version !== before || cursors.versions.edits !== editsBefore) {
        throw new Error(PAGE_CHANGED_DURING_READ(tool));
      }
      cursor = encodeCursor({
        rootId: root.id,
        path: next,
        version: version ?? 0,
        // Held to what the decoder accepts: a whole number no larger than the largest safe one.
        ...(maxDepth !== undefined
          ? { depth: Math.min(Math.max(0, Math.floor(maxDepth)), Number.MAX_SAFE_INTEGER) }
          : {}),
      });
    }
    return paged(tool, root.id, items, cursor);
  } finally {
    if (page) cursors.versions.endRead(page.id, cursor !== undefined);
  }
}

/** A cursor checked against the document, ready to continue. */
export interface OpenedCursor<N extends PageableNode> {
  tool: PagedTool;
  cursor: ReadCursor;
  root: N;
  page: WatchablePage;
}

/** Checks a cursor before any reading: well-formed, for this tool, and the document unchanged. */
export async function openCursor<N extends PageableNode>(
  tool: PagedTool,
  value: unknown,
  deps: CursorDeps<N>
): Promise<OpenedCursor<N>> {
  const cursor = decodeCursor(value);
  const owner: PagedTool = cursor.depth === undefined ? "get_document" : "get_design_context";
  if (owner !== tool) {
    throw new Error(
      `Cursor refused: it belongs to ${owner}. Pass it to ${owner}, or omit it to read from the start.`
    );
  }
  let root: N | null;
  try {
    root = await deps.resolve(cursor.rootId);
  } catch {
    root = null;
  }
  if (!root || root.removed) throw new Error(CURSOR_STALE);
  const page = deps.pageOf(root);
  const version = page ? deps.versions.current(page.id) : undefined;
  if (!page || version === undefined || version !== cursor.version) {
    throw new Error(CURSOR_STALE);
  }
  return { tool, cursor, root, page };
}

/**
 * The next part after an opened cursor. A change during the walk refuses the part; an edit still
 * running as it ends returns the part with no cursor and says to read again from the start.
 */
export async function continueRead<N extends PageableNode>(
  opened: OpenedCursor<N>,
  read: ReadDeps<N>,
  cursors: Pick<CursorDeps<N>, "versions">,
  budget: number = READ_PAGE_CHARS
): Promise<PagedRead> {
  const { tool, cursor, root, page } = opened;
  const { items, next } = await walkPages(
    root,
    cursor.path,
    { budget, maxDepth: cursor.depth },
    read
  );
  if (cursors.versions.running > 0) return editRunningPart(tool, root.id, items);
  if (cursors.versions.current(page.id) !== cursor.version) throw new Error(CURSOR_STALE);
  cursors.versions.watch(page);
  const following = next ? encodeCursor({ ...cursor, path: next }) : undefined;
  return paged(tool, root.id, items, following);
}
