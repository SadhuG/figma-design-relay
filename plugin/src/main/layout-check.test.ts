import { describe, expect, test } from "bun:test";
import {
  MAX_CHECK_NODES,
  checkLayout,
  colorVariableMap,
  loadOwningPage,
  runLayoutCheck,
  type CheckNode,
  type SourceNode,
} from "./layout-check";

const box = (x: number, y: number, w: number, h: number) => ({ x, y, w, h });

const node = (over: Partial<CheckNode> & { id: string }): CheckNode => ({
  name: over.id,
  type: "FRAME",
  visible: true,
  box: box(0, 0, 100, 100),
  children: [],
  ...over,
});

const frame = (children: CheckNode[], over: Partial<CheckNode> = {}): CheckNode =>
  node({ id: "root", layoutMode: "NONE", children, ...over });

const kinds = (root: CheckNode, opts?: Parameters<typeof checkLayout>[1]) =>
  checkLayout(root, opts).findings.map((f) => f.kind);

describe("checkLayout rules", () => {
  test("clean frame has no findings", () => {
    const root = frame([
      node({ id: "a", type: "RECTANGLE", box: box(0, 0, 40, 40) }),
      node({ id: "b", type: "RECTANGLE", box: box(50, 50, 40, 40) }),
    ]);
    expect(checkLayout(root)).toEqual({ findings: [], total: 0, truncated: false });
  });

  test("text-overflow: render box exceeds the box by more than 1 px", () => {
    const root = frame([
      node({
        id: "t",
        type: "TEXT",
        box: box(0, 0, 100, 20),
        renderBox: box(0, 0, 100, 32),
        textAutoResize: "WIDTH_AND_HEIGHT",
      }),
    ]);
    const { findings } = checkLayout(root);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ nodeId: "t", kind: "text-overflow" });
    expect(findings[0].message).toBe(
      "Text overflows its box by 12 px. Set it to auto-height or widen the frame."
    );
  });

  test("text-overflow: half a pixel of slack for every text, fixed-size included", () => {
    const grown = (autoResize: string, extra: number) =>
      frame([
        node({
          id: "t",
          type: "TEXT",
          box: box(0, 0, 100, 20),
          renderBox: box(0, 0, 100, 20 + extra),
          textAutoResize: autoResize,
        }),
      ]);
    expect(kinds(grown("HEIGHT", 0.5))).toEqual([]);
    expect(kinds(grown("NONE", 0.5))).toEqual([]);
    expect(kinds(grown("NONE", 0.6))).toEqual(["text-overflow"]);
  });

  test("overlap: partly overlapping siblings in a non-auto-layout frame", () => {
    const root = frame([
      node({ id: "a", type: "RECTANGLE", box: box(0, 0, 50, 50) }),
      node({ id: "b", type: "RECTANGLE", box: box(25, 0, 50, 50) }),
    ]);
    const { findings } = checkLayout(root);
    expect(findings.map((f) => [f.nodeId, f.kind])).toEqual([["b", "overlap"]]);
    expect(findings[0].message).toContain('"a"');
  });

  test("overlap: a small layer sitting inside a larger one is layering, not a clash", () => {
    const root = frame([
      node({ id: "bg", type: "RECTANGLE", box: box(0, 0, 100, 100) }),
      node({ id: "label", type: "TEXT", box: box(10, 10, 30, 10) }),
    ]);
    expect(kinds(root)).toEqual([]);
  });

  test("overlap: below the area threshold is ignored", () => {
    const root = frame([
      node({ id: "a", type: "RECTANGLE", box: box(0, 0, 50, 50) }),
      node({ id: "b", type: "RECTANGLE", box: box(48, 48, 50, 50) }),
    ]);
    expect(kinds(root)).toEqual([]);
    expect(kinds(root, { overlapThreshold: 0.0001 })).toEqual(["overlap"]);
  });

  test("auto-layout siblings never overlap-flag", () => {
    const children = [
      node({ id: "a", type: "RECTANGLE", box: box(0, 0, 50, 50) }),
      node({ id: "b", type: "RECTANGLE", box: box(25, 0, 50, 50) }),
    ];
    expect(kinds(frame(children, { layoutMode: "VERTICAL" }))).toEqual([]);
    expect(kinds(frame(children, { layoutMode: undefined }))).toEqual([]);
  });

  test("outside-clip: a child cut off by a clipping parent", () => {
    const root = frame([node({ id: "c", type: "RECTANGLE", box: box(80, 0, 40, 40) })], {
      clipsContent: true,
    });
    const { findings } = checkLayout(root);
    expect(findings.map((f) => f.kind)).toEqual(["outside-clip"]);
    expect(findings[0].message).toContain("20 px");
    expect(kinds(frame(root.children, { clipsContent: false }))).toEqual([]);
  });

  test("missing-font: a font the catalogue does not have", () => {
    const root = frame([
      node({ id: "t", type: "TEXT", fontNames: ["Gone Sans|Bold"], box: box(0, 0, 10, 10) }),
      node({ id: "u", type: "TEXT", fontNames: ["Inter|Bold"], box: box(20, 20, 10, 10) }),
    ]);
    const { findings } = checkLayout(root, { missingFonts: new Set(["Gone Sans|Bold"]) });
    expect(findings.map((f) => [f.nodeId, f.kind])).toEqual([["t", "missing-font"]]);
    expect(findings[0].message).toContain("Gone Sans / Bold");
    expect(findings[0].message).toContain("list_fonts");
  });

  test("mixed-font: more than one family in one text layer", () => {
    const root = frame([
      node({
        id: "t",
        type: "TEXT",
        fontNames: ["Inter|Bold", "Lora|Regular"],
        box: box(0, 0, 10, 10),
      }),
      node({
        id: "weights",
        type: "TEXT",
        fontNames: ["Inter|Bold", "Inter|Regular"],
        box: box(20, 20, 10, 10),
      }),
    ]);
    const { findings } = checkLayout(root);
    expect(findings.map((f) => [f.nodeId, f.kind])).toEqual([["t", "mixed-font"]]);
  });

  test("empty-frame: no children and no paint", () => {
    const root = frame([
      node({ id: "e", box: box(0, 0, 20, 20) }),
      node({ id: "painted", box: box(40, 0, 20, 20), painted: true }),
      node({ id: "cut", box: box(70, 0, 20, 20), partial: true }),
    ]);
    expect(checkLayout(root).findings.map((f) => [f.nodeId, f.kind])).toEqual([
      ["e", "empty-frame"],
    ]);
  });

  test("zero-size: a visible layer with no width or height", () => {
    const root = frame([
      node({ id: "z", type: "RECTANGLE", box: box(0, 0, 0, 10) }),
      node({ id: "line", type: "LINE", box: box(20, 20, 40, 0) }),
    ]);
    expect(checkLayout(root).findings.map((f) => [f.nodeId, f.kind])).toEqual([["z", "zero-size"]]);
  });

  test("hidden-exported: a hidden layer with export settings", () => {
    const root = frame([
      node({
        id: "h",
        type: "RECTANGLE",
        visible: false,
        exportSettings: 2,
        box: box(0, 0, 10, 10),
      }),
      node({ id: "h2", type: "RECTANGLE", visible: false, box: box(20, 0, 10, 10) }),
    ]);
    const { findings } = checkLayout(root);
    expect(findings.map((f) => [f.nodeId, f.kind])).toEqual([["h", "hidden-exported"]]);
    expect(findings[0].message).toContain("2 export");
  });

  test("hidden layers are not checked for anything else", () => {
    const root = frame([
      node({ id: "h", type: "RECTANGLE", visible: false, box: box(0, 0, 0, 0) }),
    ]);
    expect(kinds(root)).toEqual([]);
  });

  test("hardcoded colour only with deep", () => {
    const root = frame([
      node({ id: "r", type: "RECTANGLE", fills: ["#FF0000"], box: box(0, 0, 10, 10) }),
      node({
        id: "bound",
        type: "RECTANGLE",
        fills: ["#FF0000"],
        boundFill: true,
        box: box(20, 0, 10, 10),
      }),
    ]);
    expect(kinds(root)).toEqual([]);
    const deep = checkLayout(root, {
      deep: true,
      colorVariables: new Map([["#FF0000", "brand/red"]]),
    });
    expect(deep.findings.map((f) => [f.nodeId, f.kind])).toEqual([["r", "hardcoded-color"]]);
    expect(deep.findings[0].message).toContain("brand/red");
    expect(checkLayout(root, { deep: true }).findings[0].message).toContain("#FF0000");
  });

  test("caps at maxFindings and reports total", () => {
    const kids = Array.from({ length: 10 }, (_, i) =>
      node({ id: `z${i}`, type: "RECTANGLE", box: box(i * 20, 0, 0, 10) })
    );
    const result = checkLayout(frame(kids), { maxFindings: 3 });
    expect(result.findings).toHaveLength(3);
    expect(result.total).toBe(10);
    expect(result.truncated).toBe(true);
    expect(checkLayout(frame(kids)).findings).toHaveLength(10);
  });

  test("5,000-node tree checks in under 1 s", () => {
    const kids = Array.from({ length: 5000 }, (_, i) =>
      node({
        id: `n${i}`,
        type: "RECTANGLE",
        box: box((i % 100) * 10, Math.floor(i / 100) * 10, 8, 8),
      })
    );
    const started = performance.now();
    const result = checkLayout(frame(kids));
    expect(performance.now() - started).toBeLessThan(1000);
    expect(result.total).toBe(0);
  });
});

describe("colorVariableMap", () => {
  test("maps default-mode RGB values to variable names, ignoring aliases", () => {
    const map = colorVariableMap([
      { name: "brand/red", defaultValue: { r: 1, g: 0, b: 0 } },
      { name: "alias", defaultValue: { type: "VARIABLE_ALIAS", id: "V:1" } },
      { name: "brand/red-2", defaultValue: { r: 1, g: 0, b: 0, a: 1 } },
    ]);
    expect(map.get("#FF0000")).toBe("brand/red");
    expect(map.size).toBe(1);
  });
});

const source = (id: string, over: Partial<SourceNode> = {}): SourceNode => ({
  id,
  name: id,
  type: "RECTANGLE",
  visible: true,
  x: 0,
  y: 0,
  width: 10,
  height: 10,
  ...over,
});

describe("runLayoutCheck (walker)", () => {
  const fonts = { has: async (f: { family: string; style: string }) => f.family !== "Gone" };

  test("walks a source tree, reads fonts through the catalogue and reports findings", async () => {
    const text = source("t", {
      type: "TEXT",
      characters: "Hello",
      getRangeAllFontName: () => [{ family: "Gone", style: "Bold" }],
    });
    const root = source("f", {
      type: "FRAME",
      layoutMode: "NONE",
      children: [text, source("z", { width: 0 })],
    });
    const result = await runLayoutCheck([root], { fonts });
    expect(result.walkedNodes).toBe(3);
    expect(result.stoppedAt).toBeUndefined();
    expect(result.findings.map((f) => [f.nodeId, f.kind]).sort()).toEqual([
      ["t", "missing-font"],
      ["z", "zero-size"],
    ]);
  });

  test("stops at 5,000 nodes and says so, without an error", async () => {
    const kids = Array.from({ length: 6000 }, (_, i) => source(`n${i}`));
    const root = source("f", { type: "FRAME", layoutMode: "NONE", children: kids });
    const result = await runLayoutCheck([root], { fonts });
    expect(MAX_CHECK_NODES).toBe(5000);
    expect(result.walkedNodes).toBe(5000);
    expect(result.stoppedAt).toBe(5000);
  });

  test("a frame whose children were not walked is not called empty", async () => {
    const kids = Array.from({ length: 3 }, (_, i) =>
      source(`k${i}`, { type: "FRAME", children: [source(`c${i}`)] })
    );
    const root = source("f", { type: "FRAME", layoutMode: "NONE", children: kids });
    const result = await runLayoutCheck([root], { fonts, limit: 2 });
    expect(result.stoppedAt).toBe(2);
    expect(result.findings.filter((f) => f.kind === "empty-frame")).toEqual([]);
  });

  test("yields to the host through tick, on every node", async () => {
    let ticks = 0;
    let awaited = 0;
    const kids = Array.from({ length: 10 }, (_, i) => source(`n${i}`));
    const root = source("f", { type: "FRAME", layoutMode: "NONE", children: kids });
    await runLayoutCheck([root], {
      fonts,
      tick: () => {
        ticks++;
        return new Promise<void>((resolve) => {
          awaited++;
          resolve();
        });
      },
    });
    expect(ticks).toBe(11);
    expect(awaited).toBe(11);
  });

  test("a hidden layer is read but its children are not walked", async () => {
    const hidden = source("h", {
      visible: false,
      exportSettings: [{}],
      children: [source("inner")],
    });
    const root = source("f", { type: "FRAME", layoutMode: "NONE", children: [hidden] });
    const result = await runLayoutCheck([root], { fonts });
    expect(result.walkedNodes).toBe(2);
    expect(result.findings.map((f) => f.kind)).toEqual(["hidden-exported"]);
  });

  test("a failing font catalogue skips the font check and says so", async () => {
    const text = source("t", {
      type: "TEXT",
      characters: "Hi",
      getRangeAllFontName: () => [{ family: "Gone", style: "Bold" }],
    });
    const result = await runLayoutCheck([text], {
      fonts: {
        has: async () => {
          throw new Error("offline");
        },
      },
    });
    expect(result.findings).toEqual([]);
    expect(result.notes?.[0]).toContain("offline");
  });

  test("deep reads solid fills and bound variables", async () => {
    const rect = source("r", {
      fills: [{ type: "SOLID", visible: true, color: { r: 0, g: 0, b: 1 } }],
    });
    const bound = source("b", {
      x: 20,
      fills: [{ type: "SOLID", visible: true, color: { r: 0, g: 0, b: 1 } }],
      boundVariables: { fills: [{ type: "VARIABLE_ALIAS", id: "V:1" }] },
    });
    const root = source("f", { type: "FRAME", layoutMode: "NONE", children: [rect, bound] });
    const shallow = await runLayoutCheck([root], { fonts });
    expect(shallow.findings).toEqual([]);
    const deep = await runLayoutCheck([root], { fonts, deep: true });
    expect(deep.findings.map((f) => [f.nodeId, f.kind])).toEqual([["r", "hardcoded-color"]]);
  });
});

describe("review fixes", () => {
  const fonts = { has: async () => true };
  const rect = { x: 0, y: 0, width: 10, height: 10 };
  const withBox = (id: string, over: Partial<SourceNode> = {}): SourceNode => ({
    ...source(id),
    absoluteBoundingBox: rect,
    ...over,
  });

  test("text with effects or strokes is not judged for overflow, and the notes say so", async () => {
    const text = (id: string, over: Partial<SourceNode>): SourceNode =>
      withBox(id, {
        type: "TEXT",
        absoluteRenderBounds: { x: 0, y: 0, width: 10, height: 40 },
        ...over,
      });
    const frame = withBox("f", {
      type: "FRAME",
      layoutMode: "VERTICAL",
      children: [
        text("shadow", { effects: [{ type: "DROP_SHADOW", visible: true }] }),
        text("stroked", { strokes: [{ type: "SOLID", visible: true }] }),
        text("hiddenFx", { effects: [{ type: "DROP_SHADOW", visible: false }] }),
        text("plain", {}),
      ],
    });
    const result = await runLayoutCheck([frame], { fonts });
    expect(result.findings.map((f) => f.nodeId)).toEqual(["hiddenFx", "plain"]);
    expect(result.notes).toEqual([
      "2 text layers with effects or strokes were not checked for overflow.",
    ]);
  });

  test("loadOwningPage loads the page a node lives on before children are read", async () => {
    let loaded = false;
    const page: PageLikeForTest = {
      type: "PAGE",
      loadAsync: async () => {
        loaded = true;
      },
    };
    const frame = {
      type: "FRAME",
      parent: page,
      get children(): SourceNode[] {
        if (!loaded) throw new Error("page not loaded");
        return [];
      },
    };
    await loadOwningPage(frame);
    expect(loaded).toBe(true);
    expect(frame.children).toEqual([]);
  });

  test("loadOwningPage is fine on a page or a detached node", async () => {
    await loadOwningPage({ type: "PAGE" });
    await loadOwningPage({ type: "FRAME", parent: null });
  });

  test("2,000 mutually overlapping siblings: capped findings, honest total, fast", () => {
    const kids = Array.from({ length: 2000 }, (_, i) =>
      node({ id: `o${i}`, type: "RECTANGLE", box: box(0, 0, 50, 50) })
    );
    const started = performance.now();
    const result = checkLayout(frame(kids), { maxFindings: 10 });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(result.findings).toHaveLength(10);
    expect(result.total).toBe((2000 * 1999) / 2);
    expect(result.truncated).toBe(true);
  });

  test("zero-size: a straight vector path is exempt, like a line", () => {
    const root = frame([
      node({ id: "v", type: "VECTOR", box: box(0, 0, 40, 0) }),
      node({ id: "r", type: "RECTANGLE", box: box(0, 20, 40, 0) }),
    ]);
    expect(checkLayout(root).findings.map((f) => f.nodeId)).toEqual(["r"]);
  });

  test("a node with no absolute bounding box is skipped by overlap and clip checks", async () => {
    const a = withBox("a", { absoluteBoundingBox: { x: 0, y: 0, width: 50, height: 50 } });
    const b = source("b", { x: 25, width: 50, height: 50 });
    const c = source("c", { x: 500, width: 50, height: 50 });
    const root = withBox("f", {
      type: "FRAME",
      layoutMode: "NONE",
      clipsContent: true,
      absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 100 },
      children: [a, b, c],
    });
    expect((await runLayoutCheck([root], { fonts })).findings).toEqual([]);
  });
});

interface PageLikeForTest {
  type: string;
  loadAsync?: () => Promise<void>;
}
