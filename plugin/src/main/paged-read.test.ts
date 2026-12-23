import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  MAX_CURSOR_CHARS,
  MAX_CURSOR_PATH,
  READ_PAGE_CHARS,
  ReadVersions,
  continueRead,
  decodeCursor,
  encodeCursor,
  readFromStart,
  type PagedRead,
  type PagedTool,
} from "./paged-read";
import { ReadBudget, serializeNode, type SerializedNode } from "./serializer";

type Any = any;

const byId = new Map<string, Any>();
const api: Any = {
  getStyleByIdAsync: async () => null,
  getNodeByIdAsync: async (id: string) => byId.get(id) ?? null,
  base64Encode: (bytes: Uint8Array) => Buffer.from(bytes).toString("base64"),
  base64Decode: (text: string) => new Uint8Array(Buffer.from(text, "base64")),
};
const realFigma = (globalThis as Any).figma;
beforeEach(() => void ((globalThis as Any).figma = { ...api }));
afterEach(() => {
  (globalThis as Any).figma = realFigma;
  byId.clear();
});

const node = (id: string, fields: object = {}): Any => {
  const made: Any = { id, name: `Node ${id}`, type: "RECTANGLE", visible: true, opacity: 1 };
  Object.assign(made, { x: 0, y: 0, width: 10, height: 10 }, fields);
  for (const child of made.children ?? []) child.parent = made;
  byId.set(id, made);
  return made;
};
const frame = (id: string, children: Any[]) => node(id, { type: "FRAME", children });
const many = (count: number, make: (i: number) => Any) =>
  Array.from({ length: count }, (_, i) => make(i));

/** A page whose nodechange the test fires with `change()`. */
const page = (children: Any[], id = "0:1") => {
  const handlers = new Set<() => void>();
  return node(id, {
    type: "PAGE",
    children,
    handlers,
    loadAsync: async () => {},
    on: (_: string, handler: () => void) => handlers.add(handler),
    off: (_: string, handler: () => void) => handlers.delete(handler),
    change: () => handlers.forEach((handler) => handler()),
  });
};

/** A page of 50 frames, each with 10 groups of 9 rectangles: 5,051 nodes. */
const bigPage = (id = "0:1") =>
  page(
    many(50, (f) =>
      frame(
        `${id}/${f}`,
        many(10, (g) =>
          frame(
            `${id}/${f}.${g}`,
            many(9, (r) => node(`${id}/${f}.${g}.${r}`))
          )
        )
      )
    ),
    id
  );

const count = (root: Any): number =>
  1 + (root.children ?? []).reduce((sum: number, child: Any) => sum + count(child), 0);
const full = async (root: Any, maxDepth?: number) =>
  JSON.stringify(await serializeNode(root, { maxDepth }));

/** One file: its page versions, and reads whose first checkpoint runs `during`. */
const open = (tool: PagedTool = "get_document") => {
  const versions = new ReadVersions();
  const once = (during?: () => void) => () => {
    during?.();
    during = undefined;
  };
  const first = (root: Any, o: { maxDepth?: number; limit?: number; during?: () => void } = {}) =>
    readFromStart(
      tool,
      root,
      { maxDepth: o.maxDepth, onNode: once(o.during) },
      versions,
      o.limit
    ) as Promise<PagedRead>;
  const next = (cursor: unknown, limit?: number, during?: () => void) =>
    continueRead(
      tool,
      cursor,
      (_, maxDepth) => ({ maxDepth, onNode: once(during) }),
      versions,
      limit
    );
  /** Every part of a read, first to last. */
  const all = async (root: Any, limit?: number, maxDepth?: number) => {
    const parts = [await first(root, { limit, maxDepth })];
    while (parts.at(-1)!.cursor && parts.length < 500) {
      parts.push(await next(parts.at(-1)!.cursor, limit));
    }
    return parts;
  };
  return { versions, first, next, all };
};

/** The tree the parts describe: each item put at children[index] of its parent, as the note says. */
const rebuild = (parts: PagedRead[]): string => {
  const seen = new Map<string, SerializedNode>();
  const register = (item: SerializedNode) => {
    seen.set(item.id, item);
    item.children?.forEach(register);
  };
  const items = parts.flatMap((part) => part.nodes);
  for (const item of items) {
    if (item.parentId !== null) seen.get(item.parentId)!.children![item.index] = item.node;
    register(item.node);
  }
  return JSON.stringify(items[0].node);
};

const STALE = /Cursor refused: the document changed since this cursor; read again from the start/;
const CHANGED = (tool: string) =>
  `The page changed while this read ran, so no cursor was handed out (the next part could repeat a layer and miss another). Call ${tool} again without a cursor`;

test("parts stay within the budget, end on whole layers and rebuild the full read", async () => {
  const root = bigPage();
  const whole = await full(root);
  const parts = await open().all(root);
  expect(parts.length).toBeGreaterThan(2);
  const ids: string[] = [];
  for (const part of parts) {
    expect(part).toMatchObject({ paged: true, rootId: "0:1" });
    expect(JSON.stringify(part.nodes).length).toBeLessThan(READ_PAGE_CHARS + 200);
    for (const item of part.nodes) {
      ids.push(item.node.id);
      if (item.split) expect(item.node.children).toEqual([]);
      else expect(JSON.stringify(item.node)).toBe(await full(byId.get(item.node.id)));
    }
  }
  expect(new Set(ids).size).toBe(ids.length);
  expect(parts[0].note).toMatch(/with this reply's cursor/);
  expect(parts.at(-1)!.note).toMatch(/^Last part/);
  expect(rebuild(parts)).toBe(whole);
});

test("a depth-limited read rebuilds to the same depth-limited tree", async () => {
  const root = bigPage();
  const parts = await open("get_design_context").all(root, 4000, 2);
  expect(parts.length).toBeGreaterThan(1);
  expect(rebuild(parts)).toBe(await full(root, 2));
});

test("a budgeted walk measures the exact length, changes nothing, and stops near its budget", async () => {
  const root = bigPage();
  const budget = new ReadBudget(Infinity);
  const whole = await full(root);
  expect(JSON.stringify(await serializeNode(root, { budget }))).toBe(whole);
  expect(budget.spent).toBe(whole.length);

  // Ten times the page: the first part visits a fraction of it, 4 checkpoints a node.
  const huge = page(
    many(10, (i) => frame(`h${i}`, bigPage(`p${i}`).children)),
    "0:2"
  );
  let visits = 0;
  const first = await readFromStart(
    "get_document",
    huge,
    { onNode: () => void visits++ },
    open().versions
  );
  expect(first).toHaveProperty("cursor");
  expect(visits / 4).toBeLessThan(count(huge) / 5);
});

test("a read of exactly the budget is whole and leaves nothing watched; one more is paged", async () => {
  const named = (length: number) => page([node("1:1", { name: "n".repeat(length) })]);
  const base = (await full(named(0))).length;
  const exact = named(READ_PAGE_CHARS - base);
  const whole = JSON.parse(await full(exact));
  expect(await open().first(exact)).toEqual({ whole } as Any);
  expect(exact.handlers.size).toBe(0);
  const over = await open().first(named(READ_PAGE_CHARS - base + 1));
  expect(over.nodes[0]).toMatchObject({ parentId: null, split: true });
});

test("a subtree over the budget is split; a leaf over it goes alone in its part", async () => {
  const root = page([
    frame(
      "1:1",
      many(200, (i) => node(`2:${i}`))
    ),
  ]);
  const parts = await open().all(root, 40 * (await full(byId.get("2:0"))).length);
  const [page0, frame0, leaf] = parts[0].nodes;
  expect(page0).toMatchObject({ parentId: null, index: 0, split: true });
  expect(frame0).toMatchObject({ parentId: "0:1", index: 0, split: true, node: { id: "1:1" } });
  expect(leaf).toMatchObject({ parentId: "1:1", index: 0 });
  for (const item of [leaf, ...parts.slice(1).flatMap((part) => part.nodes)]) {
    expect(item.parentId).toBe("1:1");
    expect(item).not.toHaveProperty("split");
  }
  expect(rebuild(parts)).toBe(await full(root));

  const huge = node("3:2", { name: "x".repeat(5000) });
  const mixed = page([node("3:1"), huge, node("3:3")]);
  const cut = await open().all(mixed, 1000);
  expect(cut.map((part) => part.nodes.map((item) => item.node.id))).toContainEqual(["3:2"]);
  expect(rebuild(cut)).toBe(await full(mixed));
});

test("a tree 300 levels deep reads to the end, through cursors over 270 levels deep", async () => {
  let chain = node("leaf");
  for (let level = 300; level > 0; level--) {
    chain = frame(`5:${level}`, [node(`6:${level}`), chain]);
  }
  const root = page([chain]);
  const parts = await open().all(root, 6000);
  const depths = parts.map(({ cursor }) => (cursor ? decodeCursor(cursor).path.length : 0));
  expect(Math.max(...depths)).toBeGreaterThan(270);
  expect(rebuild(parts)).toBe(await full(root));
});

test("cursors go stale on an edit on the page, by the relay, a deleted root and a restart", async () => {
  const root = bigPage();
  const spoil: Record<string, (file: ReturnType<typeof open>) => unknown> = {
    "edit in Figma": () => root.change(),
    "relay edit": ({ versions }) => (versions.edited(1), versions.edited(-1)),
    "removed root": () => (root.removed = true),
    "missing root": () => byId.delete("0:1"),
    "page that will not load": () => (root.loadAsync = () => Promise.reject(new Error("offline"))),
  };
  for (const [name, change] of Object.entries(spoil)) {
    const file = open();
    const { cursor } = await file.first(root);
    expect((await file.next(cursor)).nodes.length).toBeGreaterThan(0);
    change(file);
    await expect(file.next(cursor), name).rejects.toThrow(STALE);
    Object.assign(root, { removed: false, loadAsync: async () => {} });
    byId.set("0:1", root);
  }
  const { cursor } = await open().first(root);
  await Bun.sleep(5);
  const restarted = open();
  restarted.versions.watch(root);
  await expect(restarted.next(cursor)).rejects.toThrow(STALE);
});

test("a malformed or hostile cursor is refused, and so is the other tool's", async () => {
  const good = { rootId: "0:1", path: [1], version: 1 };
  const file = open();
  const bad = [
    ...["not base64!", "", "e30=", btoa("not json"), 42, "A".repeat(MAX_CURSOR_CHARS + 4)],
    ...[
      { rootId: "" },
      { path: [-1] },
      { path: [1.5] },
      { path: "1" },
      { path: Array(MAX_CURSOR_PATH + 1).fill(0) },
      { version: "1001" },
      { depth: -1 },
    ].map((fields) => btoa(JSON.stringify({ ...good, ...fields }))),
  ];
  for (const cursor of bad) {
    await expect(file.next(cursor)).rejects.toThrow(
      /Cursor refused: .*omit it to read from the start/
    );
  }
  const { cursor } = await file.first(bigPage());
  await expect(open("get_design_context").next(cursor)).rejects.toThrow(
    /it belongs to get_document\./
  );
});

test("cursors round-trip; none is handed out that the decoder would refuse", async () => {
  const cursor = { rootId: "I1:2;3:4", path: [0, 12, 3], version: 1717, depth: 2 };
  expect(encodeCursor(cursor)).toMatch(/^[A-Za-z0-9+/]+=*$/);
  expect(decodeCursor(` ${encodeCursor(cursor)}\n`)).toEqual(cursor);
  const path = Array(MAX_CURSOR_PATH + 1).fill(0);
  expect(() => encodeCursor({ ...cursor, path })).toThrow(/Read the deep layers by their own id/);
  // A depth past the largest safe whole number is held to it.
  const file = open("get_design_context");
  const first = await file.first(bigPage(), { maxDepth: 1e16 });
  expect(decodeCursor(first.cursor).depth).toBe(Number.MAX_SAFE_INTEGER);
  expect((await file.next(first.cursor)).nodes.length).toBeGreaterThan(0);
});

test("only the 16 most recently read pages stay watched", () => {
  const { versions } = open();
  const pages = many(17, (i) => page([], `w${i}`));
  pages.slice(0, 16).forEach((each) => versions.watch(each));
  versions.watch(pages[0]);
  versions.watch(pages[16]);
  expect(pages.filter((each) => each.handlers.size === 0)).toEqual([pages[1]]);
  expect(versions.current("w1")).toBeUndefined();
  expect(versions.current("w0")).toBeDefined();
});

test("a change while a read walks refuses it, and the next read pages normally", async () => {
  const root = bigPage();
  const reorder = () => {
    root.children.push(root.children.shift());
    root.change();
  };
  const file = open("get_design_context");
  await expect(file.first(root, { during: reorder })).rejects.toThrow(
    CHANGED("get_design_context")
  );
  const edit = () => file.versions.edited(-1);
  await expect(file.first(root, { during: edit })).rejects.toThrow(CHANGED("get_design_context"));
  expect(root.handlers.size).toBe(0);
  const { cursor } = await file.first(root, { maxDepth: 5 });
  await expect(file.next(cursor, undefined, reorder)).rejects.toThrow(STALE);
});

test("a page that can't be watched still has versions: relay edits retire its cursors", async () => {
  const root = bigPage();
  root.on = () => {
    throw new Error("nodechange is not supported here");
  };
  const file = open();
  const second = await file.next((await file.first(root)).cursor);
  file.versions.edited(-1);
  await expect(file.next(second.cursor)).rejects.toThrow(STALE);
});

test("a part read while any edit runs has no cursor and says to read again", async () => {
  const root = bigPage();
  const file = open();
  const during = async (part: Promise<PagedRead>) => {
    const { cursor, editRunning, note, nodes } = await part;
    expect({ cursor, editRunning }).toEqual({ cursor: undefined, editRunning: true });
    expect(note).toMatch(/An edit was running.*get_document again without a cursor/);
    expect(nodes.length).toBeGreaterThan(0);
  };
  // One editing request, and a job the queue released while it still runs.
  file.versions.edited(1);
  file.versions.edited(1);
  file.versions.edited(-1);
  await during(file.first(root));
  file.versions.edited(-1);
  const { cursor, editRunning } = await file.first(root);
  expect(cursor).toBeDefined();
  expect(editRunning).toBeUndefined();
  await during(file.next(cursor, undefined, () => file.versions.edited(1)));
  // An extra finish never takes the count below zero.
  file.versions.edited(-1);
  file.versions.edited(-1);
  expect(file.versions.running).toBe(0);
});

test("a small tree is read fully in parallel", async () => {
  const pending: (() => void)[] = [];
  (globalThis as Any).figma.getStyleByIdAsync = () =>
    new Promise((resolve) => pending.push(() => resolve({ name: "style" })));
  const read = open().first(page(many(300, (i) => node(`1:${i}`, { fillStyleId: `S:${i}` }))));
  await Bun.sleep(20);
  expect(pending).toHaveLength(300);
  pending.forEach((resolve) => resolve());
  expect(await read).toHaveProperty("whole");
});
