import { afterEach, beforeEach, expect, test } from "bun:test";
import { clearPaints } from "./fills";

let nodes: Map<string, { id: string; type: string; name: string; [field: string]: unknown }>;

beforeEach(() => {
  nodes = new Map([
    [
      "1:1",
      {
        id: "1:1",
        type: "FRAME",
        name: "Ghost",
        fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1 }, opacity: 1 }],
        strokes: [],
      },
    ],
    ["1:2", { id: "1:2", type: "GROUP", name: "Group" }],
  ]);
  Object.assign(globalThis, {
    figma: { getNodeByIdAsync: async (id: string) => nodes.get(id) ?? null },
  });
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, "figma");
});

test("clear_paints removes fills and returns what was there", async () => {
  expect(await clearPaints({ nodeIds: ["1:1"], params: {} })).toEqual({
    nodeId: "1:1",
    nodeName: "Ghost",
    target: "fill",
    previousPaints: [{ type: "SOLID", color: { r: 1, g: 1, b: 1 }, opacity: 1 }],
    verified: true,
  });
  expect(nodes.get("1:1")?.fills).toEqual([]);
});

test("clear_paints returns every paint as Figma holds it, and the style it unlinks", async () => {
  const fills = [
    {
      type: "SOLID",
      color: { r: 0, g: 0, b: 0 },
      visible: false,
      blendMode: "MULTIPLY",
      boundVariables: { color: { type: "VARIABLE_ALIAS", id: "VariableID:1:2" } },
    },
    { type: "IMAGE", scaleMode: "TILE", imageHash: "abc", scalingFactor: 0.5, rotation: 90 },
    { type: "VIDEO", scaleMode: "FILL", videoHash: "def" },
  ];
  Object.assign(nodes.get("1:1") ?? {}, { fills, fillStyleId: "S:brand," });
  expect(await clearPaints({ nodeIds: ["1:1"], params: {} })).toMatchObject({
    previousPaints: fills,
    previousStyleId: "S:brand,",
  });
});

test("clear_paints returns the stroke style when it clears strokes", async () => {
  Object.assign(nodes.get("1:1") ?? {}, { fillStyleId: "S:fill,", strokeStyleId: "S:line," });
  expect(await clearPaints({ nodeIds: ["1:1"], params: { target: "stroke" } })).toMatchObject({
    previousPaints: [],
    previousStyleId: "S:line,",
  });
});

test("clear_paints returns text with mixed fills range by range", async () => {
  const red = [{ type: "SOLID", color: { r: 1, g: 0, b: 0 } }];
  const blue = [{ type: "SOLID", color: { r: 0, g: 0, b: 1 } }];
  nodes.set("1:3", {
    id: "1:3",
    type: "TEXT",
    name: "Title",
    fills: Symbol("mixed"),
    fillStyleId: Symbol("mixed"),
    getStyledTextSegments: () => [
      { characters: "Hi ", start: 0, end: 3, fills: red, fillStyleId: "S:red," },
      { characters: "you", start: 3, end: 6, fills: blue, fillStyleId: "" },
    ],
  });
  const result = await clearPaints({ nodeIds: ["1:3"], params: {} });
  expect(result).toEqual({
    nodeId: "1:3",
    nodeName: "Title",
    target: "fill",
    previousRanges: [
      { start: 0, end: 3, paints: red, styleId: "S:red," },
      { start: 3, end: 6, paints: blue },
    ],
    verified: true,
  });
});

test("clear_paints refuses mixed fills it cannot capture, before clearing", async () => {
  const mixed = Symbol("mixed");
  nodes.set("1:4", { id: "1:4", type: "VECTOR", name: "Logo", fills: mixed });
  await expect(clearPaints({ nodeIds: ["1:4"], params: {} })).rejects.toThrow(
    "1:4 (VECTOR) has different fills in different regions"
  );
  expect(nodes.get("1:4")?.fills).toBe(mixed);
});

test("clear_paints reports unsupported nodes per node", async () => {
  expect(
    await clearPaints({ nodeIds: ["1:1", "1:2"], params: { target: "stroke" } })
  ).toMatchObject({
    updatedCount: 1,
    failedCount: 1,
    results: [
      { nodeId: "1:1", previousPaints: [] },
      { nodeId: "1:2", error: "Node does not support strokes: 1:2 (GROUP)" },
    ],
  });
});
