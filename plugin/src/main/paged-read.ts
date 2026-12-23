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
/** The deepest a cursor reaches, far deeper than design files nest, and its text at that depth. */
export const MAX_CURSOR_PATH = 1024;
export const MAX_CURSOR_CHARS = 16_384;

export const CURSOR_STALE =
  "Cursor refused: the document changed since this cursor; read again from the start.";
/** A first part whose page changed while it was read: refused with no cursor. */
export const PAGE_CHANGED_DURING_READ = (tool: PagedTool): string =>
  `The page changed while this read ran, so no cursor was handed out (the next part could repeat a layer and miss another). Call ${tool} again without a cursor to read from the start.`;
export const CURSOR_MALFORMED =
  "Cursor refused: it is not a cursor this relay handed out. Pass the cursor from the last reply unchanged, or omit it to read from the start.";

export type PagedTool = "get_document" | "get_design_context";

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

/** Adds a node's own characters; throws once the budget is spent, so a concurrent walk stops. */
export function charge(budget: ReadBudget | undefined, chars = 0): void {
  if (budget && (budget.spent += chars) > budget.limit) {
    throw new OverBudget("The read passed its character budget.");
  }
}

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

type ReadNode = SceneNode | PageNode;

interface Watch {
  pageId: string;
  version: number;
  stop: () => void;
  /** First reads walking the page now, and whether one ever handed out a cursor. */
  readers: number;
  kept: boolean;
}

/**
 * A version per page, for cursors. It goes up on the page's nodechange (edits by people and other
 * plugins) and around every editing request (Figma sends no nodechange for this plugin's own
 * edits). A page that stops being watched loses its version, so its cursors are refused. One
 * counter seeded with the clock keeps a cursor from before a plugin restart from matching.
 */
export class ReadVersions {
  private readonly watched = new Map<string, Watch>();
  /** Finished editing requests: an edit to a page nobody watched yet makes a cursor stale too. */
  edits = 0;
  /** Editing requests running now, jobs the edit queue released included: no cursor meanwhile. */
  running = 0;

  constructor(
    private seq: number = Date.now(),
    private readonly max: number = MAX_WATCHED_PAGES
  ) {}

  /** The page's version, or undefined when it is not watched. */
  current(pageId: string): number | undefined {
    return this.watched.get(pageId)?.version;
  }

  /** Starts (or keeps) watching a page. */
  watch(page: PageNode): Watch {
    const { id: pageId } = page;
    let entry = this.watched.get(pageId);
    if (!entry) {
      const added = { pageId, version: ++this.seq, stop: () => {}, readers: 0, kept: false };
      const onChange = () => void (added.version = ++this.seq);
      try {
        page.on("nodechange", onChange);
        added.stop = () => page.off("nodechange", onChange);
      } catch {
        // Unwatchable: edits through the relay still move the version.
      }
      entry = added;
    }
    // Most recently read goes last, so eviction takes the least recently read.
    this.watched.delete(pageId);
    this.watched.set(pageId, entry);
    if (this.watched.size > this.max) this.unwatch([...this.watched.values()][0]);
    return entry;
  }

  private unwatch(entry: Watch): void {
    if (this.watched.get(entry.pageId) !== entry) return;
    this.watched.delete(entry.pageId);
    try {
      entry.stop();
    } catch {
      // Already gone with its page.
    }
  }

  /** Watches a page before a first read walks it, so a change during the walk is heard. */
  beginRead(page: PageNode): Watch {
    const entry = this.watch(page);
    entry.readers++;
    return entry;
  }

  /** A first read ends; the page stays watched once any read handed out a cursor for it. */
  endRead(entry: Watch, cursor: boolean): void {
    entry.readers--;
    entry.kept ||= cursor;
    if (entry.readers === 0 && !entry.kept) this.unwatch(entry);
  }

  /** An editing request starts, and may change any page from now on, or finishes. */
  editStarted(): void {
    this.edited(1);
  }
  editFinished(): void {
    this.edited(-1);
    this.edits++;
  }
  private edited(by: number): void {
    this.running = Math.max(0, this.running + by);
    for (const entry of this.watched.values()) entry.version = ++this.seq;
  }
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

export interface ReadDeps {
  /** The whole subtree, charging `at.budget` as it goes (it throws OverBudget past the limit). */
  serialize(node: ReadNode, at: WalkAt): Promise<SerializedNode>;
  /** The node's own fields with `children: []`, for a node split across items. */
  shell(node: ReadNode, at: WalkAt): Promise<SerializedNode>;
}

export interface CursorDeps {
  versions: ReadVersions;
  pageOf(node: BaseNode): PageNode | null;
  /** The node for an id, ready to read (a page loaded), or null when it is gone. */
  resolve(id: string): Promise<ReadNode | null>;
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
async function walkPages(
  root: ReadNode,
  from: readonly number[] = [],
  { budget, maxDepth }: { budget: number; maxDepth?: number },
  deps: ReadDeps
): Promise<{ items: PagedItem[]; next?: number[] }> {
  const items: PagedItem[] = [];
  let used = 0;
  let next: number[] | undefined;

  /** The children the serializer would visit: none below the depth limit. */
  const childrenOf = (node: ReadNode, depth: number): readonly SceneNode[] | undefined =>
    "children" in node && depth < (maxDepth ?? Infinity)
      ? (node.children ?? []).filter((child) => child.visible !== false)
      : undefined;

  // Each step answers false once the part is full.
  const emit = async (
    node: ReadNode,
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
    node: ReadNode,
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

/** A part. One whose walk ended while an edit ran has no cursor: the next could show another moment. */
const paged = (
  tool: PagedTool,
  rootId: string,
  nodes: PagedItem[],
  cursor?: string,
  editRunning?: true
): PagedRead => ({
  paged: true,
  rootId,
  nodes,
  note: editRunning
    ? `An edit was running in this file while this part was read, so no cursor follows and these layers may not match the rest of the page. Wait for the edit to finish (get_job shows a running job), then call ${tool} again without a cursor to read from the start.`
    : cursor
      ? `Part of a read too large for one reply, cut on whole layers. Rebuild the tree: put each node ${REBUILD} For the next part, call ${tool} again with this reply's cursor.`
      : `Last part of a paged read; no cursor follows. Put each node ${REBUILD}`,
  ...compact({ cursor, editRunning }),
});

/** A whole read put in the paged shape, for a caller that has already gone over the budget. */
export const wholeAsPaged = (tool: PagedTool, whole: SerializedNode): PagedRead =>
  paged(tool, whole.id, [{ parentId: null, index: 0, node: whole }]);

/** The first read of `root`: `{ whole }` when it fits the budget, else a first part and a cursor. */
export async function readFromStart(
  tool: PagedTool,
  root: ReadNode,
  maxDepth: number | undefined,
  read: ReadDeps,
  { versions, pageOf }: Pick<CursorDeps, "versions" | "pageOf">,
  budget: number = READ_PAGE_CHARS
): Promise<{ whole: SerializedNode } | PagedRead> {
  const page = pageOf(root);
  const watch = page ? versions.beginRead(page) : undefined;
  const { edits } = versions;
  const version = watch?.version;
  let cursor: string | undefined;
  try {
    const { items, next } = await walkPages(root, undefined, { budget, maxDepth }, read);
    if (!next && items.length === 1 && !items[0].split) return { whole: items[0].node };
    if (next && versions.running > 0) return paged(tool, root.id, items, undefined, true);
    if (next) {
      // A change during the walk would join this part to the next with a layer twice or missing.
      const now = page ? versions.current(page.id) : undefined;
      if (now !== version || versions.edits !== edits) fail(PAGE_CHANGED_DURING_READ(tool));
      cursor = encodeCursor({
        rootId: root.id,
        path: next,
        version: version ?? 0,
        // Held to what the decoder accepts.
        depth: maxDepth && Math.min(Math.max(0, Math.floor(maxDepth)), Number.MAX_SAFE_INTEGER),
      });
    }
    return paged(tool, root.id, items, cursor);
  } finally {
    if (watch) versions.endRead(watch, cursor !== undefined);
  }
}

/** Checks a cursor before any reading: well-formed, for this tool, and the document unchanged. */
export async function openCursor(
  tool: PagedTool,
  value: unknown,
  { versions, pageOf, resolve }: CursorDeps
) {
  const cursor = decodeCursor(value);
  const owner: PagedTool = cursor.depth === undefined ? "get_document" : "get_design_context";
  if (owner !== tool) {
    fail(
      `Cursor refused: it belongs to ${owner}. Pass it to ${owner}, or omit it to read from the start.`
    );
  }
  const root = await resolve(cursor.rootId).catch(() => null);
  const page = root && !root.removed ? pageOf(root) : null;
  if (!root || !page || versions.current(page.id) !== cursor.version) return fail(CURSOR_STALE);
  return { tool, cursor, root, page };
}

/** The next part after an opened cursor; a change during the walk refuses it. */
export async function continueRead(
  { tool, cursor, root, page }: Awaited<ReturnType<typeof openCursor>>,
  read: ReadDeps,
  { versions }: Pick<CursorDeps, "versions">,
  budget: number = READ_PAGE_CHARS
): Promise<PagedRead> {
  const at = { budget, maxDepth: cursor.depth };
  const { items, next } = await walkPages(root, cursor.path, at, read);
  if (versions.running > 0) return paged(tool, root.id, items, undefined, true);
  if (versions.current(page.id) !== cursor.version) fail(CURSOR_STALE);
  versions.watch(page);
  return paged(tool, root.id, items, next && encodeCursor({ ...cursor, path: next }));
}
