import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setPatternFill } from "./pattern";

const solid = { type: "SOLID", color: { r: 1, g: 1, b: 1 }, opacity: 1 };
const plain = {
  type: "PATTERN",
  sourceNodeId: "2:1",
  tileType: "RECTANGULAR",
  scalingFactor: 1,
  spacing: { x: 0, y: 0 },
  horizontalAlignment: "START",
  verticalAlignment: "START",
  opacity: 1,
};

type Fake = Record<string, any>;
let nodes: Map<string, Fake>;

/** A layer that takes patterns only through the async calls, as Figma's do. */
const layer = (id: string, extra: Fake = {}): Fake => {
  const held: Fake = { fills: [solid], strokes: [] };
  const refuse = (key: string) => (paints: Fake[]) => {
    if (paints.some(({ type }) => type === "PATTERN")) throw new Error(`in set_${key}: refused`);
    held[key] = paints;
  };
  const node: Fake = {
    ...{ id, type: "FRAME", name: `Layer ${id}`, fillStyleId: "", strokeStyleId: "" },
    setFillsAsync: async (paints: Fake[]) => void (held.fills = paints),
    setStrokesAsync: async (paints: Fake[]) => void (held.strokes = paints),
    ...extra,
  };
  for (const key of ["fills", "strokes"]) {
    Object.defineProperty(node, key, { get: () => held[key], set: refuse(key) });
  }
  nodes.set(id, node);
  return node;
};

beforeEach(() => {
  nodes = new Map();
  layer("2:1", { name: "Dot" });
  Object.assign(globalThis, {
    figma: { getNodeByIdAsync: async (id: string) => nodes.get(id) ?? null },
  });
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, "figma");
});

describe("set_pattern_fill", () => {
  test("repeats a layer with Figma's own defaults, and returns what it replaced", async () => {
    const card = layer("1:1", { fillStyleId: "S:1," });
    expect(await setPatternFill({ nodeIds: ["1:1"], params: { sourceNodeId: "2:1" } })).toEqual({
      nodeId: "1:1",
      nodeName: "Layer 1:1",
      target: "fill",
      sourceNodeId: "2:1",
      previousPaints: [solid],
      previousStyleId: "S:1,",
      verified: true,
    });
    expect(card.fills).toEqual([plain]);
  });

  test("passes each setting on, to the stroke when asked", async () => {
    const card = layer("1:1");
    await setPatternFill({
      nodeIds: ["1:1"],
      params: {
        sourceNodeId: "2:1",
        tileType: "HORIZONTAL_HEXAGONAL",
        scale: 0.5,
        spacing: { x: 0.25, y: 0.1 },
        horizontalAlign: "CENTER",
        verticalAlign: "END",
        opacity: 0.4,
        target: "stroke",
      },
    });
    expect(card.fills).toEqual([solid]);
    expect(card.strokes).toEqual([
      {
        ...{ type: "PATTERN", sourceNodeId: "2:1", tileType: "HORIZONTAL_HEXAGONAL" },
        ...{ scalingFactor: 0.5, spacing: { x: 0.25, y: 0.1 }, opacity: 0.4 },
        ...{ horizontalAlignment: "CENTER", verticalAlignment: "END" },
      },
    ]);
  });

  test("a source that is not a layer is refused before any layer changes", async () => {
    const cards = [layer("1:1"), layer("1:2")];
    nodes.set("0:1", { id: "0:1", type: "PAGE" });
    for (const sourceNodeId of ["9:9", "0:1"]) {
      await expect(
        setPatternFill({ nodeIds: ["1:1", "1:2"], params: { sourceNodeId } })
      ).rejects.toThrow(
        `No layer with id "${sourceNodeId}" to repeat. Call find_layers for its id.`
      );
    }
    expect(cards.map(({ fills }) => fills)).toEqual([[solid], [solid]]);
  });

  test("a batch reports the layer that would repeat inside itself, and fills the rest", async () => {
    const source = nodes.get("2:1");
    const inside = layer("1:1", { parent: { id: "1:9", parent: source } });
    const other = layer("1:2");
    nodes.set("1:3", { id: "1:3", type: "GROUP", name: "Group" });
    const reply = await setPatternFill({
      nodeIds: ["2:1", "1:1", "1:3", "1:2"],
      params: { sourceNodeId: "2:1" },
    });
    expect(reply).toMatchObject({
      updatedCount: 1,
      failedCount: 3,
      results: [
        { nodeId: "2:1", error: "A layer can't repeat inside itself." },
        { nodeId: "1:1", error: "A layer can't repeat inside itself." },
        { nodeId: "1:3", error: "Node does not support fills: 1:3 (GROUP)" },
        { nodeId: "1:2", verified: true },
      ],
    });
    expect([source?.fills, inside.fills, other.fills]).toEqual([[solid], [solid], [plain]]);
  });
});
