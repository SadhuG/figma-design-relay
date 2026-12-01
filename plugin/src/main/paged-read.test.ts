import { beforeAll, describe, expect, test } from "bun:test";
import type { SerializedNode } from "./serializer";

// The synthetic nodes reference no styles or variables, so these lookups only guard against a
// serializer that reaches for them anyway.
beforeAll(() => {
  (globalThis as Record<string, unknown>).figma = {
    getStyleByIdAsync: async () => null,
    variables: {
      getVariableByIdAsync: async () => null,
      getVariableCollectionByIdAsync: async () => null,
    },
  };
});

const { serializeNode, serializeShell } = await import("./serializer");
const {
  CURSOR_STALE,
  MAX_CURSOR_CHARS,
  MAX_CURSOR_PATH,
  PAGE_CHANGED_DURING_READ,
  ReadVersions,
  READ_PAGE_CHARS,
  continueRead,
  decodeCursor,
  encodeCursor,
  openCursor,
  readFromStart,
} = await import("./paged-read");
type PagedRead = import("./paged-read").PagedRead;
type PagedItem = import("./paged-read").PagedItem;

type FakeNode = {
  id: string;
  name: string;
  type: string;
  visible: boolean;
  opacity: number;
  x: number;
  y: number;
  width: number;
  height: number;
  children?: FakeNode[];
  removed?: boolean;
};

const rect = (id: string): FakeNode => ({
  id,
  name: `Rectangle ${id}`,
  type: "RECTANGLE",
  visible: true,
  opacity: 1,
  x: 0,
  y: 0,
  width: 10,
  height: 10,
});

const frame = (id: string, children: FakeNode[], type = "FRAME"): FakeNode => ({
  ...rect(id),
  name: `Frame ${id}`,
  type,
  children,
});

/** A page of 50 frames, each with 10 groups of 9 rectangles: 5,051 nodes. */
const bigPage = (): FakeNode =>
  frame(
    "0:1",
    Array.from({ length: 50 }, (_, f) =>
      frame(
        `1:${f}`,
        Array.from({ length: 10 }, (_, g) =>
          frame(
            `2:${f}:${g}`,
            Array.from({ length: 9 }, (_, r) => rect(`3:${f}:${g}:${r}`)),
            "GROUP"
          )
        )
      )
    ),
    "PAGE"
  );

const countAll = (node: FakeNode): number =>
  1 + (node.children ?? []).reduce((sum, child) => sum + countAll(child), 0);

/** A page that can be watched, with a hook to fire its nodechange. */
const watchable = (id: string) => {
  const handlers = new Set<() => void>();
  return {
    id,
    on: (_type: "nodechange", handler: () => void) => handlers.add(handler),
    off: (_type: "nodechange", handler: () => void) => handlers.delete(handler),
    change: () => handlers.forEach((handler) => handler()),
    handlers,
  };
};

const setup = (root: FakeNode, maxDepth?: number) => {
  const page = watchable(root.id);
  const byId = new Map<string, FakeNode>();
  const index = (node: FakeNode) => {
    byId.set(node.id, node);
    for (const child of node.children ?? []) index(child);
  };
  index(root);
  const versions = new ReadVersions(1000);
  const read = {
    serialize: (node: FakeNode, at: { depth: number; maxDepth?: number; budget?: any }) =>
      serializeNode(
        node as unknown as SceneNode,
        { maxDepth: at.maxDepth, budget: at.budget },
        at.depth
      ),
    shell: (node: FakeNode, at: { depth: number; maxDepth?: number }) =>
      serializeShell(node as unknown as SceneNode, { maxDepth: at.maxDepth }, at.depth),
  };
  const cursors = {
    versions,
    pageOf: () => page,
    resolve: async (id: string) => byId.get(id) ?? null,
  };
  return { page, byId, versions, read, cursors, maxDepth };
};

type Setup = ReturnType<typeof setup>;

const next = async (env: Setup, tool: "get_document" | "get_design_context", cursor: string) => {
  const opened = await openCursor(tool, cursor, env.cursors);
  return continueRead(opened, env.read, env.cursors);
};

/** Every part of a read, first to last. */
const readAll = async (
  env: Setup,
  root: FakeNode,
  budget = READ_PAGE_CHARS,
  tool: "get_document" | "get_design_context" = "get_document"
): Promise<PagedRead[]> => {
  const first = await readFromStart(tool, root, env.maxDepth, env.read, env.cursors, budget);
  if ("whole" in first) throw new Error("expected a paged read");
  const parts = [first];
  while (parts.at(-1)!.cursor) {
    const opened = await openCursor(tool, parts.at(-1)!.cursor, env.cursors);
    parts.push(await continueRead(opened, env.read, env.cursors, budget));
    if (parts.length > 500) throw new Error("the read never ends");
  }
  return parts;
};

/** Puts each item at children[index] of its parent, as the note tells an agent to. */
const rebuild = (parts: PagedRead[]): SerializedNode => {
  const byId = new Map<string, SerializedNode>();
  let root: SerializedNode | undefined;
  const items: PagedItem[] = parts.flatMap((part) => part.nodes);
  const register = (node: SerializedNode) => {
    byId.set(node.id, node);
    for (const child of node.children ?? []) register(child);
  };
  for (const item of items) {
    if (item.parentId === null) root = item.node;
    else byId.get(item.parentId)!.children![item.index] = item.node;
    register(item.node);
  }
  return root!;
};

describe("paged reads", () => {
  test("the synthetic tree has about 5,000 nodes", () => {
    expect(countAll(bigPage())).toBe(5051);
  });

  test("pages end on whole nodes", async () => {
    const root = bigPage();
    const env = setup(root);
    const parts = await readAll(env, root);
    expect(parts.length).toBeGreaterThan(2);
    for (const part of parts) {
      expect(part.paged).toBe(true);
      expect(part.rootId).toBe("0:1");
      // A part stops at the budget unless one item alone is over it.
      if (part.nodes.length > 1)
        expect(JSON.stringify(part.nodes).length).toBeLessThan(READ_PAGE_CHARS + 200);
      for (const item of part.nodes) {
        const original = env.byId.get(item.node.id)!;
        if (item.split) {
          expect(item.node.children).toEqual([]);
        } else {
          // A whole subtree: identical to serializing that node on its own.
          const alone = await serializeNode(original as unknown as SceneNode, {}, 0);
          expect(JSON.stringify(item.node)).toBe(JSON.stringify(alone));
        }
      }
    }
    expect(parts.at(-1)!.cursor).toBeUndefined();
    expect(parts.at(-1)!.note).toMatch(/last part/i);
    expect(parts[0].note).toContain("cursor");
  });

  test("pages concatenate to the full read", async () => {
    const root = bigPage();
    const env = setup(root);
    const parts = await readAll(env, root);
    const full = await serializeNode(root as unknown as PageNode);
    const rebuilt = rebuild(parts);
    expect(rebuilt).toEqual(full);
    expect(JSON.stringify(rebuilt)).toBe(JSON.stringify(full));
    // No node is sent twice.
    const ids = parts.flatMap((part) => part.nodes.map((item) => item.node.id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("a depth-limited read pages and rebuilds to the same depth-limited tree", async () => {
    const root = bigPage();
    const env = setup(root, 2);
    const parts = await readAll(env, root, 4000, "get_design_context");
    expect(parts.length).toBeGreaterThan(1);
    const full = await serializeNode(root as unknown as PageNode, { maxDepth: 2 });
    expect(JSON.stringify(rebuild(parts))).toBe(JSON.stringify(full));
  });

  test("a budgeted walk measures the exact serialized length and changes nothing", async () => {
    const root = bigPage();
    const budget = { spent: 0, limit: Number.MAX_SAFE_INTEGER };
    const budgeted = await serializeNode(root as unknown as PageNode, { budget });
    const plain = await serializeNode(root as unknown as PageNode);
    expect(JSON.stringify(budgeted)).toBe(JSON.stringify(plain));
    expect(budget.spent).toBe(JSON.stringify(plain).length);
  });

  test("the first part stops walking near the budget instead of serializing the page", async () => {
    // Ten times the synthetic page: about 50,000 nodes.
    const root = frame(
      "0:1",
      Array.from({ length: 10 }, (_, i) => ({ ...bigPage(), id: `p:${i}`, type: "FRAME" })),
      "PAGE"
    );
    let visits = 0;
    const env = setup(root);
    const counted = {
      serialize: (node: FakeNode, at: { depth: number; maxDepth?: number; budget?: any }) =>
        serializeNode(
          node as unknown as SceneNode,
          { budget: at.budget, onNode: () => void visits++ },
          at.depth
        ),
      shell: env.read.shell,
    };
    const first = await readFromStart("get_document", root, undefined, counted, env.cursors);
    expect("whole" in first).toBe(false);
    // Each node passes 4 checkpoints; the page has about 50,000 nodes.
    expect(visits / 4).toBeLessThan(countAll(root) / 5);
  });

  test("an under-budget read is unchanged", async () => {
    const root = frame("0:1", [frame("1:1", [rect("2:1"), rect("2:2")]), rect("1:2")], "PAGE");
    const env = setup(root);
    const first = await readFromStart("get_document", root, undefined, env.read, env.cursors);
    const full = await serializeNode(root as unknown as PageNode);
    expect("whole" in first).toBe(true);
    expect(JSON.stringify((first as { whole: SerializedNode }).whole)).toBe(JSON.stringify(full));
    // Nothing was watched: no cursor was handed out.
    expect(env.page.handlers.size).toBe(0);
  });

  test("a subtree larger than the budget is split by descending", async () => {
    // One frame holding 200 rectangles, inside a page: the frame alone is over the budget.
    const big = frame(
      "1:1",
      Array.from({ length: 200 }, (_, i) => rect(`2:${i}`))
    );
    const root = frame("0:1", [big], "PAGE");
    const env = setup(root);
    const one = JSON.stringify(await serializeNode(rect("2:0") as unknown as SceneNode)).length;
    const budget = one * 40;
    const parts = await readAll(env, root, budget);
    const first = parts[0].nodes;
    expect(first[0]).toMatchObject({ parentId: null, index: 0, split: true });
    expect(first[1]).toMatchObject({ parentId: "0:1", index: 0, split: true });
    expect(first[1].node.id).toBe("1:1");
    expect(first[2]).toMatchObject({ parentId: "1:1", index: 0 });
    expect(first[2].split).toBeUndefined();
    // Later parts carry only the frame's children, each a whole node.
    for (const part of parts.slice(1)) {
      for (const item of part.nodes) {
        expect(item.parentId).toBe("1:1");
        expect(item.split).toBeUndefined();
      }
    }
    const full = await serializeNode(root as unknown as PageNode);
    expect(JSON.stringify(rebuild(parts))).toBe(JSON.stringify(full));
  });

  test("a leaf larger than the budget goes alone on its part", async () => {
    const huge = { ...rect("1:2"), name: "x".repeat(5000) };
    const root = frame("0:1", [rect("1:1"), huge, rect("1:3")], "PAGE");
    const env = setup(root);
    const parts = await readAll(env, root, 1000);
    const alone = parts.find((part) => part.nodes.some((item) => item.node.id === "1:2"))!;
    expect(alone.nodes).toHaveLength(1);
    const full = await serializeNode(root as unknown as PageNode);
    expect(JSON.stringify(rebuild(parts))).toBe(JSON.stringify(full));
  });

  test("stale cursor says the document changed", async () => {
    const root = bigPage();
    const env = setup(root);
    const first = await readFromStart("get_document", root, undefined, env.read, env.cursors);
    const cursor = (first as PagedRead).cursor!;
    // The page is watched once a cursor exists; a user's edit there fires nodechange.
    expect(env.page.handlers.size).toBe(1);
    env.page.change();
    await expect(next(env, "get_document", cursor)).rejects.toThrow(CURSOR_STALE);
  });

  test("a finished editing request makes an old cursor stale", async () => {
    const root = bigPage();
    const env = setup(root);
    const first = (await readFromStart(
      "get_document",
      root,
      undefined,
      env.read,
      env.cursors
    )) as PagedRead;
    env.versions.editFinished();
    await expect(next(env, "get_document", first.cursor!)).rejects.toThrow(CURSOR_STALE);
  });

  test("a deleted root makes the cursor stale", async () => {
    const root = bigPage();
    const env = setup(root);
    const first = (await readFromStart(
      "get_document",
      root,
      undefined,
      env.read,
      env.cursors
    )) as PagedRead;
    root.removed = true;
    await expect(next(env, "get_document", first.cursor!)).rejects.toThrow(CURSOR_STALE);
    root.removed = false;
    env.byId.delete("0:1");
    await expect(next(env, "get_document", first.cursor!)).rejects.toThrow(CURSOR_STALE);
  });

  test("a cursor from before a plugin restart is stale", async () => {
    const root = bigPage();
    const env = setup(root);
    const first = (await readFromStart(
      "get_document",
      root,
      undefined,
      env.read,
      env.cursors
    )) as PagedRead;
    const restarted = { ...env.cursors, versions: new ReadVersions(5000) };
    await expect(openCursor("get_document", first.cursor!, restarted)).rejects.toThrow(
      CURSOR_STALE
    );
  });

  test("a malformed cursor is refused", async () => {
    const root = bigPage();
    const env = setup(root);
    for (const bad of [
      "not base64!",
      "e30=", // {}
      encodeCursor({ rootId: "", path: [1], version: 1 }),
      btoa(JSON.stringify({ rootId: "0:1", path: [-1], version: 1 })),
      btoa(JSON.stringify({ rootId: "0:1", path: [1.5], version: 1 })),
      btoa("not json"),
      42,
      // Hostile: a path deeper than any tree, a string version, a negative depth, a huge text.
      btoa(JSON.stringify({ rootId: "0:1", path: Array(MAX_CURSOR_PATH + 1).fill(0), version: 1 })),
      btoa(JSON.stringify({ rootId: "0:1", path: [1], version: "1001" })),
      btoa(JSON.stringify({ rootId: "0:1", path: [1], version: 1, depth: -1 })),
      "A".repeat(MAX_CURSOR_CHARS + 4),
    ]) {
      await expect(openCursor("get_document", bad, env.cursors)).rejects.toThrow(
        /Cursor refused: .*omit it to read from the start/
      );
    }
  });

  test("a tree 300 levels deep pages to the end: every cursor the encoder hands out decodes", async () => {
    // Each level holds a rectangle and the next level, so a part can stop far down the chain.
    let chain: FakeNode = rect("9:leaf");
    for (let level = 300; level > 0; level--) {
      chain = frame(`5:${level}`, [rect(`6:${level}`), chain]);
    }
    const root = frame("0:1", [chain], "PAGE");
    const env = setup(root);
    const parts = await readAll(env, root, 6_000);
    expect(parts.length).toBeGreaterThan(2);
    // A cursor at least 270 levels deep came out and was accepted on the way back in.
    const depths = parts
      .filter((part) => part.cursor)
      .map((part) => decodeCursor(part.cursor!).path.length);
    expect(Math.max(...depths)).toBeGreaterThan(270);
    const seen = new Set<string>();
    const visit = (node: SerializedNode) => {
      seen.add(node.id);
      for (const child of node.children ?? []) visit(child as SerializedNode);
    };
    for (const part of parts) for (const item of part.nodes) visit(item.node as SerializedNode);
    expect(seen.size).toBe(countAll(root));
  });

  test("a depth past the largest safe whole number still gives a cursor that reads on", async () => {
    const root = bigPage();
    const env = setup(root, 1e16);
    const first = (await readFromStart(
      "get_design_context",
      root,
      1e16,
      env.read,
      env.cursors
    )) as PagedRead;
    expect(first.cursor).toBeDefined();
    expect(decodeCursor(first.cursor!).depth).toBe(Number.MAX_SAFE_INTEGER);
    const opened = await openCursor("get_design_context", first.cursor!, env.cursors);
    const second = await continueRead(opened, env.read, env.cursors);
    expect(second.nodes.length).toBeGreaterThan(0);
  });

  test("a cursor deeper than any cursor can hold is refused with what to do, not handed out", () => {
    expect(() =>
      encodeCursor({ rootId: "0:1", path: Array(MAX_CURSOR_PATH + 1).fill(0), version: 1 })
    ).toThrow(/nodeId/);
  });

  test("a cursor from the other tool is refused, naming the tool it belongs to", async () => {
    const root = bigPage();
    const env = setup(root);
    const first = (await readFromStart(
      "get_document",
      root,
      undefined,
      env.read,
      env.cursors
    )) as PagedRead;
    await expect(openCursor("get_design_context", first.cursor!, env.cursors)).rejects.toThrow(
      /get_document/
    );
  });

  test("the source spells U+FFFF as an escape, never as an invisible character", async () => {
    const source = await Bun.file(new URL("./paged-read.ts", import.meta.url)).text();
    expect(source).not.toContain(String.fromCharCode(0xffff));
    // Characters up to U+FFFF are still escaped in a cursor.
    const cursor = { rootId: `a${String.fromCharCode(0xffff)}b`, path: [0], version: 1 };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  test("a cursor round-trips through its encoding", () => {
    const cursor = { rootId: "I1:2;3:4", path: [0, 12, 3], version: 1717, depth: 2 };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
    expect(encodeCursor(cursor)).toMatch(/^[A-Za-z0-9+/]+=*$/);
  });

  test("watching is bounded: the oldest page stops being watched", () => {
    const versions = new ReadVersions(1, 2);
    const [a, b, c] = ["a", "b", "c"].map(watchable);
    versions.watch(a);
    versions.watch(b);
    versions.watch(c);
    expect(a.handlers.size).toBe(0);
    expect(versions.current("a")).toBeUndefined();
    expect(b.handlers.size).toBe(1);
    expect(c.handlers.size).toBe(1);
  });
});

describe("paged reads: edges", () => {
  /** A page holding one rectangle whose name pads the whole read to `chars` characters. */
  const pageOf = async (chars: number) => {
    const probe = frame("0:1", [{ ...rect("1:1"), name: "" }], "PAGE");
    const base = JSON.stringify(await serializeNode(probe as unknown as PageNode)).length;
    return frame("0:1", [{ ...rect("1:1"), name: "n".repeat(chars - base) }], "PAGE");
  };

  test("a read of exactly 150,000 characters is whole; 150,001 is paged", async () => {
    const exact = await pageOf(READ_PAGE_CHARS);
    expect(JSON.stringify(await serializeNode(exact as unknown as PageNode)).length).toBe(
      READ_PAGE_CHARS
    );
    const env = setup(exact);
    const fits = await readFromStart("get_document", exact, undefined, env.read, env.cursors);
    expect("whole" in fits).toBe(true);

    const over = await pageOf(READ_PAGE_CHARS + 1);
    const env2 = setup(over);
    const paged = await readFromStart("get_document", over, undefined, env2.read, env2.cursors);
    expect("whole" in paged).toBe(false);
    expect((paged as PagedRead).nodes[0]).toMatchObject({ parentId: null, split: true });
  });

  test("a relay edit during the first walk hands out no cursor and says to restart", async () => {
    const root = bigPage();
    const env = setup(root);
    let edited = false;
    const editing = {
      ...env.read,
      serialize: async (node: FakeNode, at: { depth: number; maxDepth?: number; budget?: any }) => {
        if (!edited) {
          edited = true;
          env.versions.editFinished();
        }
        return env.read.serialize(node, at);
      },
    };
    await expect(
      readFromStart("get_document", root, undefined, editing, env.cursors)
    ).rejects.toThrow(PAGE_CHANGED_DURING_READ("get_document"));
  });

  test("a reorder during the first walk of an unwatched page hands out no cursor", async () => {
    // The page is watched before the walk starts, so a change made by a person while the first
    // part is serialized (nodechange) is heard, and no cursor that would join a layer twice and
    // drop another goes out.
    const root = bigPage();
    const env = setup(root);
    expect(env.versions.current(root.id)).toBeUndefined();
    let changed = false;
    const reordering = {
      ...env.read,
      serialize: async (node: FakeNode, at: { depth: number; maxDepth?: number; budget?: any }) => {
        if (!changed) {
          changed = true;
          const kids = root.children!;
          kids.push(kids.shift()!);
          env.page.change();
        }
        return env.read.serialize(node, at);
      },
    };
    const error = await readFromStart(
      "get_design_context",
      root,
      undefined,
      reordering,
      env.cursors
    ).catch((err: Error) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(PAGE_CHANGED_DURING_READ("get_design_context"));
    expect((error as Error).message).toMatch(/without a cursor/);
    // The next read from the start, with no change under it, pages normally.
    const again = (await readFromStart(
      "get_design_context",
      root,
      undefined,
      env.read,
      env.cursors
    )) as PagedRead;
    expect(again.cursor).toBeDefined();
  });

  test("a page whose on() throws is still versioned: relay edits retire its cursors", async () => {
    const root = bigPage();
    const env = setup(root);
    const deaf = {
      id: root.id,
      on: () => {
        throw new Error("nodechange is not supported here");
      },
      off: () => {},
    };
    const cursors = { ...env.cursors, pageOf: () => deaf };
    const first = (await readFromStart(
      "get_document",
      root,
      undefined,
      env.read,
      cursors
    )) as PagedRead;
    const opened = await openCursor("get_document", first.cursor!, cursors);
    const second = await continueRead(opened, env.read, cursors);
    expect(second.nodes.length).toBeGreaterThan(0);
    env.versions.editFinished();
    await expect(openCursor("get_document", second.cursor!, cursors)).rejects.toThrow(CURSOR_STALE);
  });

  test("a first part read while an edit runs hands out no cursor and says to read again", async () => {
    const root = bigPage();
    const env = setup(root);
    env.versions.editStarted();
    const during = (await readFromStart(
      "get_document",
      root,
      undefined,
      env.read,
      env.cursors
    )) as PagedRead;
    expect(during.paged).toBe(true);
    expect(during.nodes.length).toBeGreaterThan(0);
    expect(during.cursor).toBeUndefined();
    expect(during.editRunning).toBe(true);
    expect(during.note).toMatch(/edit was running/);
    expect(during.note).toMatch(/without a cursor/);
    env.versions.editFinished();
    const after = (await readFromStart(
      "get_document",
      root,
      undefined,
      env.read,
      env.cursors
    )) as PagedRead;
    expect(after.cursor).toBeDefined();
    expect(after.editRunning).toBeUndefined();
  });

  test("an edit that starts during a later part's walk: that part has no cursor", async () => {
    const root = bigPage();
    const env = setup(root);
    const first = (await readFromStart(
      "get_document",
      root,
      undefined,
      env.read,
      env.cursors
    )) as PagedRead;
    let started = false;
    const editing = {
      ...env.read,
      serialize: async (node: FakeNode, at: { depth: number; maxDepth?: number; budget?: any }) => {
        if (!started) {
          started = true;
          env.versions.editStarted();
        }
        return env.read.serialize(node, at);
      },
    };
    const opened = await openCursor("get_document", first.cursor!, env.cursors);
    const second = await continueRead(opened, editing, env.cursors);
    expect(second.cursor).toBeUndefined();
    expect(second.editRunning).toBe(true);
    expect(second.note).toMatch(/edit was running/);
  });

  test("every edit in flight counts: a cursor comes back only once all of them end", async () => {
    const root = bigPage();
    const env = setup(root);
    const read = () =>
      readFromStart("get_document", root, undefined, env.read, env.cursors) as Promise<PagedRead>;
    // One editing request, and a job the queue released while it still runs.
    env.versions.editStarted();
    env.versions.editStarted();
    env.versions.editFinished();
    expect((await read()).cursor).toBeUndefined();
    env.versions.editFinished();
    expect((await read()).cursor).toBeDefined();
    // An extra finish never takes the count below zero.
    env.versions.editFinished();
    expect(env.versions.running).toBe(0);
  });

  test("a small tree is serialized fully in parallel, as before paged reads", async () => {
    const figma = (globalThis as Record<string, any>).figma;
    const previous = figma.getStyleByIdAsync;
    const pending: (() => void)[] = [];
    let resolvedBeforeAllStarted = false;
    const children = 300;
    figma.getStyleByIdAsync = (id: string) =>
      new Promise((resolve) => pending.push(() => resolve({ name: `style ${id}` })));
    try {
      const root = frame(
        "0:1",
        Array.from({ length: children }, (_, i) => ({ ...rect(`1:${i}`), fillStyleId: `S:${i}` })),
        "PAGE"
      );
      const env = setup(root);
      const read = readFromStart("get_document", root, undefined, env.read, env.cursors);
      // Let every child that can start reach its style lookup.
      for (let i = 0; i < 20 && pending.length < children; i++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      if (pending.length < children) resolvedBeforeAllStarted = true;
      expect(pending.length).toBe(children);
      while (pending.length > 0) pending.shift()!();
      // Lookups resolved later (if any) are released as they appear.
      const drain = setInterval(() => {
        while (pending.length > 0) pending.shift()!();
      }, 0);
      const result = await read;
      clearInterval(drain);
      expect(resolvedBeforeAllStarted).toBe(false);
      expect("whole" in result).toBe(true);
    } finally {
      figma.getStyleByIdAsync = previous;
    }
  });
});
