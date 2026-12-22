/**
 * Paged reads (R-VIS-02): get_document and get_design_context answer a read too large for one
 * reply in parts that end on whole layers, each with a cursor for the next.
 */
import type { SerializedNode } from "./serializer";
import { compact, fail, isNumber, isRecord } from "./util";

/** A reply's budget, in characters of serialized JSON. */
export const READ_PAGE_CHARS = 150_000;

/** How many pages a session watches for changes at once; the least recently read stops first. */
export const MAX_WATCHED_PAGES = 16;

/** The deepest a cursor reaches: far deeper than design files nest. */
export const MAX_CURSOR_PATH = 1024;
/** The longest cursor text: room for a path of MAX_CURSOR_PATH six-digit indices, in base64. */
export const MAX_CURSOR_CHARS = 16_384;

export const CURSOR_STALE =
  "Cursor refused: the document changed since this cursor; read again from the start.";
/** A first part whose page changed while it was read: refused with no cursor. */
export const PAGE_CHANGED_DURING_READ = (tool: PagedTool): string =>
  `The page changed while this read ran, so no cursor was handed out (the next part could repeat a layer and miss another). Call ${tool} again without a cursor to read from the start.`;
export const CURSOR_MALFORMED =
  "Cursor refused: it is not a cursor this relay handed out. Pass the cursor from the last reply unchanged, or omit it to read from the start.";

export type PagedTool = "get_document" | "get_design_context";

// --- Budget ---

/** Characters a walk may still spend; `spent` is the serialized length of what it has finished. */
export interface ReadBudget {
  spent: number;
  limit: number;
  /** Nodes being serialized now, at most `readWindow(budget)`. */
  active?: number;
  /** Nodes waiting for a place in the window, first come first served. */
  queue?: (() => void)[];
}

/** A node's serialized length, guessed low. */
export const NODE_CHARS_GUESS = 150;
/** The fewest and most nodes a budgeted walk serializes at once. */
export const MIN_READ_WINDOW = 64;
export const MAX_READ_WINDOW = 1000;

/**
 * How many nodes a budgeted walk may serialize at once: what the budget left could still hold. A
 * parent starts all its children together, so without a window a wide page would be almost fully
 * read before the first leaf added its length and the walk could stop.
 */
export function readWindow({ limit, spent }: ReadBudget): number {
  const room = Math.floor((limit - spent) / NODE_CHARS_GUESS);
  return Math.min(MAX_READ_WINDOW, Math.max(MIN_READ_WINDOW, room));
}

/** Waits for a place in the budget's window. */
export async function acquire(budget: ReadBudget): Promise<void> {
  const { active = 0 } = budget;
  if (active < readWindow(budget)) budget.active = active + 1;
  // `release` counts this node in before it resumes.
  else await new Promise<void>((resolve) => (budget.queue ??= []).push(resolve));
}

/** Gives a place back, then lets in as many waiters as the window now has room for. */
export function release(budget: ReadBudget): void {
  budget.active = Math.max(0, (budget.active ?? 1) - 1);
  while (budget.queue?.length && budget.active < readWindow(budget)) {
    budget.active++;
    budget.queue.shift()!();
  }
}

/** Thrown by the serializer once a budgeted walk passes its limit. */
export class OverBudget extends Error {}

/** Throws once a budget is spent: a walk that runs concurrently stops at its next node. */
export function checkBudget(budget: ReadBudget | undefined): void {
  if (budget && budget.spent > budget.limit) {
    throw new OverBudget("The read passed its character budget.");
  }
}

/** Adds a node's own characters to the budget, then checks it. */
export function charge(budget: ReadBudget, chars: number): void {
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

// The plugin sandbox has no btoa, so base64 is spelled out.
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_TEXT = /^[A-Za-z0-9+/]+={0,2}$/;
const NON_ASCII = /[\u007f-\uffff]/g;

const toBase64 = (ascii: string): string => {
  const bits = Array.from(ascii, (ch) => ch.charCodeAt(0).toString(2).padStart(8, "0")).join("");
  const digits = (bits.match(/.{1,6}/g) ?? []).map(
    (six) => BASE64[parseInt(six.padEnd(6, "0"), 2)]
  );
  return digits.join("").padEnd(Math.ceil(ascii.length / 3) * 4, "=");
};

const fromBase64 = (text: string): string => {
  if (text.length % 4 !== 0 || !BASE64_TEXT.test(text)) return "";
  const digits = Array.from(text.replace(/=+$/, ""), (ch) => BASE64.indexOf(ch));
  const bits = digits.map((digit) => digit.toString(2).padStart(6, "0")).join("");
  return (bits.match(/.{8}/g) ?? []).map((byte) => String.fromCharCode(parseInt(byte, 2))).join("");
};

/** The opaque cursor text. One the decoder would refuse is never handed out: the read stops. */
export function encodeCursor(cursor: ReadCursor): string {
  const text = toBase64(
    JSON.stringify(cursor).replace(
      NON_ASCII,
      (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`
    )
  );
  if (cursor.path.length <= MAX_CURSOR_PATH && text.length <= MAX_CURSOR_CHARS) return text;
  return fail(
    `This part of the read ends ${cursor.path.length} levels deep, past the ${MAX_CURSOR_PATH} a cursor can hold, so no cursor was handed out. Read the deep layers by their own id (nodeId), or pass a smaller depth.`
  );
}

const isIndex = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

/** Reads a cursor an agent sent back, refusing anything this relay could not have handed out. */
export function decodeCursor(value: unknown): ReadCursor {
  let raw: unknown;
  try {
    const short = typeof value === "string" && value.length <= MAX_CURSOR_CHARS;
    raw = JSON.parse(short ? fromBase64(value.trim()) : "");
  } catch {
    return fail(CURSOR_MALFORMED);
  }
  const { rootId, path, version, depth } = isRecord(raw) ? raw : {};
  const valid =
    typeof rootId === "string" &&
    rootId.length > 0 &&
    rootId.length <= 512 &&
    Array.isArray(path) &&
    path.length <= MAX_CURSOR_PATH &&
    path.every(isIndex) &&
    isNumber(version) &&
    (depth === undefined || isIndex(depth));
  return valid ? compact({ rootId, path, version, depth }) : fail(CURSOR_MALFORMED);
}

// --- Versions ---

/** A page whose edits by people and other plugins the relay can hear. */
export interface WatchablePage {
  id: string;
  on(type: "nodechange", handler: () => void): void;
  off(type: "nodechange", handler: () => void): void;
}

/**
 * A version per page, for cursors. It goes up on the page's nodechange (edits by people and other
 * plugins) and around every editing request (Figma sends no nodechange for this plugin's own
 * edits). A page that stops being watched loses its version, so its cursors are refused. One
 * counter seeded with the clock keeps a cursor from before a plugin restart from matching.
 */
export class ReadVersions {
  private readonly watched = new Map<string, { version: number; stop: () => void }>();
  /** First reads walking each page now, and pages watched only for them (no cursor yet). */
  private readonly readers = new Map<string, number>();
  private readonly provisional = new Set<string>();
  /** Finished editing requests: an edit to a page nobody watched yet makes a cursor stale too. */
  edits = 0;
  /**
   * Editing requests running now, including jobs the edit queue released while they still run
   * (R12). A paged read that ends while this is above 0 hands out no cursor.
   */
  running = 0;

  constructor(
    private seq: number = Date.now(),
    private readonly max: number = MAX_WATCHED_PAGES
  ) {}

  /** The page's version, or undefined when it is not watched. */
  current(pageId: string): number | undefined {
    return this.watched.get(pageId)?.version;
  }

  /** Starts (or keeps) watching a page; returns its version. */
  watch(page: WatchablePage): number {
    let entry = this.watched.get(page.id);
    if (!entry) {
      const onChange = () => this.bump(page.id);
      entry = { version: ++this.seq, stop: () => page.off("nodechange", onChange) };
      try {
        page.on("nodechange", onChange);
      } catch {
        // Unwatchable: edits through the relay still move the version.
        entry.stop = () => {};
      }
    }
    // Most recently read goes last, so eviction takes the least recently read.
    this.watched.delete(page.id);
    this.watched.set(page.id, entry);
    if (this.watched.size > this.max) this.unwatch([...this.watched.keys()][0]);
    return entry.version;
  }

  private unwatch(pageId: string): void {
    try {
      this.watched.get(pageId)?.stop();
    } catch {
      // Already gone with its page.
    }
    this.watched.delete(pageId);
  }

  /** Watches a page before a first read walks it, so a change during the walk is heard. */
  beginRead(page: WatchablePage): number {
    if (!this.watched.has(page.id)) this.provisional.add(page.id);
    this.readers.set(page.id, (this.readers.get(page.id) ?? 0) + 1);
    return this.watch(page);
  }

  /** A first read ends; `cursor` says whether it handed one out (the page then stays watched). */
  endRead(pageId: string, cursor: boolean): void {
    const left = (this.readers.get(pageId) ?? 1) - 1;
    this.readers.set(pageId, left);
    if (cursor) this.provisional.delete(pageId);
    if (left > 0) return;
    this.readers.delete(pageId);
    if (this.provisional.delete(pageId)) this.unwatch(pageId);
  }

  /** A change on one page. */
  bump(pageId: string): void {
    const entry = this.watched.get(pageId);
    if (entry) entry.version = ++this.seq;
  }

  /** An editing request starts: it may change any page from now on. */
  editStarted(): void {
    this.running++;
    for (const id of this.watched.keys()) this.bump(id);
  }

  /** A finished editing request: it may have changed any page. */
  editFinished(): void {
    this.running = Math.max(0, this.running - 1);
    this.edits++;
    for (const id of this.watched.keys()) this.bump(id);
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

/** `,"split":true` on a split item. */
const SPLIT_CHARS = 13;

/**
 * Walks from `from` (a cursor's path; undefined for the start) in document order, adding whole
 * subtrees until the next one would pass the budget. Each is serialized under a whole part's
 * budget, not the room left, and abandoned once it passes it. One that fits a part but not the
 * room left starts the next part; one larger than a part is split: its shell goes out and the
 * walk descends. A leaf larger than a part goes out alone.
 */
export async function walkPages<N extends PageableNode>(
  root: N,
  from: readonly number[] = [],
  { budget, maxDepth }: { budget: number; maxDepth?: number },
  deps: ReadDeps<N>
): Promise<{ items: PagedItem[]; next?: number[] }> {
  const items: PagedItem[] = [];
  let used = 0;
  let next: number[] | undefined;

  /** The children the serializer would visit: none below the depth limit. */
  const childrenOf = (node: N, depth: number): N[] | undefined => {
    if (node.type === "TEXT" || !("children" in node) || depth >= (maxDepth ?? Infinity)) return;
    return ((node.children as N[] | undefined) ?? []).filter((child) => child.visible !== false);
  };

  // Each step answers false once the part is full.
  const emit = async (
    node: N,
    path: number[],
    parentId: string | null,
    index: number
  ): Promise<boolean> => {
    const depth = path.length;
    // The root alone, if it fits, is today's reply with no item around it.
    const overhead = parentId === null ? 0 : JSON.stringify({ parentId, index, node: 0 }).length;
    const room = budget - used - overhead;
    const add = (chars: number, item: Pick<PagedItem, "node" | "split">) => {
      // Nothing is cut short in an empty part: what fits no part goes out alone.
      if (used > 0 && chars > room) {
        next = path;
        return false;
      }
      items.push({ parentId, index, ...item });
      used += overhead + chars;
      return true;
    };
    if (used > 0 && room <= 0) return add(Infinity, {} as PagedItem);
    const trial: ReadBudget = { spent: 0, limit: budget - overhead };
    try {
      const whole = await deps.serialize(node, { depth, maxDepth, budget: trial });
      return add(trial.spent, { node: whole });
    } catch (error) {
      if (!(error instanceof OverBudget)) throw error;
    }
    if (!childrenOf(node, depth)) {
      if (used > 0) return add(Infinity, {} as PagedItem);
      const alone = await deps.serialize(node, { depth, maxDepth });
      return add(JSON.stringify(alone).length, { node: alone });
    }
    const shell = await deps.shell(node, { depth, maxDepth });
    const chars = SPLIT_CHARS + JSON.stringify(shell).length;
    return add(chars, { node: shell, split: true }) && emitChildren(node, path);
  };

  /** Resumes at `at` when given; the nodes on a cursor's path went out in earlier parts. */
  const emitChildren = async (
    node: N,
    path: number[],
    [at, ...rest]: readonly number[] = []
  ): Promise<boolean> => {
    const children = childrenOf(node, path.length) ?? [];
    if (at >= children.length) fail(CURSOR_STALE);
    for (let i = at ?? 0; i < children.length; i++) {
      const childPath = [...path, i];
      const more =
        i === at && rest.length > 0
          ? await emitChildren(children[i], childPath, rest)
          : await emit(children[i], childPath, node.id, i);
      if (!more) return false;
    }
    return true;
  };

  if (from.length === 0) await emit(root, [], null, 0);
  else await emitChildren(root, [], from);
  return next ? { items, next } : { items };
}

const REBUILD =
  "at children[index] of the node whose id is parentId; a node marked split has its children in later items.";

const paged = (
  tool: PagedTool,
  rootId: string,
  nodes: PagedItem[],
  cursor?: string
): PagedRead => ({
  paged: true,
  rootId,
  nodes,
  note: cursor
    ? `Part of a read too large for one reply, cut on whole layers. Rebuild the tree: put each node ${REBUILD} For the next part, call ${tool} again with this reply's cursor.`
    : `Last part of a paged read; no cursor follows. Put each node ${REBUILD}`,
  ...(cursor ? { cursor } : {}),
});

/** A part whose walk ended while an edit ran (R12): the next could show another moment of it. */
const editRunningPart = (tool: PagedTool, rootId: string, nodes: PagedItem[]): PagedRead => ({
  paged: true,
  rootId,
  nodes,
  note: `An edit was running in this file while this part was read, so no cursor follows and these layers may not match the rest of the page. Wait for the edit to finish (get_job shows a running job), then call ${tool} again without a cursor to read from the start.`,
  editRunning: true,
});

/** A whole read put in the paged shape, for a caller that has already gone over the budget. */
export const wholeAsPaged = (tool: PagedTool, whole: SerializedNode): PagedRead =>
  paged(tool, whole.id, [{ parentId: null, index: 0, node: whole }]);

/**
 * The first read of `root`: `{ whole }` (an ordinary reply) when it fits the budget, else the
 * first part and a cursor.
 */
export async function readFromStart<N extends PageableNode>(
  tool: PagedTool,
  root: N,
  maxDepth: number | undefined,
  read: ReadDeps<N>,
  { versions, pageOf }: Pick<CursorDeps<N>, "versions" | "pageOf">,
  budget: number = READ_PAGE_CHARS
): Promise<{ whole: SerializedNode } | PagedRead> {
  const page = pageOf(root);
  const before = page ? versions.beginRead(page) : undefined;
  let cursor: string | undefined;
  try {
    const editsBefore = versions.edits;
    const { items, next } = await walkPages(root, undefined, { budget, maxDepth }, read);
    if (!next && items.length === 1 && !items[0].split) return { whole: items[0].node };
    if (next && versions.running > 0) return editRunningPart(tool, root.id, items);
    if (next) {
      // A change during the walk would join this part to the next with a layer twice or missing.
      const version = page ? versions.current(page.id) : undefined;
      if (version !== before || versions.edits !== editsBefore) {
        fail(PAGE_CHANGED_DURING_READ(tool));
      }
      // Held to what the decoder accepts.
      const depth =
        maxDepth === undefined
          ? undefined
          : Math.min(Math.max(0, Math.floor(maxDepth)), Number.MAX_SAFE_INTEGER);
      cursor = encodeCursor({ rootId: root.id, path: next, version: version ?? 0, depth });
    }
    return paged(tool, root.id, items, cursor);
  } finally {
    if (page) versions.endRead(page.id, cursor !== undefined);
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
    fail(
      `Cursor refused: it belongs to ${owner}. Pass it to ${owner}, or omit it to read from the start.`
    );
  }
  const root = await deps.resolve(cursor.rootId).catch(() => null);
  const page = root && !root.removed ? deps.pageOf(root) : null;
  if (!root || !page || deps.versions.current(page.id) !== cursor.version) {
    return fail(CURSOR_STALE);
  }
  return { tool, cursor, root, page };
}

/**
 * The next part after an opened cursor. A change during the walk refuses the part; an edit still
 * running as it ends returns the part with no cursor and says to read again from the start.
 */
export async function continueRead<N extends PageableNode>(
  { tool, cursor, root, page }: OpenedCursor<N>,
  read: ReadDeps<N>,
  { versions }: Pick<CursorDeps<N>, "versions">,
  budget: number = READ_PAGE_CHARS
): Promise<PagedRead> {
  const at = { budget, maxDepth: cursor.depth };
  const { items, next } = await walkPages(root, cursor.path, at, read);
  if (versions.running > 0) return editRunningPart(tool, root.id, items);
  if (versions.current(page.id) !== cursor.version) fail(CURSOR_STALE);
  versions.watch(page);
  return paged(tool, root.id, items, next && encodeCursor({ ...cursor, path: next }));
}
