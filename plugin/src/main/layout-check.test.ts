import { describe, expect, test } from "bun:test";
import {
  MAX_CHECK_NODES,
  checkLayout,
  colorVariableMap,
  loadColourSources,
  styleColorMap,
  loadOwningPage,
  runLayoutCheck,
  type Box,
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
        textAutoResize: "NONE",
      }),
    ]);
    const { findings } = checkLayout(root);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ nodeId: "t", kind: "text-overflow" });
    expect(findings[0].message).toBe(
      "Text overflows its box by 12 px. Set it to auto-height or widen the frame."
    );
  });

  describe("text-overflow follows textAutoResize", () => {
    const text = (mode: string, render: Box, extra: Partial<CheckNode> = {}) =>
      frame([
        node({
          id: "t",
          type: "TEXT",
          box: box(0, 0, 100, 20),
          renderBox: render,
          textAutoResize: mode,
          ...extra,
        }),
      ]);

    test("WIDTH_AND_HEIGHT is never flagged", () => {
      expect(kinds(text("WIDTH_AND_HEIGHT", box(0, 0, 200, 80)))).toEqual([]);
    });

    test("HEIGHT checks the horizontal axis only", () => {
      expect(kinds(text("HEIGHT", box(0, 0, 100, 80)))).toEqual([]);
      expect(kinds(text("HEIGHT", box(0, 0, 130, 20)))).toEqual(["text-overflow"]);
    });

    test("NONE checks both axes", () => {
      expect(kinds(text("NONE", box(0, 0, 100, 40)))).toEqual(["text-overflow"]);
      expect(kinds(text("NONE", box(0, 0, 130, 20)))).toEqual(["text-overflow"]);
    });

    test("TRUNCATE checks both axes", () => {
      expect(kinds(text("TRUNCATE", box(0, 0, 100, 40)))).toEqual(["text-overflow"]);
      expect(kinds(text("TRUNCATE", box(0, 0, 130, 20)))).toEqual(["text-overflow"]);
    });

    test("one pixel of slack, not more", () => {
      expect(kinds(text("NONE", box(0, 0, 100, 21)))).toEqual([]);
      expect(kinds(text("NONE", box(0, 0, 100, 21.2)))).toEqual(["text-overflow"]);
    });

    test("a heading at 90% line height with descenders is not flagged", () => {
      // 40 px type on a 36 px line: the glyphs paint about 4 px past each edge.
      const heading = text("NONE", box(0, -4, 100, 44), {
        box: box(0, 0, 100, 36),
        maxFontSize: 40,
      });
      expect(kinds(heading)).toEqual([]);
      const real = text("NONE", box(0, -4, 100, 70), {
        box: box(0, 0, 100, 36),
        maxFontSize: 40,
      });
      expect(kinds(real)).toEqual(["text-overflow"]);
    });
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

  test("outside-clip: content in a non-clipping inner frame is cut by the outer clipping frame", () => {
    const spill = node({ id: "spill", type: "RECTANGLE", box: box(60, 10, 80, 20) });
    const inner = node({ id: "inner", box: box(10, 10, 80, 80), children: [spill] });
    const root = frame([inner], { clipsContent: true });
    const { findings } = checkLayout(root);
    expect(findings.map((f) => [f.nodeId, f.kind])).toEqual([["spill", "outside-clip"]]);
    expect(findings[0].message).toContain("40 px");
    expect(findings[0].message).toContain('"root"');
    // Nothing clips anywhere: nothing is reported.
    expect(kinds(frame([inner], { clipsContent: false }))).toEqual([]);
  });

  test("outside-clip: content wholly outside the outer clip, two frames down, is invisible", () => {
    const lost = node({ id: "lost", type: "RECTANGLE", box: box(300, 0, 20, 20) });
    const middle = node({ id: "middle", box: box(0, 0, 100, 100), layoutMode: "VERTICAL" });
    middle.children = [node({ id: "deep", box: box(0, 0, 100, 100), children: [lost] })];
    const root = frame([middle], { clipsContent: true });
    const { findings } = checkLayout(root);
    expect(findings.map((f) => [f.nodeId, f.kind])).toEqual([["lost", "outside-clip"]]);
    expect(findings[0].message).toContain("entirely outside");
  });

  test("outside-clip: a reported frame does not hide its child's independent spill", () => {
    // Outer clip 0..100; the frame spills 10 px on the left; its child spills 30 px on the right.
    const grandchild = node({ id: "grand", type: "RECTANGLE", box: box(70, 10, 60, 20) });
    const child = node({ id: "child", box: box(-10, 0, 100, 100), children: [grandchild] });
    const root = frame([child], { clipsContent: true });
    const { findings } = checkLayout(root);
    expect(findings.map((f) => f.nodeId)).toEqual(["child", "grand"]);
    expect(findings[0].message).toContain("10 px");
    expect(findings[1].message).toContain("30 px");
  });

  test("outside-clip: a parent reported against the outer clip does not hide a child an inner clip hides", () => {
    // root clips 0..100; "inner" clips -50..140; the parent spills 50 px past root's right edge
    // (and 10 px past inner's), so it is reported against root. The child sits wholly past
    // inner's edge: its own inner-clip finding is not what the parent's finding says.
    const hidden = node({ id: "hidden", type: "RECTANGLE", box: box(141, 10, 8, 8) });
    const parent = node({ id: "parent", box: box(50, 0, 100, 40), children: [hidden] });
    const inner = node({
      id: "inner",
      box: box(-50, 0, 190, 100),
      clipsContent: true,
      children: [parent],
    });
    const { findings } = checkLayout(frame([inner], { clipsContent: true }));
    expect(findings.map((f) => f.nodeId)).toEqual(["inner", "parent", "hidden"]);
    expect(findings[1].message).toContain('"root"');
    expect(findings[2].message).toContain('entirely outside "inner"');
  });

  test("outside-clip: a spill inside an already-cut part is not repeated further down", () => {
    const deepest = node({ id: "deepest", type: "RECTANGLE", box: box(105, 10, 10, 10) });
    const kid = node({ id: "kid", box: box(90, 0, 40, 40), children: [deepest] });
    const inner = node({ id: "inner", box: box(50, 0, 100, 100), children: [kid] });
    const root = frame([inner], { clipsContent: true });
    expect(checkLayout(root).findings.map((f) => f.nodeId)).toEqual(["inner"]);
  });

  test("outside-clip: an inner clipping frame names itself; a child already reported is not repeated", () => {
    // The inner frame spills out of the outer one and is reported; its own child, cut by the
    // same outer edge, is not reported again.
    const child = node({ id: "child", type: "RECTANGLE", box: box(90, 0, 40, 40) });
    const inner = node({ id: "inner", box: box(50, 0, 100, 100), children: [child] });
    const root = frame([inner], { clipsContent: true });
    expect(checkLayout(root).findings.map((f) => f.nodeId)).toEqual(["inner"]);
    // An inner clipping frame inside the outer one reports by its own name.
    const kid = node({ id: "kid", type: "RECTANGLE", box: box(40, 0, 40, 40) });
    const clip = node({ id: "clip", box: box(0, 0, 60, 60), clipsContent: true, children: [kid] });
    const { findings } = checkLayout(frame([clip], { clipsContent: true }));
    expect(findings.map((f) => f.nodeId)).toEqual(["kid"]);
    expect(findings[0].message).toContain('"clip"');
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

  describe("hard-coded colour", () => {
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

    test("not flagged without deep", () => {
      expect(kinds(root, { colorVariables: new Map([["#FF0000", "brand/red"]]) })).toEqual([]);
    });

    test("not flagged when no variable or style holds the value", () => {
      expect(kinds(root, { deep: true })).toEqual([]);
      expect(kinds(root, { deep: true, colorVariables: new Map([["#00FF00", "g"]]) })).toEqual([]);
    });

    test("flagged with the matching variable's name", () => {
      const { findings } = checkLayout(root, {
        deep: true,
        colorVariables: new Map([["#FF0000", "brand/red"]]),
      });
      expect(findings.map((f) => [f.nodeId, f.kind])).toEqual([["r", "hardcoded-color"]]);
      expect(findings[0].message).toContain('variable "brand/red"');
    });

    test("flagged with the matching paint style's name", () => {
      const { findings } = checkLayout(root, {
        deep: true,
        styleColors: new Map([["#FF0000", "Red 500"]]),
      });
      expect(findings.map((f) => [f.nodeId, f.kind])).toEqual([["r", "hardcoded-color"]]);
      expect(findings[0].message).toContain('style "Red 500"');
    });
  });

  describe("instances and spacers", () => {
    test("below an instance only text and font rules run", () => {
      const inside = [
        node({ id: "zero", type: "RECTANGLE", box: box(0, 0, 0, 10) }),
        node({ id: "empty", type: "FRAME", box: box(0, 0, 10, 10) }),
        node({ id: "fill", type: "RECTANGLE", fills: ["#FF0000"], box: box(0, 0, 10, 10) }),
        node({ id: "a", type: "RECTANGLE", box: box(0, 0, 50, 50) }),
        node({ id: "b", type: "RECTANGLE", box: box(25, 0, 50, 50) }),
        node({
          id: "t",
          type: "TEXT",
          box: box(0, 0, 100, 20),
          renderBox: box(0, 0, 100, 60),
          textAutoResize: "NONE",
          fontNames: ["Gone|Regular"],
        }),
      ];
      const root = frame([
        node({
          id: "inst",
          type: "INSTANCE",
          layoutMode: "NONE",
          clipsContent: true,
          children: inside,
        }),
      ]);
      const result = checkLayout(root, {
        deep: true,
        colorVariables: new Map([["#FF0000", "brand/red"]]),
        missingFonts: new Set(["Gone|Regular"]),
      });
      expect(result.findings.map((f) => [f.nodeId, f.kind])).toEqual([
        ["t", "text-overflow"],
        ["t", "missing-font"],
      ]);
    });

    test("an empty frame in an auto-layout parent is a spacer", () => {
      const spacer = node({ id: "gap", type: "FRAME", box: box(0, 0, 10, 10) });
      expect(kinds(frame([spacer], { layoutMode: "VERTICAL" }))).toEqual([]);
      expect(kinds(frame([spacer], { layoutMode: "NONE" }))).toEqual(["empty-frame"]);
    });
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

// Round 9: a 45°-rotated clipping frame's axis-aligned box is much larger than the clip, so a
// child in a corner of that box, wholly outside the diamond, was never flagged. The child is
// now measured in the clipping frame's own coordinates.
describe("outside-clip under a rotated clipping frame", () => {
  const fonts = { has: async () => true };
  const s = Math.SQRT1_2;
  // A 100 × 100 frame rotated 45° about its top-left corner, placed so its AABB starts at 0,0:
  // its corners are (70.7, 0), (141.4, 70.7), (70.7, 141.4) and (0, 70.7).
  const rotatedFrame = (children: SourceNode[]) =>
    source("diamond", {
      type: "FRAME",
      clipsContent: true,
      layoutMode: "NONE",
      width: 100,
      height: 100,
      absoluteTransform: [
        [s, -s, 70.71],
        [s, s, 0],
      ],
      absoluteBoundingBox: { x: 0, y: 0, width: 141.42, height: 141.42 },
      children,
    });
  const square = (id: string, x: number, y: number) =>
    source(id, {
      width: 10,
      height: 10,
      absoluteTransform: [
        [1, 0, x],
        [0, 1, y],
      ],
      absoluteBoundingBox: { x, y, width: 10, height: 10 },
    });

  test("a child in the AABB's corner but outside the rotated clip is invisible", async () => {
    const result = await runLayoutCheck([rotatedFrame([square("corner", 2, 2)])], { fonts });
    const finding = result.findings.find((f) => f.nodeId === "corner");
    expect(finding?.kind).toBe("outside-clip");
    expect(finding?.message).toContain("entirely outside");
  });

  test("a child near the rotated clip's centre is not flagged", async () => {
    const result = await runLayoutCheck([rotatedFrame([square("centre", 66, 66)])], { fonts });
    expect(result.findings.filter((f) => f.kind === "outside-clip")).toEqual([]);
  });
});

// Round 9: an opaque green rectangle was told to apply a 10%-opacity green style, because only
// the RGB was compared. Opacity counts too, and a style (which replaces the whole fill stack) is
// recommended only for a layer whose fill stack is that one paint.
describe("hard-coded colour compares opacity and the whole fill stack", () => {
  const green = { r: 0, g: 1, b: 0 };
  const fonts = { has: async () => true };
  const rect = (fills: unknown[]) =>
    source("g", {
      type: "RECTANGLE",
      fills,
      absoluteBoundingBox: { x: 0, y: 0, width: 10, height: 10 },
    });

  test("an opaque fill is never matched to a translucent style of the same RGB", async () => {
    const styleColors = styleColorMap([
      { name: "Green 10%", paints: [{ type: "SOLID", color: green, opacity: 0.1 }] },
    ]);
    const result = await runLayoutCheck([rect([{ type: "SOLID", color: green }])], {
      fonts,
      deep: true,
      styleColors,
    });
    expect(result.findings.filter((f) => f.kind === "hardcoded-color")).toEqual([]);
  });

  test("a fill matching a style's colour and opacity is flagged, naming the opacity", async () => {
    const styleColors = styleColorMap([
      { name: "Green 10%", paints: [{ type: "SOLID", color: green, opacity: 0.1 }] },
    ]);
    const result = await runLayoutCheck([rect([{ type: "SOLID", color: green, opacity: 0.1 }])], {
      fonts,
      deep: true,
      styleColors,
    });
    const [finding] = result.findings.filter((f) => f.kind === "hardcoded-color");
    expect(finding.message).toContain('"Green 10%"');
    expect(finding.message).toContain("10%");
  });

  test("a color's own alpha counts like paint opacity", async () => {
    const colorVariables = colorVariableMap([
      { name: "green/faint", defaultValue: { ...green, a: 0.1 } },
    ]);
    const opaque = await runLayoutCheck([rect([{ type: "SOLID", color: green }])], {
      fonts,
      deep: true,
      colorVariables,
    });
    expect(opaque.findings.filter((f) => f.kind === "hardcoded-color")).toEqual([]);
  });

  test("a layer with several fills gets no style recommendation, which would replace them all", async () => {
    const styleColors = styleColorMap([
      { name: "Green", paints: [{ type: "SOLID", color: green }] },
    ]);
    const stacked = rect([
      { type: "SOLID", color: green },
      { type: "SOLID", color: { r: 0, g: 0, b: 1 }, opacity: 0.5 },
    ]);
    const result = await runLayoutCheck([stacked], { fonts, deep: true, styleColors });
    expect(result.findings.filter((f) => f.kind === "hardcoded-color")).toEqual([]);
  });
});

describe("styleColorMap", () => {
  test("maps a style with one visible solid paint, first style wins", () => {
    const red = { type: "SOLID", color: { r: 1, g: 0, b: 0 } };
    const map = styleColorMap([
      { name: "Red 500", paints: [red] },
      { name: "Red copy", paints: [red] },
      { name: "Gradient", paints: [{ type: "GRADIENT_LINEAR" }] },
      { name: "Two", paints: [red, red] },
    ]);
    expect([...map]).toEqual([["#FF0000", "Red 500"]]);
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

// Checking a selected subtree: a clipping frame above the selection still cuts it. The walk is
// seeded with each requested root's clipping ancestors, and the root itself is tested too.
describe("runLayoutCheck on a selected subtree under a clip", () => {
  const abs = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
  const page = { id: "0:1", name: "Page", type: "PAGE", parent: null } as unknown as SourceNode;
  const fonts = { has: async () => true };

  /** outer clips 0..100 × 0..100; inner (selected) sits partly past its right edge. */
  const tree = (innerX: number, childX: number) => {
    const outer = source("outer", {
      type: "FRAME",
      clipsContent: true,
      absoluteBoundingBox: abs(0, 0, 100, 100),
      parent: page,
    });
    const inner = source("inner", {
      type: "FRAME",
      clipsContent: false,
      layoutMode: "NONE",
      absoluteBoundingBox: abs(innerX, 0, 40, 40),
      parent: outer,
    });
    const child = source("child", {
      absoluteBoundingBox: abs(childX, 0, 10, 10),
      parent: inner,
    });
    (inner as { children?: SourceNode[] }).children = [child];
    (outer as { children?: SourceNode[] }).children = [inner];
    return { outer, inner, child };
  };

  test("the selected frame itself is tested against the clip above it", async () => {
    const { inner } = tree(80, 80);
    const result = await runLayoutCheck([inner], { fonts });
    expect(result.findings).toContainEqual(
      expect.objectContaining({ nodeId: "inner", kind: "outside-clip" })
    );
    expect(result.findings.find((f) => f.nodeId === "inner")?.message).toContain('"outer"');
  });

  test("a child of the selected frame is tested against the clip above the selection", async () => {
    // inner sits inside the clip; only its child spills past it.
    const { inner } = tree(50, 95);
    const result = await runLayoutCheck([inner], { fonts });
    expect(result.findings.map((f) => [f.nodeId, f.kind])).toEqual([["child", "outside-clip"]]);
  });

  test("several selected roots each get their own clipping ancestors", async () => {
    const { inner } = tree(80, 80);
    const free = source("free", { absoluteBoundingBox: abs(500, 0, 10, 10), parent: page });
    const result = await runLayoutCheck([inner, free], { fonts });
    expect(result.findings.filter((f) => f.kind === "outside-clip").map((f) => f.nodeId)).toEqual([
      "inner",
    ]);
  });

  test("a selection inside an instance gets no clip findings, as the walk below one does not", async () => {
    const { outer, inner } = tree(80, 80);
    (outer as { type: string }).type = "INSTANCE";
    const result = await runLayoutCheck([inner], { fonts });
    expect(result.findings.filter((f) => f.kind === "outside-clip")).toEqual([]);
  });

  // A selected empty frame in an auto-layout parent is a spacer there, so it is not flagged
  // empty: the parent's layout mode is seeded like its clips.
  test("a selected spacer in an auto-layout parent is not called empty", async () => {
    const column = source("column", {
      type: "FRAME",
      layoutMode: "VERTICAL",
      absoluteBoundingBox: abs(0, 0, 100, 100),
      parent: page,
    });
    const gap = source("gap", {
      type: "FRAME",
      absoluteBoundingBox: abs(0, 0, 100, 16),
      parent: column,
    });
    (column as { children?: SourceNode[] }).children = [gap];
    const result = await runLayoutCheck([gap], { fonts });
    expect(result.findings.filter((f) => f.kind === "empty-frame")).toEqual([]);
    // In a frame without auto layout the same empty frame is still flagged.
    (column as { layoutMode: string }).layoutMode = "NONE";
    const flagged = await runLayoutCheck([gap], { fonts });
    expect(flagged.findings.map((f) => [f.nodeId, f.kind])).toEqual([["gap", "empty-frame"]]);
  });
});

describe("runLayoutCheck (walker)", () => {
  test("the snapshot collects the largest font size, mixed sizes included", async () => {
    const abs = { x: 0, y: -4, width: 100, height: 44 };
    const mk = (id: string, over: Partial<SourceNode>) =>
      source(id, {
        type: "TEXT",
        width: 100,
        height: 36,
        absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 36 },
        absoluteRenderBounds: abs,
        textAutoResize: "NONE",
        ...over,
      });
    const root = source("f", {
      type: "FRAME",
      layoutMode: "NONE",
      children: [
        mk("plain", { fontSize: 40 }),
        mk("mixed", {
          absoluteBoundingBox: { x: 0, y: 100, width: 100, height: 36 },
          absoluteRenderBounds: { x: 0, y: 96, width: 100, height: 44 },
          fontSize: Symbol("mixed"),
          getStyledTextSegments: () => [{ fontSize: 12 }, { fontSize: 40 }],
        }),
      ],
    });
    const result = await runLayoutCheck([root], { fonts: { has: async () => true } });
    expect(result.findings).toEqual([]);
  });

  const fonts = { has: async (f: { family: string; style: string }) => f.family !== "Gone" };

  test("walks a source tree, reads fonts through the catalogue and reports findings", async () => {
    const text = source("t", {
      type: "TEXT",
      characters: "Hello",
      getStyledTextSegments: () => [{ fontName: { family: "Gone", style: "Bold" } }],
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

  test("mixed Inter and Arial text is flagged mixed-font", async () => {
    const text = source("t", {
      type: "TEXT",
      characters: "Inter and Arial together",
      fontName: Symbol("mixed"),
      getStyledTextSegments: () => [
        { fontName: { family: "Inter", style: "Regular" } },
        { fontName: { family: "Arial", style: "Regular" } },
        { fontName: { family: "Inter", style: "Regular" } },
      ],
    });
    const result = await runLayoutCheck([text], { fonts: { has: async () => true } });
    expect(result.findings.map((f) => f.kind)).toEqual(["mixed-font"]);
  });

  test("a mixed text whose second font is missing is flagged missing-font", async () => {
    const text = source("t", {
      type: "TEXT",
      characters: "Inter and Gone together",
      fontName: Symbol("mixed"),
      getStyledTextSegments: () => [
        { fontName: { family: "Inter", style: "Regular" } },
        { fontName: { family: "Gone", style: "Bold" } },
      ],
    });
    const result = await runLayoutCheck([text], { fonts });
    expect(result.findings.map((f) => f.kind)).toContain("missing-font");
  });

  test("a failing font catalogue skips the font check and says so", async () => {
    const text = source("t", {
      type: "TEXT",
      characters: "Hi",
      getStyledTextSegments: () => [{ fontName: { family: "Gone", style: "Bold" } }],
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
    const deep = await runLayoutCheck([root], {
      fonts,
      deep: true,
      colorVariables: new Map([["#0000FF", "brand/blue"]]),
    });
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

describe("loadColourSources", () => {
  const styles = [{ name: "Brand", paints: [{ type: "SOLID", color: { r: 0, g: 0, b: 1 } }] }];
  const variables = {
    getLocalVariablesAsync: async () => [
      {
        name: "blue",
        variableCollectionId: "c",
        valuesByMode: { m: { r: 0, g: 0, b: 1 } },
      },
    ],
    getLocalVariableCollectionsAsync: async () => [{ id: "c", defaultModeId: "m" }],
  };

  test("a FigJam-like editor with no variables still reads paint styles and says so", async () => {
    const out = await loadColourSources({
      variables: undefined,
      getLocalPaintStylesAsync: async () => styles,
    });
    expect(out.colorVariables).toBeUndefined();
    expect(out.styleColors?.size).toBe(1);
    expect(out.notes).toEqual([
      "Colour variables are not available in this editor, so hard-coded colours were only matched against colour styles.",
    ]);
  });

  test("with neither source the colour check is skipped and a note says so", async () => {
    const out = await loadColourSources({});
    expect(out.colorVariables).toBeUndefined();
    expect(out.styleColors).toBeUndefined();
    expect(out.notes).toHaveLength(1);
    expect(out.notes[0]).toContain("skipped");
  });

  test("with both sources there is no note", async () => {
    const out = await loadColourSources({
      variables,
      getLocalPaintStylesAsync: async () => styles,
    });
    expect(out.colorVariables?.size).toBe(1);
    expect(out.styleColors?.size).toBe(1);
    expect(out.notes).toEqual([]);
  });

  test("with variables but no paint styles it says what was matched", async () => {
    const out = await loadColourSources({ variables });
    expect(out.colorVariables?.size).toBe(1);
    expect(out.notes[0]).toContain("only matched against colour variables");
  });
});
