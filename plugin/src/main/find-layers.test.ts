import { describe, expect, test } from "bun:test";
import { findLayers, MAX_WALKED, type LayerQuery } from "./find-layers";

/** A fake layer `x`, `y` from its parent, with its parents and place on the page worked out. */
const layer = (id: string, extra: any = {}): any => {
  const node = { id, name: id, type: "FRAME", x: 0, y: 0, width: 10.4, height: 20, ...extra };
  for (const child of node.children ?? []) child.parent = node;
  Object.defineProperty(node, "absoluteTransform", {
    configurable: true,
    get: () => {
      const up = node.parent?.absoluteTransform;
      const [left, top] = up ? [up[0][2], up[1][2]] : [0, 0];
      return [
        [1, 0, left + node.x],
        [0, 1, top + node.y],
      ];
    },
  });
  return node;
};
const text = (id: string, characters: string, extra: object = {}) =>
  layer(id, { type: "TEXT", characters, ...extra });
const page = (children: any[], name = "Home"): any => {
  const node = { id: "0:1", type: "PAGE", name, children, loadAsync: async () => {} };
  for (const child of children) child.parent = node;
  return node;
};
const find = (root: any, query: LayerQuery = {}, pause?: () => Promise<void>) =>
  findLayers([root], query, pause);
const ids = async (root: any, query?: LayerQuery) =>
  (await find(root, query)).layers.map(({ id }) => id);

describe("with a filter", () => {
  const button = layer("button", {
    ...{ type: "INSTANCE", name: "Button / Primary" },
    children: [text("label", "Get\u2028 Started")],
  });
  const card = layer("card", { name: "Card", x: 100.4, y: 50, children: [button] });
  const root = page([layer("hero", { name: "Hero", children: [card] }), text("t", "get going")]);

  test("name and text match any part, ignoring case, and text its line breaks, at every depth", async () => {
    expect(await ids(root, { name: "PRIMARY" })).toEqual(["button"]);
    expect(await ids(root, { text: "get started" })).toEqual(["label"]);
    expect(await ids(root, { text: "GET" })).toEqual(["label", "t"]);
  });

  test("a name's spaces count", async () => {
    const names = page([
      layer("one", { name: "Card Header" }),
      layer("two", { name: "Card  Header" }),
    ]);
    expect(await ids(names, { name: "card  header" })).toEqual(["two"]);
  });

  test("several filters must all match", async () => {
    expect(await ids(root, { types: ["TEXT", "INSTANCE"] })).toEqual(["button", "label", "t"]);
    expect(await ids(root, { types: ["TEXT"], name: "label", text: "started" })).toEqual(["label"]);
    expect(await ids(root, { types: ["FRAME"], text: "get" })).toEqual([]);
  });

  test("an entry has its path and place under the root, in whole pixels", async () => {
    const [found] = (await find(root, { types: ["INSTANCE"] })).layers;
    expect(found).toEqual({
      ...{ id: "button", type: "INSTANCE", name: "Button / Primary", path: "Hero / Card" },
      ...{ x: 100, y: 50, width: 10, height: 20 },
    });
    const [inCard] = (await find(card, { text: "started" })).layers;
    expect(inCard).toMatchObject({ path: "Button / Primary", x: 0, y: 0 });
  });

  test("maxDepth holds a search too", async () => {
    expect(await ids(root, { text: "get", maxDepth: 1 })).toEqual(["t"]);
  });
});

test("the text on a sticky, a code block and in a table is found", async () => {
  const cells = [["Plan", "Price"]];
  const root = page([
    layer("sticky", { type: "STICKY", text: { characters: "An idea" } }),
    layer("code", { type: "CODE_BLOCK", code: "const idea = 1" }),
    layer("table", {
      ...{ type: "TABLE", numRows: 1, numColumns: 2 },
      // Figma lists the cells as children, without a name.
      children: [{ type: "TABLE_CELL" }, { type: "TABLE_CELL" }],
      cellAt: (row: number, column: number) => ({ text: { characters: cells[row][column] } }),
    }),
  ]);
  expect(await ids(root, { text: "idea" })).toEqual(["sticky", "code"]);
  expect((await find(root, { text: "price" })).layers[0].text).toBe("Plan | Price");
  expect(await ids(root, { name: "table" })).toEqual(["table"]);
  const { layers, total } = await find(root, { maxDepth: 1 });
  expect([total, layers[2].childCount]).toEqual([3, undefined]);
});

test("a long text is cut to 200 characters, and says so", async () => {
  const at = async (characters: string) =>
    (await find(page([text("t", characters)]))).layers[0].text;
  expect(await at("a".repeat(200))).toBe("a".repeat(200));
  expect(await at("a".repeat(201))).toBe("a".repeat(199) + "…");
  expect(await at("a".repeat(198) + "😀😀")).toBe("a".repeat(198) + "…");
});

test("a layer that is hidden, or inside a hidden one, says so", async () => {
  const shown = layer("shown", { visible: true });
  const inside = layer("inside", { visible: true, children: [layer("deep", { visible: true })] });
  const root = page([shown, layer("off", { visible: false, children: [inside] })]);
  const hidden = async (from: any) =>
    (await find(from)).layers.filter((found) => found.hidden).map(({ id }) => id);
  expect(await hidden(root)).toEqual(["off", "inside", "deep"]);
  expect(await hidden(inside)).toEqual(["deep"]);
});

describe("without a filter: an outline", () => {
  const nest = (depth: number): any =>
    layer(`d${depth}`, depth < 5 ? { children: [nest(depth + 1)] } : {});

  test("goes three levels deep, or to maxDepth, and counts what it did not enter", async () => {
    const root = page([nest(1)]);
    const { layers, total, truncated } = await find(root);
    expect(layers.map(({ id, childCount }) => [id, childCount])).toEqual([
      ...[["d1", undefined] as const, ["d2", undefined] as const, ["d3", 1] as const],
    ]);
    expect([total, truncated]).toEqual([3, false]);
    expect(await ids(root, { maxDepth: 1 })).toEqual(["d1"]);
  });

  test("lists an instance without entering it, unless it is the root", async () => {
    const instance = layer("i", { type: "INSTANCE", children: [layer("a"), layer("b")] });
    const { layers } = await find(page([instance]));
    expect(layers).toMatchObject([{ id: "i", childCount: 2 }]);
    expect(await ids(instance)).toEqual(["a", "b"]);
  });
});

test("limit holds the list, and total counts past it", async () => {
  const many = page(Array.from({ length: 1200 }, (_, i) => layer(`n${i}`)));
  const count = async (limit?: number) => {
    const { layers, total, truncated } = await find(many, { limit });
    return [layers.length, total, truncated];
  };
  expect(await count()).toEqual([200, 1200, true]);
  expect(await count(5000)).toEqual([1000, 1200, true]);
  expect(await count(2)).toEqual([2, 1200, true]);
});

test("stops at 50,000 layers and says so, pausing every 1,000", async () => {
  let pauses = 0;
  const pause = async () => void pauses++;
  // Only the layers it may read exist: one more throws.
  const plain = { type: "RECTANGLE", name: "n", id: "1:1", visible: true };
  const children = Array.from({ length: MAX_WALKED }, () => plain);
  const exact = await find({ type: "PAGE", children, loadAsync: async () => {} }, { name: "zz" });
  expect(exact).toEqual({ layers: [], total: 0, truncated: false });
  const unread = new Proxy({}, { get: () => expect.unreachable() });
  const over = { type: "PAGE", children: [...children, unread], loadAsync: async () => {} };
  expect(await find(over, { name: "zz" }, pause)).toEqual({
    ...{ layers: [], total: 0, truncated: true, stoppedAt: 50_000 },
  });
  expect(pauses).toBe(50);
});

test("a deep file does not overflow the stack", async () => {
  let deep = layer("leaf");
  for (let i = 0; i < 20_000; i++) deep = { ...plainFrame, children: [deep] };
  expect((await find(page([deep]), { name: "zz" })).total).toBe(0);
});
const plainFrame = { id: "1:1", name: "n", type: "FRAME", visible: true };

test("a layer deleted during a pause is passed over", async () => {
  const children = Array.from({ length: 1002 }, (_, i) => layer(`n${i}`));
  const gone = async () => {
    Object.defineProperty(children[1001], "removed", { value: true });
    Object.defineProperty(children[1001], "name", { get: () => expect.unreachable() });
  };
  expect((await find(page(children), {}, gone)).total).toBe(1001);
});

test("a root moved during a pause still gives places inside it", async () => {
  const children = Array.from({ length: 1001 }, (_, i) => layer(`n${i}`, { x: 7 }));
  const root = layer("root", { children });
  const { layers } = await find(root, { name: "n1000" }, async () => void (root.x = 500));
  expect(layers).toMatchObject([{ id: "n1000", x: 7 }]);
});

test("several pages are loaded as they are reached, and each entry names its page", async () => {
  const loaded: string[] = [];
  const unloaded = (name: string) => {
    const made = page([text(name, "Get started")], name);
    const { children } = made;
    Object.defineProperty(made, "children", {
      get: () => (loaded.includes(name) ? children : expect.unreachable()),
    });
    made.loadAsync = async () => void loaded.push(name);
    return made;
  };
  const found = await findLayers([unloaded("A"), unloaded("B")], { text: "get" });
  expect(found.layers.map(({ id, page }) => [id, page])).toEqual([
    ["A", "A"],
    ["B", "B"],
  ]);
});

describe("details", () => {
  const MIXED = Symbol("mixed");
  const details = async (extra: object) =>
    (await find(page([layer("n", extra)]), { details: true })).layers[0].details;
  const white = { r: 1, g: 1, b: 1 };
  const solid = { type: "SOLID", color: { r: 0x1a / 255, g: 0x2b / 255, b: 0x3c / 255 } };

  test("only when asked for, and only what a layer has", async () => {
    expect((await find(page([layer("n", { fills: [solid] })]))).layers[0]).not.toHaveProperty(
      "details"
    );
    expect(await details({ layoutMode: "NONE", fills: [] })).toBeUndefined();
  });

  test("font", async () => {
    const type = {
      ...{ type: "TEXT", characters: "Hi", fontSize: 16 },
      ...{ fontName: { family: "Inter", style: "Semi Bold" } },
    };
    const font = async (extra: object) => (await details({ ...type, ...extra }))?.font;
    const px = { unit: "PIXELS", value: 24 };
    expect(await font({ lineHeight: px })).toBe("Inter Semi Bold 16/24");
    expect(await font({ lineHeight: { unit: "PERCENT", value: 150.0001 } })).toBe(
      "Inter Semi Bold 16/150%"
    );
    expect(await font({ lineHeight: { unit: "AUTO" } })).toBe("Inter Semi Bold 16/auto");
    expect(await font({ lineHeight: px, fontSize: MIXED })).toBe("mixed");
    expect(await font({ lineHeight: px, fontName: MIXED })).toBe("mixed");
    expect(await font({ lineHeight: MIXED })).toBe("mixed");
    const label = { ...type, type: undefined, lineHeight: px };
    expect(await details({ type: "STICKY", text: label })).toEqual({
      font: "Inter Semi Bold 16/24",
    });
  });

  test("fill", async () => {
    const fill = async (fills: unknown) => (await details({ fills }))?.fill;
    expect(await fill([solid])).toBe("#1a2b3c");
    expect(await fill([{ ...solid, opacity: 0.5 }])).toBe("#1a2b3c 50%");
    expect(await fill([{ type: "IMAGE" }, { type: "GRADIENT_LINEAR", opacity: 1 }])).toBe(
      "IMAGE, GRADIENT_LINEAR"
    );
    expect(await fill([{ type: "SOLID", color: white, visible: false }])).toBeUndefined();
    expect(await fill(MIXED)).toBe("mixed");
  });

  test("auto layout", async () => {
    const padding = { paddingTop: 24, paddingRight: 16, paddingBottom: 24, paddingLeft: 16 };
    const none = { paddingTop: 0, paddingRight: 0, paddingBottom: 0, paddingLeft: 0 };
    const row = { layoutMode: "HORIZONTAL", itemSpacing: 8, ...none };
    const layout = async (extra: object) => (await details({ ...row, ...extra }))?.layout;
    expect(await layout({ layoutMode: "VERTICAL", itemSpacing: 16, ...padding })).toBe(
      "VERTICAL gap 16 padding 24 16 24 16"
    );
    expect(await layout({ layoutWrap: "WRAP" })).toBe("HORIZONTAL wrap gap 8 padding 0 0 0 0");
    for (const primaryAxisAlignItems of ["SPACE_BETWEEN", "SPACE_EVENLY", "SPACE_AROUND"]) {
      expect(await layout({ primaryAxisAlignItems })).toBe("HORIZONTAL gap auto padding 0 0 0 0");
    }
    const grid = { layoutMode: "GRID", gridRowGap: 4, gridColumnGap: 12 };
    expect(await layout(grid)).toBe("GRID gap 4 12 padding 0 0 0 0");
  });

  test("main component, looked up for the layers returned only, together", async () => {
    const set = { type: "COMPONENT_SET", name: "Button" };
    const mains: Record<string, () => Promise<object | null>> = {
      a: async () => ({ name: "State=Hover", parent: set }),
      b: async () => ({ name: "Icon", parent: null }),
      c: () => Promise.reject(new Error("offline")),
      d: async () => null,
    };
    let waiting = 0;
    let most = 0;
    const instance = (id: string) =>
      layer(id, {
        type: "INSTANCE",
        async getMainComponentAsync() {
          most = Math.max(most, ++waiting);
          await Promise.resolve();
          waiting--;
          return mains[id]();
        },
      });
    const root = page(["a", "b", "c", "d", "past the limit"].map(instance));
    const { layers, total } = await find(root, { details: true, limit: 4 });
    expect(layers.map((found) => found.details?.component)).toEqual([
      ...["Button / State=Hover", "Icon", undefined, undefined],
    ]);
    expect([total, most]).toEqual([5, 4]);
    expect(layers[2]).not.toHaveProperty("details");
  });
});
