import { describe, expect, test } from "bun:test";
import {
  MAX_CHECK_NODES,
  checkLayout,
  loadColourSources,
  paintStyleEntries,
  loadOwningPage,
  runLayoutCheck,
  type Box,
  type CheckNode,
  type PaintInfo,
  type SourceNode,
  type VariableCandidate,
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

  // The scan runs left to right, but the findings it keeps under the cap follow layer order.
  test("overlap: the findings cap keeps the first pairs in layer order, not scan order", () => {
    const root = frame([
      node({ id: "a", type: "RECTANGLE", box: box(40, 0, 50, 50) }),
      node({ id: "b", type: "RECTANGLE", box: box(60, 0, 50, 50) }),
      node({ id: "c", type: "RECTANGLE", box: box(20, 0, 50, 50) }),
    ]);
    const capped = checkLayout(root, { maxFindings: 1 });
    expect(capped.findings.map((f) => f.nodeId)).toEqual(["b"]);
    expect(capped.findings[0].message).toContain('"a"');
    expect(capped.total).toBe(3);
    const all = checkLayout(root).findings.map((f) => [f.nodeId, f.message.match(/"(.)"/)![1]]);
    expect(all).toEqual([
      ["b", "a"],
      ["c", "a"],
      ["c", "b"],
    ]);
  });

  test("overlap: a small layer sitting inside a larger one is layering, not a clash", () => {
    const root = frame([
      node({ id: "bg", type: "RECTANGLE", box: box(0, 0, 100, 100) }),
      node({ id: "label", type: "TEXT", box: box(10, 10, 30, 10) }),
    ]);
    expect(kinds(root)).toEqual([]);
  });

  // A turned layer's box is larger than its shape, so its shape decides.
  describe("overlap between turned layers", () => {
    const s = Math.SQRT1_2;
    /** A w × h rectangle turned 45° about its top-left corner at (x, y). */
    const turnedRect = (id: string, x: number, y: number, w: number, h: number) =>
      node({
        id,
        type: "RECTANGLE",
        box: box(x - h * s, y, (w + h) * s, (w + h) * s),
        frame: {
          transform: [
            [s, -s, x],
            [s, s, y],
          ],
          w,
          h,
        },
      });

    test("parallel bars whose boxes overlap but whose shapes do not are fine", () => {
      const root = frame([turnedRect("a", 100, 0, 200, 20), turnedRect("b", 160, 0, 200, 20)]);
      expect(kinds(root)).toEqual([]);
    });

    test("bars that really cover each other are flagged", () => {
      const root = frame([turnedRect("a", 100, 0, 200, 20), turnedRect("b", 110, 0, 200, 20)]);
      expect(kinds(root)).toEqual(["overlap"]);
    });

    // Areas are measured from the shape's own first corner, not the canvas origin, so far out
    // on the canvas a pair just over the threshold stays over it.
    test("the same pair is judged the same anywhere on the canvas", () => {
      const along = 0.89999; // the bars share 10.001% of their 1 px length
      const pair = (x: number, y: number) =>
        frame([
          turnedRect("a", x, y, 1, 0.01),
          turnedRect("b", x + along * s, y + along * s, 1, 0.01),
        ]);
      expect(kinds(pair(0, 0))).toEqual(["overlap"]);
      expect(kinds(pair(65000, 65000))).toEqual(["overlap"]);
    });

    test("an upright layer in the empty corner of a turned one's box is fine", () => {
      const root = frame([
        turnedRect("diamond", 100, 0, 100, 100),
        node({ id: "corner", type: "RECTANGLE", box: box(15, 0, 30, 30) }),
      ]);
      expect(kinds(root)).toEqual([]);
    });

    test("a small layer inside a turned larger one is layering, not a clash", () => {
      const root = frame([
        turnedRect("card", 100, 0, 100, 100),
        node({ id: "label", type: "TEXT", box: box(90, 60, 20, 10) }),
      ]);
      expect(kinds(root)).toEqual([]);
    });

    test("turned lines have no area, so they neither clash nor use up the shape checks", () => {
      const lines = Array.from({ length: 700 }, (_, i) => turnedRect(`l${i}`, 100, 0, 200, 0));
      const bars = [turnedRect("a", 1000, 0, 200, 20), turnedRect("b", 1021.2, 0, 200, 20)];
      const result = checkLayout(frame([...lines, ...bars]));
      expect(result.findings.map((f) => f.nodeId)).toEqual(["b"]);
      expect(result.boxCompared).toBeUndefined();
    });

    // Past the cap the boxes stand in for the shapes. They may report a pair that does not
    // touch, but never leave out one that does, and the result says so.
    test("past the shape checks, a real overlap is still found and the result says so", () => {
      // Separate parallel bars whose boxes all overlap use up the checks first (left to right).
      const decoys = Array.from({ length: 700 }, (_, i) =>
        turnedRect(`d${i}`, 1000 + i * 2, 0, 1400, 1)
      );
      // End to end, these two share a quarter of their area but under a tenth of their boxes'.
      const along = 150 * s;
      const bars = [
        turnedRect("a", 9000, 0, 200, 10),
        turnedRect("b", 9000 + along, along, 200, 10),
      ];
      const alone = checkLayout(frame(bars));
      expect(alone.findings.map((f) => f.nodeId)).toEqual(["b"]);
      expect(alone.boxCompared).toBeUndefined();
      const crowded = checkLayout(frame([...bars, ...decoys]), { maxFindings: 200 });
      expect(crowded.findings[0].nodeId).toBe("b");
      expect(crowded.boxCompared).toBeGreaterThan(0);
    });

    // A turned layer whose box is inside an upright one is inside it by shape too.
    test("past the shape checks, a turned layer inside an upright one is still layering", () => {
      const decoys = Array.from({ length: 700 }, (_, i) =>
        turnedRect(`d${i}`, 1000 + i * 2, 0, 1400, 1)
      );
      const card = node({ id: "card", type: "RECTANGLE", box: box(9000, 0, 400, 400) });
      const icon = turnedRect("icon", 9200, 100, 50, 50);
      const result = checkLayout(frame([card, icon, ...decoys]));
      expect(result.boxCompared).toBeGreaterThan(0);
      expect(result.findings.map((f) => f.nodeId)).not.toContain("icon");
    });

    test("thousands of turned layers on one spot stay fast, with an honest total", () => {
      const count = 4999;
      const kids = Array.from({ length: count }, (_, i) => turnedRect(`t${i}`, 100, 0, 50, 50));
      const started = performance.now();
      const result = checkLayout(frame(kids));
      expect(performance.now() - started).toBeLessThan(5000);
      expect(result.total).toBe((count * (count - 1)) / 2);
    }, 30_000);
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
    const red = { r: 1, g: 0, b: 0 };
    const solid = (over: Partial<PaintInfo> = {}): PaintInfo => ({
      type: "SOLID",
      visible: true,
      color: red,
      opacity: 1,
      blendMode: "NORMAL",
      bound: false,
      ...over,
    });
    const rect = (id: string, paints: PaintInfo[], over: Partial<CheckNode> = {}) =>
      node({ id, type: "RECTANGLE", paints, box: box(0, 0, 10, 10), ...over });

    test("not flagged without deep", () => {
      const root = frame([rect("r", [solid({ variable: "brand/red" })])]);
      expect(kinds(root)).toEqual([]);
    });

    test("not flagged when no variable or style is anywhere near the value", () => {
      expect(kinds(frame([rect("r", [solid()])]), { deep: true })).toEqual([]);
    });

    test("a variable that resolves to exactly this paint here is recommended", () => {
      const { findings } = checkLayout(frame([rect("r", [solid({ variable: "brand/red" })])]), {
        deep: true,
      });
      expect(findings.map((f) => [f.nodeId, f.kind])).toEqual([["r", "hardcoded-color"]]);
      expect(findings[0].message).toContain('variable "brand/red"');
    });

    test("a style whose whole paint stack is identical is recommended", () => {
      const { findings } = checkLayout(frame([rect("r", [solid()])]), {
        deep: true,
        paintStyles: [{ name: "Red 500", paints: [solid()] }],
      });
      expect(findings.map((f) => [f.nodeId, f.kind])).toEqual([["r", "hardcoded-color"]]);
      expect(findings[0].message).toContain('style "Red 500"');
    });

    test("a near match is reported with no recommendation", () => {
      const { findings } = checkLayout(frame([rect("r", [solid({ near: true })])]), {
        deep: true,
        paintStyles: [{ name: "Red 50%", paints: [solid({ opacity: 0.5 })] }],
      });
      expect(findings.map((f) => f.kind)).toEqual(["hardcoded-color"]);
      expect(findings[0].message).not.toContain('"Red 50%"');
      expect(findings[0].message).toContain("none is recommended");
    });

    test("a layer with a paint style applied is left alone", () => {
      const root = frame([rect("r", [solid({ variable: "brand/red" })], { fillStyled: true })]);
      expect(kinds(root, { deep: true })).toEqual([]);
    });

    // Round 11: a recommendation needs a one-paint stack. With a bound paint beside it, the
    // other paint's colour is reported, but nothing is recommended.
    test("a layer with a bound paint and another paint gets no recommendation", () => {
      const root = frame([
        rect("r", [
          solid({ bound: true }),
          solid({ color: { r: 0, g: 1, b: 0 }, variable: "brand/green", near: true }),
        ]),
      ]);
      const { findings } = checkLayout(root, { deep: true });
      expect(findings).toHaveLength(1);
      expect(findings[0].message).not.toContain("brand/green");
      expect(findings[0].message).toContain("none is recommended");
    });

    test("a translucent or blended single paint gets no recommendation", () => {
      for (const paint of [
        solid({ opacity: 0.999, variable: "brand/red", near: true }),
        solid({ blendMode: "MULTIPLY", variable: "brand/red", near: true }),
      ]) {
        const { findings } = checkLayout(frame([rect("r", [paint])]), {
          deep: true,
          paintStyles: [{ name: "Red", paints: [solid()] }],
        });
        expect(findings[0].message).not.toContain("brand/red");
        expect(findings[0].message).not.toContain('"Red"');
      }
    });
  });

  describe("instances and spacers", () => {
    test("below an instance only text and font rules run", () => {
      const inside = [
        node({ id: "zero", type: "RECTANGLE", box: box(0, 0, 0, 10) }),
        node({ id: "empty", type: "FRAME", box: box(0, 0, 10, 10) }),
        node({
          id: "fill",
          type: "RECTANGLE",
          paints: [
            {
              type: "SOLID",
              visible: true,
              color: { r: 1, g: 0, b: 0 },
              opacity: 1,
              blendMode: "NORMAL",
              bound: false,
              variable: "brand/red",
            },
          ],
          box: box(0, 0, 10, 10),
        }),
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
    // Well under a second alone; the bound allows for a loaded machine.
    expect(performance.now() - started).toBeLessThan(3000);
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

  test("a frame with too many turned layers to compare by shape says so in a note", async () => {
    const bars = Array.from({ length: 700 }, (_, i) =>
      source(`bar${i}`, {
        width: 1400,
        height: 1,
        absoluteTransform: [
          [s, -s, i * 2],
          [s, s, 0],
        ],
        absoluteBoundingBox: { x: i * 2 - s, y: 0, width: 1401 * s, height: 1401 * s },
      })
    );
    const holder = (children: SourceNode[]) =>
      source("holder", { type: "FRAME", layoutMode: "NONE", children });
    const crowded = await runLayoutCheck([holder(bars)], { fonts });
    expect(crowded.notes?.join(" ")).toContain("compared by their bounding boxes");
    // Checking one rotated layer alone drops its siblings, so the note sends the agent to a screenshot.
    expect(crowded.notes?.join(" ")).toContain("confirm it in a screenshot");
    // The shape budget is per frame, so checking any part of the file again gives the same result.
    expect(crowded.notes?.join(" ")).not.toContain("nodeId");
    expect(crowded.notes?.join(" ")).toContain("Checking the same frame again");
    expect(crowded.notes?.join(" ")).not.toContain("Pass a nodeId for a smaller part");
    expect(crowded).not.toHaveProperty("boxCompared");
    const few = await runLayoutCheck([holder(bars.slice(0, 20))], { fonts });
    expect(few.findings.filter((f) => f.kind === "overlap")).toEqual([]);
    expect(few.notes?.join(" ") ?? "").not.toContain("bounding boxes");
  });

  test("a child near the rotated clip's centre is not flagged", async () => {
    const result = await runLayoutCheck([rotatedFrame([square("centre", 66, 66)])], { fonts });
    expect(result.findings.filter((f) => f.kind === "outside-clip")).toEqual([]);
  });

  // Round 10: in the clip's own space an upright square is a diamond. Its bounding box can
  // overlap the clip at a corner while the diamond itself misses it, so the polygons decide.
  test("a square just beyond the rotated clip's corner reads as entirely outside", async () => {
    // In the clip's space: a diamond centred at (-3, -3) with half-diagonal 5, which stays out
    // of the clip although its bounding box covers the clip's corner.
    const beyond = square("beyond", 67.17, -7.78);
    (beyond as { width: number }).width = 7.07;
    (beyond as { height: number }).height = 7.07;
    (beyond as { absoluteBoundingBox: unknown }).absoluteBoundingBox = {
      x: 67.17,
      y: -7.78,
      width: 7.07,
      height: 7.07,
    };
    const result = await runLayoutCheck([rotatedFrame([beyond])], { fonts });
    const finding = result.findings.find((f) => f.nodeId === "beyond");
    expect(finding?.message).toContain("entirely outside");
  });

  // Round 11: layers turned with the clip are rectangles in its space. `turned` places one at
  // (u, v) there with size w × h.
  const turned = (
    id: string,
    u: number,
    v: number,
    w: number,
    h: number,
    kids: SourceNode[] = []
  ) => {
    const at = (x: number, y: number) => ({ x: s * (x - y) + 70.71, y: s * (x + y) });
    const corners = [at(u, v), at(u + w, v), at(u + w, v + h), at(u, v + h)];
    const xs = corners.map((p) => p.x);
    const ys = corners.map((p) => p.y);
    return source(id, {
      type: kids.length ? "FRAME" : "RECTANGLE",
      layoutMode: "NONE",
      clipsContent: false,
      width: w,
      height: h,
      absoluteTransform: [
        [s, -s, corners[0].x],
        [s, s, corners[0].y],
      ],
      absoluteBoundingBox: {
        x: Math.min(...xs),
        y: Math.min(...ys),
        width: Math.max(...xs) - Math.min(...xs),
        height: Math.max(...ys) - Math.min(...ys),
      },
      children: kids,
    });
  };

  test("a 3 × 6 px spill the parent does not cover is reported, however large the child", async () => {
    // The parent spills past the clip's right edge at v 60-90; the child, at v 40-46, spills
    // 3 px past it over 6 px, away from the parent.
    const child = turned("child", 0, 40, 103, 6);
    const parent = turned("parent", 20, 60, 100, 30, [child]);
    const result = await runLayoutCheck([rotatedFrame([parent])], { fonts });
    const flagged = result.findings.filter((f) => f.kind === "outside-clip").map((f) => f.nodeId);
    expect(flagged).toEqual(["parent", "child"]);
  });

  test("a spill the parent's footprint covers is still explained by it", async () => {
    // The child spills past the right edge only where the parent spills too.
    const child = turned("child", 60, 65, 50, 10);
    const parent = turned("parent", 20, 60, 100, 30, [child]);
    const result = await runLayoutCheck([rotatedFrame([parent])], { fonts });
    const flagged = result.findings.filter((f) => f.kind === "outside-clip").map((f) => f.nodeId);
    expect(flagged).toEqual(["parent"]);
  });

  // A line has no area: overlap is decided by its segments, not by polygon area.
  test("a zero-height line crossing the rotated clip reads as partly cut", async () => {
    const angle = (10 * Math.PI) / 180;
    const line = source("line", {
      type: "LINE",
      width: 100,
      height: 0,
      absoluteTransform: [
        [Math.cos(angle), -Math.sin(angle), 50],
        [Math.sin(angle), Math.cos(angle), 70],
      ],
      absoluteBoundingBox: {
        x: 50,
        y: 70,
        width: 100 * Math.cos(angle),
        height: 100 * Math.sin(angle),
      },
    });
    const result = await runLayoutCheck([rotatedFrame([line])], { fonts });
    const finding = result.findings.find((f) => f.nodeId === "line");
    expect(finding?.kind).toBe("outside-clip");
    expect(finding?.message).toContain("cut off");
    expect(finding?.message).not.toContain("entirely outside");
  });

  // Round 12: a horizontal or vertical line has a zero-width or zero-height box, and still meets
  // the clip along its length.
  const hLine = (id: string, x: number, y: number, length: number) =>
    source(id, {
      type: "LINE",
      width: length,
      height: 0,
      absoluteTransform: [
        [1, 0, x],
        [0, 1, y],
      ],
      absoluteBoundingBox: { x, y, width: length, height: 0 },
    });
  // A vertical line is a line turned 90°: its own width runs down the page.
  const vLine = (id: string, x: number, y: number, length: number) =>
    source(id, {
      type: "LINE",
      width: length,
      height: 0,
      absoluteTransform: [
        [0, -1, x],
        [1, 0, y],
      ],
      absoluteBoundingBox: { x, y, width: 0, height: length },
    });
  const plainClip = (children: SourceNode[]) =>
    source("clip", {
      type: "FRAME",
      clipsContent: true,
      layoutMode: "NONE",
      width: 100,
      height: 100,
      absoluteTransform: [
        [1, 0, 0],
        [0, 1, 0],
      ],
      absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 100 },
      children,
    });
  const outsideClip = async (frame: SourceNode, id: string) =>
    (await runLayoutCheck([frame], { fonts })).findings.find(
      (f) => f.nodeId === id && f.kind === "outside-clip"
    )?.message;

  test("horizontal and vertical lines crossing the rotated clip read as partly cut", async () => {
    // Through the diamond's middle, starting 20 px left of / above its corner.
    for (const line of [hLine("h", -20, 70.71, 120), vLine("v", 70.71, -20, 120)]) {
      const message = await outsideClip(rotatedFrame([line]), line.id);
      expect(message).toContain("cut off");
      expect(message).not.toContain("entirely outside");
    }
  });

  test("horizontal and vertical lines crossing an unrotated clip read as partly cut", async () => {
    for (const line of [hLine("h", 50, 50, 100), vLine("v", 50, 50, 100)]) {
      const message = await outsideClip(plainClip([line]), line.id);
      expect(message).toContain("50 px of the layer is cut off");
    }
  });

  test("a horizontal line beyond either clip reads as entirely outside", async () => {
    expect(await outsideClip(rotatedFrame([hLine("h", -50, 70.71, 40)]), "h")).toContain(
      "entirely outside"
    );
    expect(await outsideClip(plainClip([hLine("h", 120, 50, 40)]), "h")).toContain(
      "entirely outside"
    );
  });

  // Round 13: a diagonal line's bounding box can overlap a clip the line itself misses.
  const dLine = (id: string, x1: number, y1: number, x2: number, y2: number) => {
    const length = Math.hypot(x2 - x1, y2 - y1);
    const cos = (x2 - x1) / length;
    const sin = (y2 - y1) / length;
    return source(id, {
      type: "LINE",
      width: length,
      height: 0,
      absoluteTransform: [
        [cos, -sin, x1],
        [sin, cos, y1],
      ],
      absoluteBoundingBox: {
        x: Math.min(x1, x2),
        y: Math.min(y1, y2),
        width: Math.abs(x2 - x1),
        height: Math.abs(y2 - y1),
      },
    });
  };

  test("a diagonal line beside an unrotated clip reads as entirely outside", async () => {
    // Its box overlaps the frame's bottom-left corner; the line passes below it.
    expect(await outsideClip(plainClip([dLine("d", -30, 90, 10, 130)]), "d")).toContain(
      "entirely outside"
    );
  });

  test("a diagonal line crossing an unrotated clip reads as partly cut", async () => {
    const message = await outsideClip(plainClip([dLine("d", -20, 30, 20, 70)]), "d");
    expect(message).toContain("20 px of the layer is cut off");
    expect(message).not.toContain("entirely outside");
  });

  test("a diagonal line inside an unrotated clip is not reported", async () => {
    expect(await outsideClip(plainClip([dLine("d", 10, 10, 50, 50)]), "d")).toBeUndefined();
  });

  // A turned layer's box is bigger than the layer: against an unrotated clip too, the shape
  // decides. `diamond` is a square turned 45°, given by its top corner and its half-diagonal.
  const diamond = (id: string, topX: number, topY: number, half: number, kids: SourceNode[] = []) =>
    source(id, {
      type: kids.length ? "FRAME" : "RECTANGLE",
      layoutMode: "NONE",
      clipsContent: false,
      width: half * Math.SQRT2,
      height: half * Math.SQRT2,
      absoluteTransform: [
        [Math.SQRT1_2, -Math.SQRT1_2, topX],
        [Math.SQRT1_2, Math.SQRT1_2, topY],
      ],
      absoluteBoundingBox: { x: topX - half, y: topY, width: 2 * half, height: 2 * half },
      children: kids,
    });

  test("a turned square whose box overlaps an unrotated clip, but not its shape, is outside", async () => {
    // Centred at (-6, -6) with half-diagonal 10: its box reaches (4, 4), the square does not.
    expect(await outsideClip(plainClip([diamond("d", -6, -16, 10)]), "d")).toContain(
      "entirely outside"
    );
  });

  test("a turned ancestor's box does not explain a child spill its shape misses", async () => {
    // The ancestor, centred at (105, 60), crosses the clip's right edge; the child, at
    // 130–135 × 25–30, is inside its box but outside the diamond.
    const child = source("child", {
      width: 5,
      height: 5,
      absoluteTransform: [
        [1, 0, 130],
        [0, 1, 25],
      ],
      absoluteBoundingBox: { x: 130, y: 25, width: 5, height: 5 },
    });
    const result = await runLayoutCheck([plainClip([diamond("parent", 105, 20, 40, [child])])], {
      fonts,
    });
    const flagged = result.findings.filter((f) => f.kind === "outside-clip").map((f) => f.nodeId);
    expect(flagged).toEqual(["parent", "child"]);
  });

  test("a turned ancestor's shape still explains a child spill it covers", async () => {
    // The child sits inside the diamond, past the clip's right edge.
    const child = source("child", {
      width: 5,
      height: 5,
      absoluteTransform: [
        [1, 0, 110],
        [0, 1, 55],
      ],
      absoluteBoundingBox: { x: 110, y: 55, width: 5, height: 5 },
    });
    const result = await runLayoutCheck([plainClip([diamond("parent", 105, 20, 40, [child])])], {
      fonts,
    });
    const flagged = result.findings.filter((f) => f.kind === "outside-clip").map((f) => f.nodeId);
    expect(flagged).toEqual(["parent"]);
  });

  test("a line inside the clip is not reported", async () => {
    expect(await outsideClip(plainClip([hLine("h", 10, 50, 80)]), "h")).toBeUndefined();
    expect(await outsideClip(rotatedFrame([vLine("v", 70.71, 30, 80)]), "v")).toBeUndefined();
  });

  // A parent's reported spill explains a child's only where the parent actually is: its
  // footprint in the clip's space is a diamond, not its bounding box.
  test("a child's spill outside the parent's actual footprint is still reported", async () => {
    const box = (id: string, x: number, y: number, size: number, children: SourceNode[] = []) =>
      source(id, {
        type: children.length ? "FRAME" : "RECTANGLE",
        layoutMode: "NONE",
        clipsContent: false,
        width: size,
        height: size,
        absoluteTransform: [
          [1, 0, x],
          [0, 1, y],
        ],
        absoluteBoundingBox: { x, y, width: size, height: size },
        children,
      });
    // The grandchild lies past the clip, inside the parent's bounding box in the clip's space
    // but outside the parent's diamond there.
    const grandchild = box("grandchild", 121.62, 97.58, 4.24);
    const parent = box("parent", 91.93, 91.93, 28.28, [grandchild]);
    const result = await runLayoutCheck([rotatedFrame([parent])], { fonts });
    const flagged = result.findings.filter((f) => f.kind === "outside-clip").map((f) => f.nodeId);
    expect(flagged).toContain("parent");
    expect(flagged).toContain("grandchild");
  });
});

// Rounds 9-10: style and variable recommendations are conservative. A paint style is offered
// only when the layer's WHOLE fill stack (hidden paints included) matches the style's paint for
// paint: solid, visible, exact RGB, effective opacity within 1/512, same blend mode. A variable
// is offered only when it resolves, for this very layer (its mode included), to exactly this
// paint. Anything near but unproven is reported with no recommendation.
describe("conservative colour recommendations", () => {
  const green = { r: 0, g: 1, b: 0 };
  const red = { r: 1, g: 0, b: 0 };
  const fonts = { has: async () => true };
  const rect = (fills: unknown[], over: Partial<SourceNode> = {}) =>
    source("g", {
      type: "RECTANGLE",
      fills,
      absoluteBoundingBox: { x: 0, y: 0, width: 10, height: 10 },
      ...over,
    });
  const colour = async (layer: SourceNode, extra: Parameters<typeof runLayoutCheck>[1]) =>
    (await runLayoutCheck([layer], extra)).findings.filter((f) => f.kind === "hardcoded-color");
  const styles = (...list: Array<{ name: string; paints: unknown[] }>) => paintStyleEntries(list);

  test("an identical one-paint style is recommended", async () => {
    const paintStyles = styles({ name: "Green", paints: [{ type: "SOLID", color: green }] });
    const [finding] = await colour(rect([{ type: "SOLID", color: green }]), {
      fonts,
      deep: true,
      paintStyles,
    });
    expect(finding.message).toContain('style "Green"');
  });

  test("a 100% fill is not offered a 99.6% style", async () => {
    const paintStyles = styles({
      name: "Green 99.6",
      paints: [{ type: "SOLID", color: green, opacity: 0.996 }],
    });
    const [finding] = await colour(rect([{ type: "SOLID", color: green }]), {
      fonts,
      deep: true,
      paintStyles,
    });
    expect(finding.message).not.toContain("Green 99.6");
    expect(finding.message).toContain("none is recommended");
  });

  test("a NORMAL fill is not offered a MULTIPLY style", async () => {
    const paintStyles = styles({
      name: "Green multiply",
      paints: [{ type: "SOLID", color: green, blendMode: "MULTIPLY" }],
    });
    const [finding] = await colour(rect([{ type: "SOLID", color: green }]), {
      fonts,
      deep: true,
      paintStyles,
    });
    expect(finding.message).not.toContain("Green multiply");
  });

  test("a visible paint over a hidden one is not offered a single-paint style", async () => {
    const paintStyles = styles({ name: "Green", paints: [{ type: "SOLID", color: green }] });
    const stack = rect([
      { type: "SOLID", color: { r: 0, g: 0, b: 1 }, visible: false },
      { type: "SOLID", color: green },
    ]);
    const [finding] = await colour(stack, { fonts, deep: true, paintStyles });
    expect(finding.message).not.toContain('"Green"');
  });

  test("an opaque fill is not offered a 10% style, and a 10% fill names its opacity", async () => {
    const paintStyles = styles({
      name: "Green 10%",
      paints: [{ type: "SOLID", color: green, opacity: 0.1 }],
    });
    const [opaque] = await colour(rect([{ type: "SOLID", color: green }]), {
      fonts,
      deep: true,
      paintStyles,
    });
    expect(opaque.message).not.toContain('"Green 10%"');
    const [faint] = await colour(rect([{ type: "SOLID", color: green, opacity: 0.1 }]), {
      fonts,
      deep: true,
      paintStyles,
    });
    // Round 11: only an opaque single paint gets a recommendation, even from an equal style.
    expect(faint.message).not.toContain('"Green 10%"');
    expect(faint.message).toContain("at 10%");
  });

  test("a variable-backed style whose stored RGB matches a static fill is not recommended", async () => {
    const paintStyles = styles({
      name: "Green (bound)",
      paints: [
        {
          type: "SOLID",
          color: green,
          boundVariables: { color: { type: "VARIABLE_ALIAS", id: "V:9" } },
        },
      ],
    });
    const [finding] = await colour(rect([{ type: "SOLID", color: green }]), {
      fonts,
      deep: true,
      paintStyles,
    });
    expect(finding.message).not.toContain("Green (bound)");
  });

  test("a static style is not recommended for a two-paint stack with a bound paint", async () => {
    const paintStyles = styles({ name: "Green", paints: [{ type: "SOLID", color: green }] });
    const stack = rect([
      { type: "SOLID", color: green },
      {
        type: "SOLID",
        color: red,
        boundVariables: { color: { type: "VARIABLE_ALIAS", id: "V:1" } },
      },
    ]);
    const findings = await colour(stack, { fonts, deep: true, paintStyles });
    expect(findings.some((f) => f.message.includes('"Green"'))).toBe(false);
  });

  test("a 99.9% fill gets no variable suggestion", async () => {
    const [finding] = await colour(rect([{ type: "SOLID", color: green, opacity: 0.999 }]), {
      fonts,
      deep: true,
      variables: [
        { name: "brand/green", values: [green], resolveForConsumer: () => ({ value: green }) },
      ],
    });
    expect(finding.message).not.toContain("brand/green");
  });

  // Round 10: a green fill in Dark mode was told to bind a variable whose Dark value is red.
  test("a variable is offered only when it resolves to this paint for this very layer", async () => {
    const themed = (resolved: { r: number; g: number; b: number }): VariableCandidate => ({
      name: "brand/accent",
      values: [green, red],
      resolveForConsumer: () => ({ value: resolved }),
    });
    const [dark] = await colour(rect([{ type: "SOLID", color: green }]), {
      fonts,
      deep: true,
      variables: [themed(red)],
    });
    expect(dark.message).not.toContain("brand/accent");
    expect(dark.message).toContain("none is recommended");
    const [light] = await colour(rect([{ type: "SOLID", color: green }]), {
      fonts,
      deep: true,
      variables: [themed(green)],
    });
    expect(light.message).toContain('variable "brand/accent"');
  });

  test("a variable that cannot be resolved for the layer is not offered", async () => {
    const [finding] = await colour(rect([{ type: "SOLID", color: green }]), {
      fonts,
      deep: true,
      variables: [{ name: "brand/green", values: [green] }],
    });
    expect(finding.message).not.toContain("brand/green");
  });

  test("a variable's alpha must match the paint's opacity", async () => {
    const [finding] = await colour(rect([{ type: "SOLID", color: green }]), {
      fonts,
      deep: true,
      variables: [
        {
          name: "green/faint",
          values: [{ ...green, a: 0.1 }],
          resolveForConsumer: () => ({ value: { ...green, a: 0.1 } }),
        },
      ],
    });
    expect(finding.message).not.toContain("green/faint");
  });

  // Round 10: one bound paint hid valid suggestions for the layer's other paints.
  // Round 11: a binding is read from the paint's own boundVariables.color, and a bound second
  // paint leaves nothing recommended (only one-paint stacks get recommendations).
  test("a bound second paint leaves nothing recommended", async () => {
    const stack = rect([
      { type: "SOLID", color: green },
      {
        type: "SOLID",
        color: red,
        boundVariables: { color: { type: "VARIABLE_ALIAS", id: "V:1" } },
      },
    ]);
    const findings = await colour(stack, {
      fonts,
      deep: true,
      variables: [
        { name: "brand/green", values: [green], resolveForConsumer: () => ({ value: green }) },
      ],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0].message).not.toContain("brand/green");
  });

  test("a single bound paint is not reported at all", async () => {
    const bound = rect([
      { type: "SOLID", color: green, boundVariables: { color: { type: "VARIABLE_ALIAS" } } },
    ]);
    const findings = await colour(bound, {
      fonts,
      deep: true,
      variables: [
        { name: "brand/green", values: [green], resolveForConsumer: () => ({ value: green }) },
      ],
    });
    expect(findings).toEqual([]);
  });

  test("a layer with a paint style applied is left alone", async () => {
    const paintStyles = styles({ name: "Green", paints: [{ type: "SOLID", color: green }] });
    const styled = rect([{ type: "SOLID", color: green }], { fillStyleId: "S:1" });
    expect(await colour(styled, { fonts, deep: true, paintStyles })).toEqual([]);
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

  // Calling tick is not enough: the walk must wait for it, reading nothing until it settles.
  test("the walk reads no layer property while a tick is still pending", async () => {
    let reads = 0;
    const counted = (node: SourceNode): SourceNode =>
      new Proxy(node, {
        get(target, key, receiver) {
          reads++;
          return Reflect.get(target, key, receiver);
        },
      });
    const kids = Array.from({ length: 10 }, (_, i) => counted(source(`n${i}`)));
    const root = counted(source("f", { type: "FRAME", layoutMode: "NONE", children: kids }));
    let release!: () => void;
    let readsAtFirstTick = -1;
    let ticks = 0;
    const run = runLayoutCheck([root], {
      fonts,
      tick: () => {
        ticks++;
        if (ticks > 1) return Promise.resolve();
        readsAtFirstTick = reads;
        return new Promise<void>((resolve) => (release = resolve));
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ticks).toBe(1);
    expect(reads).toBe(readsAtFirstTick);
    release();
    await run;
    expect(ticks).toBe(11);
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
    // A binding is read from the paint's own boundVariables.color.
    const bound = source("b", {
      x: 20,
      fills: [
        {
          type: "SOLID",
          visible: true,
          color: { r: 0, g: 0, b: 1 },
          boundVariables: { color: { type: "VARIABLE_ALIAS", id: "V:1" } },
        },
      ],
    });
    const root = source("f", { type: "FRAME", layoutMode: "NONE", children: [rect, bound] });
    const shallow = await runLayoutCheck([root], { fonts });
    expect(shallow.findings).toEqual([]);
    const blue = { r: 0, g: 0, b: 1 };
    const deep = await runLayoutCheck([root], {
      fonts,
      deep: true,
      variables: [
        { name: "brand/blue", values: [blue], resolveForConsumer: () => ({ value: blue }) },
      ],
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
    // Well under a second alone; the bound allows for a loaded machine.
    expect(performance.now() - started).toBeLessThan(3000);
    expect(result.findings).toHaveLength(10);
    expect(result.total).toBe((2000 * 1999) / 2);
    expect(result.truncated).toBe(true);
  });

  // Layer order runs opposite to the left-to-right scan, so every pair found is earlier than
  // the ones kept: keeping the first in layer order must not cost a pass over the kept ones.
  test("4,999 overlapping siblings ordered against the scan: fast, capped, honest total", () => {
    const count = 4999;
    const kids = Array.from({ length: count }, (_, i) =>
      node({ id: `o${i}`, type: "RECTANGLE", box: box((count - i) * 0.005, 0, 50, 50) })
    );
    const started = performance.now();
    const result = checkLayout(frame(kids));
    // About 1 s alone; the sorted-insert version took 7-10 s. 5 s leaves room for a loaded
    // machine running suites in parallel and still catches that regression.
    expect(performance.now() - started).toBeLessThan(5000);
    expect(result.total).toBe((count * (count - 1)) / 2);
    expect(result.truncated).toBe(true);
    // The first pairs in layer order: o1 over o0, then o2 over o0 and o1, ...
    expect(result.findings.slice(0, 3).map((f) => f.nodeId)).toEqual(["o1", "o2", "o2"]);
  }, 30_000);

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
    expect(out.variables).toBeUndefined();
    expect(out.paintStyles).toHaveLength(1);
    expect(out.notes).toEqual([
      "Colour variables are not available in this editor, so hard-coded colours were only matched against colour styles.",
    ]);
  });

  test("with neither source the colour check is skipped and a note says so", async () => {
    const out = await loadColourSources({});
    expect(out.variables).toBeUndefined();
    expect(out.paintStyles).toBeUndefined();
    expect(out.notes).toHaveLength(1);
    expect(out.notes[0]).toContain("skipped");
  });

  test("with both sources there is no note", async () => {
    const out = await loadColourSources({
      variables,
      getLocalPaintStylesAsync: async () => styles,
    });
    expect(out.variables).toHaveLength(1);
    expect(out.paintStyles).toHaveLength(1);
    expect(out.notes).toEqual([]);
  });

  test("with variables but no paint styles it says what was matched", async () => {
    const out = await loadColourSources({ variables });
    expect(out.variables).toHaveLength(1);
    expect(out.notes[0]).toContain("only matched against colour variables");
  });

  // A source that throws is skipped with a note, like one that is absent: the rest of the deep
  // check (and the other source) still runs.
  test("a variables read that fails still reads the styles, with a note", async () => {
    const out = await loadColourSources({
      variables: {
        getLocalVariablesAsync: async () => {
          throw new Error("variables unavailable");
        },
        getLocalVariableCollectionsAsync: async () => [],
      },
      getLocalPaintStylesAsync: async () => styles,
    });
    expect(out.variables).toBeUndefined();
    expect(out.paintStyles).toHaveLength(1);
    expect(out.notes).toEqual([
      "Colour variables could not be read, so hard-coded colours were only matched against colour styles.",
    ]);
  });

  test("a styles read that fails still keeps the variables, with a note", async () => {
    const out = await loadColourSources({
      variables,
      getLocalPaintStylesAsync: async () => {
        throw new Error("styles unavailable");
      },
    });
    expect(out.variables).toHaveLength(1);
    expect(out.paintStyles).toBeUndefined();
    expect(out.notes).toEqual([
      "Colour styles could not be read, so hard-coded colours were only matched against colour variables.",
    ]);
  });

  test("when both reads fail the colour check is skipped and a note says so", async () => {
    const fail = async (): Promise<never> => {
      throw new Error("no");
    };
    const out = await loadColourSources({
      variables: { getLocalVariablesAsync: fail, getLocalVariableCollectionsAsync: fail },
      getLocalPaintStylesAsync: fail,
    });
    expect(out.notes).toEqual([
      "Colour variables and colour styles could not be read, so the hard-coded colour check was skipped.",
    ]);
  });

  // Every mode's value is a candidate, and the variable resolves itself for each layer.
  test("each variable carries every mode's value and resolves for the consuming layer", async () => {
    const consumers: unknown[] = [];
    const out = await loadColourSources({
      variables: {
        getLocalVariablesAsync: async () => [
          {
            name: "accent",
            variableCollectionId: "c",
            valuesByMode: { light: { r: 0, g: 1, b: 0 }, dark: { r: 1, g: 0, b: 0 } },
            resolveForConsumer: (node: unknown) => {
              consumers.push(node);
              return { value: { r: 1, g: 0, b: 0 } };
            },
          },
        ],
        getLocalVariableCollectionsAsync: async () => [{ id: "c", defaultModeId: "light" }],
      },
    });
    const [accent] = out.variables!;
    expect(accent.values).toHaveLength(2);
    expect(accent.resolveForConsumer?.("layer")).toEqual({ value: { r: 1, g: 0, b: 0 } });
    expect(consumers).toEqual(["layer"]);
  });
});
