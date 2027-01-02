import { describe, expect, test } from "bun:test";
import { layoutActions } from "./layout-actions";

type Fake = Record<string, any>;

const frame = (id: string, overrides: Fake = {}): Fake => ({
  id,
  name: id,
  type: "FRAME",
  layoutMode: "NONE",
  children: [],
  ...overrides,
});

/** A child of `parent` at [x, y, width, height]. */
const child = (parent: Fake, id: string, [x, y, width, height]: number[], extra: Fake = {}) => {
  const node: Fake = { id, name: id, type: "RECTANGLE", x, y, width, height, rotation: 0, parent };
  node.removed = false;
  node.remove = () => {
    node.removed = true;
    node.parent.children = node.parent.children.filter((c: Fake) => c !== node);
  };
  parent.children.push(Object.assign(node, extra));
  return node;
};
const TILE = [0, 0, 10, 10];

type Action = keyof typeof layoutActions;
/** Runs an action on the first `count` nodes (all by default); every node can be looked up. */
const run = (type: Action, nodes: Fake[], params: Fake = {}, count = nodes.length) =>
  layoutActions[type]({
    type,
    ids: nodes.slice(0, count).map((node) => node.id),
    params,
    find: async (id) =>
      (nodes.find((node) => node.id === id && node.type !== "GONE") as never) ??
      Promise.reject(new Error(`Node not found: ${id}`)),
  }) as Promise<Fake>;
const at = (...nodes: Fake[]) => nodes.map(({ x, y }) => [x, y]);

describe("distribute", () => {
  test("keeps the ends and gives the middle equal gaps, in any order", async () => {
    const p = frame("p");
    const a = child(p, "a", [0, 0, 10, 10]);
    const b = child(p, "b", [20, 0, 20, 10]);
    const c = child(p, "c", [100, 0, 30, 10]);
    expect(await run("distribute_horizontally", [c, a, b])).toEqual({
      axis: "horizontal",
      gap: 35,
      movedCount: 1,
      results: [{ nodeId: "b", x: 45 }],
    });
    expect(at(a, b, c)).toEqual([
      [0, 0],
      [45, 0],
      [100, 0],
    ]);
  });

  test("works vertically with fractions, and overlapping nodes get an equal negative gap", async () => {
    const p = frame("p");
    const thin = [0.25, 3, 10.75].map((y, i) => child(p, `t${i}`, [0, y, 10, 0]));
    expect(await run("distribute_vertically", thin)).toMatchObject({ axis: "vertical", gap: 5.25 });
    expect(thin.map((node) => node.y)).toEqual([0.25, 5.5, 10.75]);
    const wide = [0, 10, 40].map((x, i) => child(p, `w${i}`, [x, 0, 50, 10]));
    expect((await run("distribute_horizontally", wide)).gap).toBe(-30);
    expect(wide.map((node) => node.x)).toEqual([0, 20, 40]);
  });

  test("refuses anything but three free, unrotated siblings, before moving one", async () => {
    const p = frame("p");
    const [a, b, c] = ["a", "b", "c"].map((id) => child(p, id, TILE));
    const auto = frame("auto", { layoutMode: "HORIZONTAL" });
    const inFlow = ["e", "f", "g"].map((id) => child(auto, id, TILE));
    const cards = frame("grid", { layoutMode: "GRID" });
    const inGrid = ["h", "i", "j"].map((id) => child(cards, id, TILE));
    const refused: Array<[Fake[], RegExp]> = [
      [[a, b], /at least 3/],
      [[a, b, a], /lists a twice/],
      [[a, b, child(frame("q"), "o", TILE)], /o has a different parent from a/],
      [[a, b, child(p, "r", TILE, { rotation: 15 })], /r is rotated/],
      [[a, b, { ...c, type: "GONE" }], /not found: c/],
      [[a, b, { id: "page", parent: p }], /page cannot be positioned/],
      [inFlow, /e sits in an auto-layout frame.*set_auto_layout/],
      [inGrid, /h sits in a grid.*place_in_grid/],
    ];
    for (const [nodes, message] of refused) {
      await expect(run("distribute_horizontally", nodes)).rejects.toThrow(message);
    }
    expect(at(a, b)).toEqual(at(c, c));
  });
});

test("align_to_grid snaps free nodes, absolute ones in auto-layout included", async () => {
  const a = child(frame("p"), "a", [-14, 16, 1, 1]);
  const auto = frame("auto", { layoutMode: "VERTICAL" });
  const pinned = child(auto, "b", [-3, 3, 1, 1], { layoutPositioning: "ABSOLUTE" });
  expect(await run("align_to_grid", [a, pinned], { gridSize: 10 })).toEqual({
    gridSize: 10,
    updatedCount: 2,
    results: [
      { nodeId: "a", x: -10, y: 20 },
      { nodeId: "b", x: 0, y: 0 },
    ],
  });
  await expect(run("align_to_grid", [a], { gridSize: 0 })).rejects.toThrow(/positive gridSize/);
  await expect(run("align_to_grid", [], { gridSize: 4 })).rejects.toThrow(/at least one node/);
  const inFlow = child(auto, "c", TILE);
  await expect(run("align_to_grid", [a, inFlow], { gridSize: 7 })).rejects.toThrow(/auto-layout/);
  expect(at(a)).toEqual([[-10, 20]]);
});

test("place_below and place_right_of set a node beside a sibling", async () => {
  const p = frame("p");
  const target = child(p, "t", [0, 0, 20, 10]);
  const nodes = [target, child(p, "ref", [10, 20, 100, 40])];
  const centred = { relativeToId: "ref", gap: 5, align: "center" };
  expect(await run("place_below", nodes, centred, 1)).toEqual({
    nodeId: "t",
    nodeName: "t",
    x: 50,
    y: 65,
  });
  await run("place_right_of", nodes, centred, 1);
  expect(at(target)).toEqual([[115, 35]]);
  await run("place_below", nodes, { relativeToId: "ref" }, 1);
  expect(at(target)).toEqual([[10, 60]]);
  const refused: Array<[Fake, RegExp]> = [
    [{}, /needs relativeToId/],
    [{ relativeToId: "t" }, /relative to itself/],
    [{ relativeToId: "ref", gap: -1 }, /gap of 0 or more/],
    [{ relativeToId: "o" }, /different parent/],
    [{ relativeToId: "r" }, /rotated/],
  ];
  nodes.push(child(frame("q"), "o", TILE), child(p, "r", TILE, { rotation: 90 }));
  for (const [params, message] of refused) {
    await expect(run("place_below", nodes, params, 1)).rejects.toThrow(message);
  }
  await expect(run("place_below", nodes, centred, 0)).rejects.toThrow(/id of the node to move/);
  expect(at(target)).toEqual([[10, 60]]);
});

test("fit_to_content wraps a section around its children, keeping its origin", async () => {
  const section = frame("s", { type: "SECTION", x: 100, y: 200, width: 500, height: 500 });
  section.resizeWithoutConstraints = (width: number, height: number) =>
    Object.assign(section, { width, height });
  // Empty, it shrinks to twice the padding, never below 0.01.
  expect(await run("fit_to_content", [section])).toMatchObject({ width: 0.01, height: 0.01 });
  expect(await run("fit_to_content", [section], { padding: 8 })).toMatchObject({ width: 16 });
  const a = child(section, "a", [-10, 5, 20, 10]);
  const b = child(section, "b", [30, 25, 10, 5]);
  expect(await run("fit_to_content", [section], { padding: 5 })).toEqual({
    nodeId: "s",
    nodeName: "s",
    x: 100,
    y: 200,
    width: 60,
    height: 35,
    childCount: 2,
  });
  expect(at(a, b)).toEqual([
    [5, 5],
    [45, 25],
  ]);
  await expect(run("fit_to_content", [frame("p")])).rejects.toThrow(/only supports SECTION/);
  await expect(run("fit_to_content", [])).rejects.toThrow(/needs a section id/);
  await expect(run("fit_to_content", [section], { padding: -1 })).rejects.toThrow(/padding/);
  a.rotation = 30;
  await expect(run("fit_to_content", [section], { padding: 9 })).rejects.toThrow(/rotated/);
  expect([a.x, section.width]).toEqual([5, 60]);
});

describe("duplicate_with_offset", () => {
  const BY_ONE = { offsetX: 1, offsetY: 1 };
  /** A clonable child; its clones land in `where`, as Figma puts one from another page elsewhere. */
  const clonable = (parent: Fake, id: string, where = parent): Fake => {
    const node = child(parent, id, TILE);
    node.clone = () => child(where, `${id}-copy`, [node.x, node.y, 10, 10]);
    return node;
  };

  test("puts each copy beside its original, moved, and removes them all if one fails", async () => {
    const [p, q, current] = [frame("p"), frame("q"), frame("current")];
    p.insertChild = (index: number, node: Fake) => {
      current.children = [];
      p.children.splice(index, 0, node);
      node.parent = p;
    };
    const a = clonable(p, "a", current);
    child(p, "z", TILE);
    const b = clonable(q, "b");
    expect(await run("duplicate_with_offset", [a, b], { offsetX: 5, offsetY: -3 })).toEqual({
      duplicatedCount: 2,
      duplicates: [
        { sourceNodeId: "a", nodeId: "a-copy", nodeName: "a-copy", parentId: "p", x: 5, y: -3 },
        { sourceNodeId: "b", nodeId: "b-copy", nodeName: "b-copy", parentId: "q", x: 5, y: -3 },
      ],
    });
    expect(p.children.map((c: Fake) => c.id)).toEqual(["a", "a-copy", "z"]);
    expect(current.children).toEqual([]);
    b.clone = () => {
      throw new Error("cannot clone b");
    };
    await expect(run("duplicate_with_offset", [a, b], BY_ONE)).rejects.toThrow(/cannot clone b/);
    expect(p.children).toHaveLength(3);
    expect(current.children).toEqual([]);
  });

  test("refuses what Figma cannot copy, before cloning anything", async () => {
    const p = frame("p");
    const a = clonable(p, "a");
    const instance = frame("inst", { type: "INSTANCE" });
    const inner = child(instance, "inner", TILE, { children: [] });
    const refused: Array<[Fake, RegExp]> = [
      [a, /twice/],
      [child(p, "plain", TILE), /plain \(RECTANGLE\) does not support duplication/],
      [clonable(instance, "direct"), /inside the instance inst/],
      [clonable(inner, "nested"), /inside the instance inst/],
    ];
    for (const [node, message] of refused) {
      await expect(run("duplicate_with_offset", [a, node], BY_ONE)).rejects.toThrow(message);
    }
    await expect(run("duplicate_with_offset", [a], { offsetX: 1 })).rejects.toThrow(/offsetY/);
    expect(p.children.map((c: Fake) => c.id)).toEqual(["a", "plain"]);
  });
});
