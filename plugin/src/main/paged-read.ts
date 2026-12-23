/**
 * Paged reads (R-VIS-02): get_document and get_design_context answer a read too large for one
 * reply in parts that end on whole layers, each with a cursor for the next.
 */
import {
  OverBudget,
  ReadBudget,
  serializeNode,
  serializeShell,
  type SerializedNode,
  type SerializeOptions,
} from "./serializer";
import { compact, fail, isNumber, isRecord, pageOf } from "./util";

/** A reply's budget, in characters of serialized JSON. */
export const READ_PAGE_CHARS = 150_000;
/** How many pages a session watches for changes at once; the least recently read stops first. */
const MAX_WATCHED_PAGES = 16;
/** The deepest a cursor reaches, far deeper than design files nest, and its text at that depth. */
export const MAX_CURSOR_PATH = 1024;
export const MAX_CURSOR_CHARS = 16_384;

const CURSOR_STALE =
  "Cursor refused: the document changed since this cursor; read again from the start.";
const CURSOR_MALFORMED =
  "Cursor refused: it is not a cursor this relay handed out. Pass the cursor from the last reply unchanged, or omit it to read from the start.";

export type PagedTool = "get_document" | "get_design_context";

/** What a read walks: scene nodes and pages. */
export type ReadNode = SceneNode | PageNode;

/** What a cursor carries: the read's root, where the next part starts, and the page's version. */
interface ReadCursor {
  rootId: string;
  /** Visible-child indexes from the root to the first node of the next part. */
  path: number[];
  version: number;
  /** get_design_context's depth; absent for get_document. */
  depth?: number;
}

/** The opaque cursor text. One the decoder would refuse is never handed out: the read stops. */
export function encodeCursor(cursor: ReadCursor): string {
  const bytes = Array.from(JSON.stringify(cursor), (ch) => ch.charCodeAt(0));
  const text = figma.base64Encode(new Uint8Array(bytes));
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
    const bytes = figma.base64Decode(short ? value.trim() : "");
    raw = JSON.parse(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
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

interface Watch {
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
  private seq = Date.now();
  /** Finished editing requests: an edit to a page nobody watched yet makes a cursor stale too. */
  edits = 0;
  /** Editing requests running now, jobs the edit queue released included: no cursor meanwhile. */
  running = 0;

  /** The page's version, or undefined when it is not watched. */
  current(pageId: string): number | undefined {
    return this.watched.get(pageId)?.version;
  }

  /** Starts (or keeps) watching a page. */
  watch(page: PageNode): Watch {
    let entry = this.watched.get(page.id);
    if (!entry) {
      const added = { version: ++this.seq, stop: () => {}, readers: 0, kept: false };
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
    this.watched.delete(page.id);
    this.watched.set(page.id, entry);
    if (this.watched.size > MAX_WATCHED_PAGES) this.unwatch([...this.watched.keys()][0]);
    return entry;
  }

  private unwatch(pageId: string): void {
    const entry = this.watched.get(pageId);
    this.watched.delete(pageId);
    try {
      entry?.stop();
    } catch {
      // Already gone with its page.
    }
  }

  /**
   * Runs a first read with its page watched from before the walk, so a change during it is heard.
   * The page stays watched once any read handed out a cursor for it.
   */
  async whileReading<T extends object>(
    page: PageNode | null,
    read: (version?: number) => Promise<T>
  ): Promise<T> {
    if (!page) return read();
    const entry = this.watch(page);
    entry.readers++;
    try {
      const answer = await read(entry.version);
      entry.kept ||= "cursor" in answer;
      return answer;
    } finally {
      entry.readers--;
      const unused = entry.readers === 0 && !entry.kept;
      if (unused && this.watched.get(page.id) === entry) this.unwatch(page.id);
    }
  }

  /** An editing request starts, and may change any page from now on (1), or finishes (-1). */
  edited(by: 1 | -1): void {
    this.running = Math.max(0, this.running + by);
    if (by < 0) this.edits++;
    for (const entry of this.watched.values()) entry.version = ++this.seq;
  }
}

/** One entry of a part: a whole serialized subtree, or a split node whose children follow. */
interface PagedItem {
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

/** `,"split":true` on a split item. */
const SPLIT_CHARS = 13;

/**
 * Walks from `from` (a cursor's path; empty for the start) in document order, adding whole
 * subtrees until the next one would pass the limit. Each is serialized under a whole part's
 * budget, not the room left, and abandoned once it passes it. One that fits a part but not the
 * room left starts the next part; one larger than a part is split: its shell goes out and the
 * walk descends. A leaf larger than a part goes out alone.
 */
async function walkPages(
  root: ReadNode,
  from: readonly number[],
  options: SerializeOptions,
  limit: number
): Promise<{ items: PagedItem[]; next?: number[] }> {
  const items: PagedItem[] = [];
  let used = 0;
  let next: number[] | undefined;

  /** The children the serializer would visit: none below the depth limit. */
  const childrenOf = (node: ReadNode, depth: number): readonly SceneNode[] | undefined =>
    "children" in node && depth < (options.maxDepth ?? Infinity)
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
    const full = () => {
      next = path;
      return false;
    };
    const add = (chars: number, item: Pick<PagedItem, "node" | "split">) => {
      // Nothing is cut short in an empty part: what fits no part goes out alone.
      if (used > 0 && used + overhead + chars > limit) return full();
      items.push({ parentId, index, ...item });
      used += overhead + chars;
      return true;
    };
    if (used > 0 && used + overhead >= limit) return full();
    const budget = new ReadBudget(limit - overhead);
    try {
      const whole = await serializeNode(node, { ...options, budget }, depth);
      return add(budget.spent, { node: whole });
    } catch (error) {
      if (!(error instanceof OverBudget)) throw error;
    }
    if (!childrenOf(node, depth)) {
      if (used > 0) return full();
      const alone = await serializeNode(node, options, depth);
      return add(JSON.stringify(alone).length, { node: alone });
    }
    const shell = await serializeShell(node, options, depth);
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

  await (from.length === 0 ? emit(root, [], null, 0) : emitChildren(root, [], from));
  return { items, next };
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

/** The first read of `root`: `{ whole }` when it fits the limit, else a first part and a cursor. */
export function readFromStart(
  tool: PagedTool,
  root: ReadNode,
  options: SerializeOptions,
  versions: ReadVersions,
  limit: number = READ_PAGE_CHARS
): Promise<{ whole: SerializedNode } | PagedRead> {
  const page = pageOf(root);
  const { edits } = versions;
  return versions.whileReading(page, async (version) => {
    const { items, next } = await walkPages(root, [], options, limit);
    if (!next && items.length === 1 && !items[0].split) return { whole: items[0].node };
    if (!next) return paged(tool, root.id, items);
    if (versions.running > 0) return paged(tool, root.id, items, undefined, true);
    // A change during the walk would join this part to the next with a layer twice or missing.
    if ((page && versions.current(page.id)) != version || versions.edits !== edits) {
      fail(
        `The page changed while this read ran, so no cursor was handed out (the next part could repeat a layer and miss another). Call ${tool} again without a cursor to read from the start.`
      );
    }
    const { maxDepth } = options;
    // Held to what the decoder accepts.
    const depth = maxDepth && Math.min(maxDepth, Number.MAX_SAFE_INTEGER);
    const cursor = encodeCursor({ rootId: root.id, path: next, version: version ?? 0, depth });
    return paged(tool, root.id, items, cursor);
  });
}

/**
 * The part a cursor asks for. The cursor is checked before any reading (well-formed, for this
 * tool, the document unchanged), and a change during the walk refuses it too.
 */
export async function continueRead(
  tool: PagedTool,
  value: unknown,
  optionsFor: (root: ReadNode, maxDepth?: number) => SerializeOptions,
  versions: ReadVersions,
  limit: number = READ_PAGE_CHARS
): Promise<PagedRead> {
  const cursor = decodeCursor(value);
  const owner: PagedTool = cursor.depth === undefined ? "get_document" : "get_design_context";
  if (owner !== tool) {
    fail(
      `Cursor refused: it belongs to ${owner}. Pass it to ${owner}, or omit it to read from the start.`
    );
  }
  const root = (await figma.getNodeByIdAsync(cursor.rootId).catch(() => null)) as ReadNode | null;
  const page = root && !root.removed ? pageOf(root) : null;
  const unchanged = () => page && versions.current(page.id) === cursor.version;
  if (!root || !page || !unchanged()) return fail(CURSOR_STALE);
  await page.loadAsync();
  const options = optionsFor(root, cursor.depth);
  const { items, next } = await walkPages(root, cursor.path, options, limit);
  if (versions.running > 0) return paged(tool, root.id, items, undefined, true);
  if (!unchanged()) fail(CURSOR_STALE);
  versions.watch(page);
  return paged(tool, root.id, items, next && encodeCursor({ ...cursor, path: next }));
}
