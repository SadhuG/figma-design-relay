import { describe, expect, test } from "bun:test";
import {
  loadColourSources,
  loadOwningPage,
  paintStyleEntries,
  runLayoutCheck,
} from "./layout-check";

type Rect4 = [x: number, y: number, width: number, height: number];

/** A layer turned `degrees` about its top-left corner at (x, y); its box is what Figma gives. */
const turned = (id: string, [x, y, w, h]: Rect4, degrees: number, extra: object = {}): any => {
  const [cos, sin] = [Math.cos, Math.sin].map((f) => f((degrees * Math.PI) / 180));
  const xs = [0, w * cos, w * cos - h * sin, -h * sin].map((dx) => x + dx);
  const ys = [0, w * sin, w * sin + h * cos, h * cos].map((dy) => y + dy);
  const [left, top] = [Math.min(...xs), Math.min(...ys)];
  const node: any = {
    ...{ id, name: id, type: "RECTANGLE", visible: true, width: w, height: h },
    absoluteTransform: [
      [cos, -sin, x],
      [sin, cos, y],
    ],
    absoluteBoundingBox: {
      ...{ x: left, y: top, width: Math.max(...xs) - left, height: Math.max(...ys) - top },
    },
    ...extra,
  };
  for (const child of node.children ?? []) child.parent = node;
  return node;
};
const at = (id: string, rect: Rect4, extra?: object) => turned(id, rect, 0, extra);
/** A 100 × 100 frame without auto layout; it clips only when told to. */
const frame = (children: any[], extra: object = {}) =>
  at("root", [0, 0, 100, 100], { type: "FRAME", layoutMode: "NONE", children, ...extra });
const clip = (children: any[]) => frame(children, { clipsContent: true });
const holder = (id: string, rect: Rect4, children: any[], extra?: object) =>
  at(id, rect, { type: "FRAME", children, ...extra });

const fonts = { has: async ({ family }: { family: string }) => family !== "Gone" };
const run = (roots: any, extra: object = {}) => runLayoutCheck([roots].flat(), { fonts, ...extra });
/** The findings as "layer rule" lines. */
const found = async (roots: any, extra?: object) =>
  (await run(roots, extra)).findings.map((f) => `${f.nodeId} ${f.kind}`);
const messages = async (roots: any, extra?: object) =>
  (await run(roots, extra)).findings.map((f) => f.message);

test("a clean frame has no findings, and nothing else to say", async () => {
  const clean = frame([at("a", [0, 0, 40, 40]), at("b", [50, 50, 40, 40])]);
  expect(await run(clean)).toEqual({ findings: [], total: 0, truncated: false, walkedNodes: 3 });
});

describe("text", () => {
  const text = (id: string, extra: object, [w, h] = [100, 20]) =>
    at(id, [0, 0, w, h], { type: "TEXT", textAutoResize: "NONE", ...extra });
  const paints = (x: number, y: number, width: number, height: number) => ({
    absoluteRenderBounds: { x, y, width, height },
  });

  test("overflow is judged on the axes the resize mode leaves fixed, with 1 px of slack", async () => {
    const cases: Array<[string, Rect4, boolean]> = [
      ["WIDTH_AND_HEIGHT", [0, 0, 200, 80], false],
      ["HEIGHT", [0, 0, 100, 80], false],
      ["HEIGHT", [0, 0, 130, 20], true],
      ["NONE", [0, 0, 100, 40], true],
      ["NONE", [0, 0, 130, 20], true],
      ["NONE", [0, 0, 100, 21], false],
      ["NONE", [0, 0, 100, 21.2], true],
      ["TRUNCATE", [0, 0, 100, 40], true],
      ["TRUNCATE", [0, 0, 130, 20], true],
    ];
    for (const [textAutoResize, rect, flagged] of cases) {
      const result = await found(text("t", { textAutoResize, ...paints(...rect) }));
      expect([textAutoResize, rect, result]).toEqual([
        ...[textAutoResize, rect, flagged ? ["t text-overflow"] : []],
      ]);
    }
    expect(await messages(text("t", paints(0, 0, 100, 32)))).toEqual([
      "Text overflows its box by 12 px. Set it to auto-height or widen the frame.",
    ]);
  });

  test("descenders on a tight line height are no overflow, whatever font size is the largest", async () => {
    // 40 px type on a 36 px line: the glyphs paint about 4 px past each edge.
    const mixed = {
      fontSize: Symbol("mixed"),
      getStyledTextSegments: () => [{ fontSize: 12 }, { fontSize: 40 }],
    };
    for (const size of [{ fontSize: 40 }, mixed]) {
      const heading = (height: number) =>
        text("t", { ...size, ...paints(0, -4, 100, height) }, [100, 36]);
      expect(await found(heading(44))).toEqual([]);
      expect(await found(heading(70))).toEqual(["t text-overflow"]);
    }
  });

  test("text with visible effects or strokes is not judged, and the notes say so", async () => {
    const over = paints(0, 0, 100, 40);
    const shadow = (visible: boolean) => ({ effects: [{ type: "DROP_SHADOW", visible }] });
    const layers = [
      text("shadow", { ...over, ...shadow(true) }),
      text("stroked", { ...over, strokes: [{ type: "SOLID", visible: true }] }),
      text("hidden", { ...over, ...shadow(false) }),
    ];
    const result = await run(frame(layers, { layoutMode: "VERTICAL" }));
    expect(result.findings.map((f) => f.nodeId)).toEqual(["hidden"]);
    expect(result.notes).toEqual([
      "2 text layers with effects or strokes were not checked for overflow.",
    ]);
  });

  test("fonts: one the catalogue lacks, and more than one family in a text", async () => {
    const using = (...names: string[]) => {
      const segments = names.map((name) => {
        const [family, style] = name.split(" ");
        return { fontName: { family, style } };
      });
      return text("t", { characters: "Hi", getStyledTextSegments: () => segments });
    };
    const [missing] = await messages(using("Gone Bold", "Gone Bold"));
    expect(missing).toContain("Gone / Bold");
    expect(missing).toContain("list_fonts");
    expect(await found(using("Inter Bold", "Inter Regular"))).toEqual([]);
    expect(await found(using("Inter Bold", "Lora Regular", "Inter Bold"))).toEqual([
      "t mixed-font",
    ]);
    expect(await found(using("Inter Bold", "Gone Bold"))).toContain("t missing-font");
    // Text with no segments to read still names its one font.
    const plain = { fontName: { family: "Gone", style: "Bold" } };
    expect(await found(text("t", plain))).toEqual(["t missing-font"]);
    const has = async () => Promise.reject(new Error("offline"));
    const offline = await run(using("Gone Bold"), { fonts: { has } });
    expect(offline.findings).toEqual([]);
    expect(offline.notes?.[0]).toContain("offline");
  });
});

describe("overlap", () => {
  test("siblings that partly overlap are flagged only in a frame without auto layout", async () => {
    const pair = [at("a", [0, 0, 50, 50]), at("b", [25, 0, 50, 50])];
    const { findings } = await run(frame(pair));
    expect(findings.map((f) => [f.nodeId, f.kind])).toEqual([["b", "overlap"]]);
    expect(findings[0].message).toContain('"a"');
    for (const layoutMode of ["VERTICAL", undefined]) {
      expect(await found(frame(pair, { layoutMode }))).toEqual([]);
    }
  });

  test("a small layer inside a bigger one, a tenth in common, or no box at all is no clash", async () => {
    const pairs = [
      [at("bg", [0, 0, 100, 100]), at("label", [10, 10, 30, 10])],
      [at("a", [0, 0, 50, 50]), at("b", [48, 48, 50, 50])],
      [at("a", [0, 0, 50, 50]), at("b", [25, 0, 50, 50], { absoluteBoundingBox: null })],
    ];
    for (const pair of pairs) expect(await found(frame(pair))).toEqual([]);
    // Nearly the same size is a clash, inside or not.
    const same = [at("a", [0, 0, 50, 50]), at("b", [1, 1, 48, 48])];
    expect(await found(frame(same))).toEqual(["b overlap"]);
  });

  // The scan runs left to right, but the findings it keeps under the cap follow layer order.
  test("the cap keeps the first pairs in layer order, and the total counts them all", async () => {
    const root = frame([40, 60, 20].map((x, i) => at("abc"[i], [x, 0, 50, 50])));
    const pairs = async (extra?: object) =>
      (await run(root, extra)).findings.map((f) => f.nodeId + f.message.match(/"(.)"/)![1]);
    expect(await pairs()).toEqual(["ba", "ca", "cb"]);
    expect(await pairs({ maxFindings: 1 })).toEqual(["ba"]);
    expect(await run(root, { maxFindings: 1 })).toMatchObject({ total: 3, truncated: true });
  });

  // A turned layer's box is larger than its shape, so its shape decides.
  test("turned layers compare by their shapes, anywhere on the canvas", async () => {
    const bars = (gap: number) =>
      [100, 100 + gap].map((x, i) => turned("ab"[i], [x, 0, 200, 20], 45));
    expect(await found(frame(bars(60)))).toEqual([]);
    expect(await found(frame(bars(10)))).toEqual(["b overlap"]);
    const diamond = turned("d", [100, 0, 100, 100], 45);
    expect(await found(frame([diamond, at("corner", [15, 0, 30, 30])]))).toEqual([]);
    expect(await found(frame([diamond, at("label", [90, 60, 20, 10])]))).toEqual([]);
    // The bars share 10.001% of their 1 px length.
    const along = 0.89999 * Math.SQRT1_2;
    for (const o of [0, 65000]) {
      const ends = [o, o + along].map((p, i) => turned("ab"[i], [p, p, 1, 0.01], 45));
      expect(await found(frame(ends))).toEqual(["b overlap"]);
    }
  });

  // Past the cap the boxes stand in for the shapes: they may report a pair that does not touch,
  // but never leave out one that does.
  test("past the shape checks, boxes decide without losing a real overlap, and a note says so", async () => {
    // Separate parallel bars whose boxes all overlap use up the checks first (left to right).
    const decoys = Array.from({ length: 700 }, (_, i) =>
      turned(`d${i}`, [1000 + i * 2, 0, 1400, 1], 45)
    );
    // End to end, these two share a quarter of their area but under a tenth of their boxes'.
    const along = 150 * Math.SQRT1_2;
    const bars = [
      turned("a", [9000, 0, 200, 10], 45),
      turned("b", [9000 + along, along, 200, 10], 45),
    ];
    const alone = await run(frame(bars));
    expect([alone.findings.map((f) => f.nodeId), alone.notes]).toEqual([["b"], undefined]);
    const crowded = await run(frame([...bars, ...decoys]));
    expect(crowded.findings[0].nodeId).toBe("b");
    expect(crowded.notes?.join(" ")).toContain("compared by their bounding boxes");
    // A rerun may compare other layers, so the note promises nothing about one.
    expect(crowded.notes?.join(" ")).toContain("confirm it in a screenshot");
    expect(crowded.notes?.join(" ")).not.toMatch(/nodeId|again/);
    expect(crowded).not.toHaveProperty("boxCompared");
    // A turned layer whose box is inside an upright one is inside it by shape too.
    const icon = [at("card", [9000, 0, 400, 400]), turned("icon", [9200, 100, 50, 50], 45)];
    const layered = await run(frame([...icon, ...decoys]), { maxFindings: 1e6 });
    expect(layered.findings.map((f) => f.nodeId)).not.toContain("icon");
    // Lines have no area, so they neither clash nor use up the shape checks.
    const lines = Array.from({ length: 700 }, (_, i) => turned(`l${i}`, [100, 0, 200, 0], 45));
    const spared = await run(frame([...lines, ...bars]));
    const overlaps = spared.findings.filter((f) => f.kind === "overlap");
    expect([overlaps.map((f) => f.nodeId), spared.notes]).toEqual([["b"], undefined]);
  });

  // Each takes about a second alone; the bound allows for a loaded machine.
  test.each([
    ["on one spot", (i: number) => at(`o${i}`, [0, 0, 50, 50])],
    ["ordered against the scan", (i: number) => at(`o${i}`, [(4999 - i) * 0.005, 0, 50, 50])],
    ["turned", (i: number) => turned(`o${i}`, [100, 0, 50, 50], 45)],
  ])(
    "4,999 overlapping layers %s: fast, capped, with an honest total",
    async (_, make) => {
      const root = frame(Array.from({ length: 4999 }, (_, i) => make(i)));
      const started = performance.now();
      const result = await run(root, { maxFindings: 3 });
      expect(performance.now() - started).toBeLessThan(5000);
      expect(result).toMatchObject({ total: (4999 * 4998) / 2, truncated: true });
      expect(result.findings.map((f) => f.nodeId)).toEqual(["o1", "o2", "o2"]);
    },
    30_000
  );
});

describe("outside a clip", () => {
  const cut = async (roots: any) =>
    (await run(roots)).findings
      .filter((f) => f.kind === "outside-clip")
      .map(({ nodeId, message }) => {
        const by = /"(.*?)"/.exec(message)![1];
        const amount = /^([\d.]+) px/.exec(message)?.[1];
        return `${nodeId} ${amount ?? (message.includes("entirely outside") && "all")} ${by}`;
      });

  test("a child is measured against every clip above it, through frames that do not clip", async () => {
    expect(await cut(clip([at("c", [80, 0, 40, 40])]))).toEqual(["c 20 root"]);
    expect(await cut(frame([at("c", [80, 0, 40, 40])]))).toEqual([]);
    const spill = holder("in", [10, 10, 80, 80], [at("spill", [60, 10, 80, 20])]);
    expect(await cut(clip([spill]))).toEqual(["spill 40 root"]);
    const deep = holder("deep", [0, 0, 100, 100], [at("lost", [300, 0, 20, 20])]);
    expect(await cut(clip([holder("mid", [0, 0, 100, 100], [deep])]))).toEqual(["lost all root"]);
    const own = holder("own", [0, 0, 60, 60], [at("kid", [40, 0, 40, 40])], { clipsContent: true });
    expect(await cut(clip([own]))).toEqual(["kid 20 own"]);
    expect(await cut(clip([at("c", [500, 0, 9, 9], { absoluteBoundingBox: null })]))).toEqual([]);
  });

  test("a spill the parent's own accounts for is not repeated; any other is", async () => {
    const deepest = at("deepest", [105, 10, 10, 10]);
    const kid = holder("kid", [90, 0, 40, 40], [deepest]);
    expect(await cut(clip([holder("in", [50, 0, 100, 100], [kid])]))).toEqual(["in 50 root"]);
    // The frame spills on the left, its child on the right.
    const child = holder("child", [-10, 0, 100, 100], [at("grand", [70, 10, 60, 20])]);
    expect(await cut(clip([child]))).toEqual(["child 10 root", "grand 30 root"]);
    // The parent is reported against root; its child sits wholly past the inner clip's edge.
    const parent = holder("parent", [50, 0, 100, 40], [at("gone", [141, 10, 8, 8])]);
    const inner = holder("in", [-50, 0, 190, 100], [parent], { clipsContent: true });
    expect(await cut(clip([inner]))).toEqual(["in 50 root", "parent 50 root", "gone all in"]);
  });

  /** A 100 × 100 clip turned 45°: a diamond from (0, 70.7) to (141.4, 70.7). */
  const S = Math.SQRT1_2;
  const diamond = (children: any[]) =>
    turned("root", [100 * S, 0, 100, 100], 45, { type: "FRAME", clipsContent: true, children });
  /** A layer turned with the diamond, at (u, v) in its own coordinates. */
  const within = (id: string, [u, v, w, h]: Rect4, extra?: object) =>
    turned(id, [S * (u - v) + 100 * S, S * (u + v), w, h], 45, extra);

  test("against a turned clip the shapes decide, not the boxes", async () => {
    // In the corner of the diamond's box; at its middle; and just beyond its top corner, where
    // the square's box in the diamond's own space still covers that corner.
    expect(await cut(diamond([at("c", [2, 2, 10, 10])]))).toEqual(["c all root"]);
    expect(await cut(diamond([at("c", [66, 66, 10, 10])]))).toEqual([]);
    expect(await cut(diamond([at("c", [67.17, -7.78, 7.07, 7.07])]))).toEqual(["c all root"]);
    const parent = (kid: any) => within("p", [20, 60, 100, 30], { children: [kid] });
    // 3 px past the right edge, away from where the parent spills; and only where it does.
    const away = within("child", [0, 40, 103, 6]);
    expect(await cut(diamond([parent(away)]))).toEqual(["p 20 root", "child 3 root"]);
    const covered = within("child", [60, 65, 50, 10]);
    expect(await cut(diamond([parent(covered)]))).toEqual(["p 20 root"]);
    // Inside the parent's box in the clip's space, but not inside the parent.
    const upright = holder(
      "p",
      [91.93, 91.93, 28.28, 28.28],
      [at("g", [121.62, 97.58, 4.24, 4.24])]
    );
    expect((await cut(diamond([upright]))).map((line) => line[0])).toEqual(["p", "g"]);
  });

  test("a turned layer meets an upright clip by its shape, and hides only what it covers", async () => {
    // Centred at (-6, -6) with half-diagonal 10: its box reaches (4, 4), the square does not.
    const side = 10 * Math.SQRT2;
    expect(await cut(clip([turned("d", [-6, -16, side, side], 45)]))).toEqual(["d all root"]);
    const ancestor = (kid: any) =>
      turned("p", [105, 20, 4 * side, 4 * side], 45, { type: "FRAME", children: [kid] });
    const spills = async (kid: any) =>
      (await cut(clip([ancestor(kid)]))).map((l) => l.split(" ")[0]);
    expect(await spills(at("child", [130, 25, 5, 5]))).toEqual(["p", "child"]);
    expect(await spills(at("child", [110, 55, 5, 5]))).toEqual(["p"]);
  });

  // A line has no area: its length decides.
  test("lines at any angle are cut, outside or inside by their length", async () => {
    const line = (rect: [number, number, number], degrees = 0) =>
      turned("l", [...rect, 0], degrees, { type: "LINE" });
    const upright = async (...args: Parameters<typeof line>) => cut(clip([line(...args)]));
    const tilted = async (...args: Parameters<typeof line>) => cut(diamond([line(...args)]));
    for (const degrees of [0, 90]) {
      expect(await upright([50, 50, 100], degrees)).toEqual(["l 50 root"]);
    }
    expect(await upright([120, 50, 40])).toEqual(["l all root"]);
    expect(await upright([10, 50, 80])).toEqual([]);
    expect(await upright([10, 10, 56], 45)).toEqual([]);
    expect(await upright([-20, 30, 56.57], 45)).toEqual(["l 20 root"]);
    // Its box overlaps the clip's bottom-left corner; the line passes below it.
    expect(await upright([-30, 90, 56.57], 45)).toEqual(["l all root"]);
    for (const [rect, degrees] of [
      [[-20, 70.71, 120], 0],
      [[70.71, -20, 120], 90],
      [[50, 70, 100], 10],
    ] as Array<[[number, number, number], number]>) {
      expect(await tilted(rect, degrees)).toEqual([expect.stringMatching(/^l [\d.]+ root$/)]);
    }
    expect(await tilted([-50, 70.71, 40])).toEqual(["l all root"]);
    expect(await tilted([70.71, 30, 80], 90)).toEqual([]);
  });

  test("a selected layer meets the clips above it, each root its own", async () => {
    const page = { id: "0:1", type: "PAGE", parent: null };
    const inside = (x: number, childX: number, extra?: object) => {
      const inner = holder("in", [x, 0, 40, 40], [at("child", [childX, 0, 10, 10])]);
      frame([inner], { name: "outer", clipsContent: true, parent: page, ...extra });
      return inner;
    };
    const free = at("free", [500, 0, 10, 10], { parent: page });
    expect(await cut([inside(80, 80), free])).toEqual(["in 20 outer"]);
    expect(await cut(inside(50, 95))).toEqual(["child 5 outer"]);
    expect(await cut(inside(80, 80, { type: "INSTANCE" }))).toEqual([]);
  });
});

describe("empty, hidden and instance layers", () => {
  test("an empty unpainted frame is flagged, except as a spacer in auto layout", async () => {
    const empty = at("e", [0, 0, 20, 20], { type: "FRAME" });
    const fills = [{ type: "SOLID", visible: true }];
    const painted = at("p", [40, 0, 20, 20], { type: "FRAME", fills });
    expect(await found(frame([empty, painted]))).toEqual(["e empty-frame"]);
    // The same when it is selected itself.
    expect(await found(empty)).toEqual(["e empty-frame"]);
    expect(await found(frame([empty], { layoutMode: "VERTICAL" }))).toEqual([]);
    expect(await found(empty)).toEqual([]);
  });

  test("a layer without width or height is flagged, but not a line or a vector path", async () => {
    const flat = (type: string, x: number) => at(type, [x, 20, 40, 0], { type });
    const root = frame([at("z", [0, 0, 0, 10]), flat("LINE", 0), flat("VECTOR", 50)]);
    expect(await found(root)).toEqual(["z zero-size"]);
    expect(await messages(root)).toEqual([expect.stringContaining("no width")]);
    expect(await messages(flat("RECTANGLE", 0))).toEqual([expect.stringContaining("no height")]);
  });

  test("a hidden layer is flagged only for its export settings, its children never walked", async () => {
    const hidden = (id: string, extra?: object) =>
      holder(id, [0, 0, 0, 0], [at("inner", [0, 0, 0, 0])], { visible: false, ...extra });
    const result = await run(frame([hidden("h", { exportSettings: [{}, {}] }), hidden("quiet")]));
    expect(result.walkedNodes).toBe(3);
    expect(result.findings.map((f) => f.kind)).toEqual(["hidden-exported"]);
    expect(result.findings[0].message).toContain("2 export settings");
  });

  test("below an instance only the text and font rules run", async () => {
    const green = { type: "SOLID", color: { r: 0, g: 1, b: 0 } };
    const inside = [
      at("zero", [0, 0, 0, 10]),
      at("empty", [0, 0, 10, 10], { type: "FRAME" }),
      at("fill", [200, 0, 10, 10], { fills: [green] }),
      at("a", [0, 0, 50, 50]),
      at("b", [25, 0, 50, 50]),
      at("t", [0, 0, 100, 20], {
        ...{ type: "TEXT", fontName: { family: "Gone", style: "Bold" } },
        absoluteRenderBounds: { x: 0, y: 0, width: 100, height: 60 },
      }),
    ];
    const extra = { type: "INSTANCE", layoutMode: "NONE", clipsContent: true };
    const root = frame([holder("inst", [0, 0, 100, 100], inside, extra)]);
    const deep = {
      deep: true,
      paintStyles: paintStyleEntries([{ name: "G", paints: [green] }] as any),
    };
    expect(await found(root, deep)).toEqual(["t text-overflow", "t missing-font"]);
  });
});

// A style or variable is recommended only when it is provably exactly the layer's one fill.
describe("hard-coded colours", () => {
  const [green, red] = [
    { r: 0, g: 1, b: 0 },
    { r: 1, g: 0, b: 0 },
  ];
  const solid = (extra: object = {}) => ({ type: "SOLID", color: green, ...extra });
  const bound = { boundVariables: { color: { type: "VARIABLE_ALIAS", id: "V:1" } } };
  const style = (paint: object) => ({
    paintStyles: paintStyleEntries([{ name: "Brand", paints: [paint] }] as any),
  });
  const variable = (value?: object, valuesByMode: object = { light: green, dark: red }) => {
    const resolveForConsumer = value && (() => ({ value }));
    return { variables: [{ name: "brand/green", valuesByMode, resolveForConsumer }] };
  };
  const [byStyle, byVariable] = ['style "Brand"', 'variable "brand/green"'];
  const none = "none is recommended";

  test.each([
    ["an equal style", [solid()], style(solid()), byStyle],
    ["a style of another opacity", [solid()], style(solid({ opacity: 0.996 })), none],
    ["a style with a blend mode", [solid()], style(solid({ blendMode: "MULTIPLY" })), none],
    ["a style bound to a variable", [solid()], style(solid(bound)), none],
    ["a hidden paint below", [solid({ visible: false }), solid()], style(solid()), none],
    ["a bound paint beside it", [solid(), solid({ color: red, ...bound })], style(solid()), none],
    ["an equal translucent style", [solid({ opacity: 0.1 })], style(solid({ opacity: 0.1 })), none],
    ["a blended fill", [solid({ blendMode: "MULTIPLY" })], variable(green), none],
    ["a variable that resolves to it here", [solid()], variable(green), byVariable],
    ["a variable that is another colour here", [solid()], variable(red), none],
    ["a variable no one can resolve", [solid()], variable(), none],
    ["a fill of 99.9%", [solid({ opacity: 0.999 })], variable(green), none],
    ["a variable of another opacity", [solid()], variable({ ...green, a: 0.1 }), none],
    ["a colour nothing comes near", [solid()], variable(red, { light: red }), undefined],
    ["a bound fill", [solid(bound)], variable(green), undefined],
  ])("%s", async (_, fills, sources, expected) => {
    const layer = at("g", [0, 0, 10, 10], { fills });
    const advice = await messages(layer, { deep: true, ...sources });
    expect(advice).toHaveLength(expected ? 1 : 0);
    if (!expected) return;
    expect(advice[0]).toContain(expected);
    for (const other of [byStyle, byVariable, none]) {
      if (other !== expected) expect(advice[0]).not.toContain(other);
    }
  });

  test("a faint fill names its opacity; without deep, or with a style applied, all is well", async () => {
    const faint = at("g", [0, 0, 10, 10], { fills: [solid({ opacity: 0.1 })] });
    const [message] = await messages(faint, { deep: true, ...variable(green) });
    expect(message).toStartWith("Fill #00FF00 at 10% is hard-coded.");
    const plain = at("g", [0, 0, 10, 10], { fills: [solid()] });
    expect(await found(plain, style(solid()))).toEqual([]);
    const styled = at("g", [0, 0, 10, 10], { fills: [solid()], fillStyleId: "S:1" });
    expect(await found(styled, { deep: true, ...style(solid()) })).toEqual([]);
  });

  test("a source the editor lacks, or that fails, is skipped with a note", async () => {
    const getLocalPaintStylesAsync = async () => [{ name: "Brand", paints: [solid()] }];
    const variables = { getLocalVariablesAsync: async () => variable(green).variables };
    const fails = async () => Promise.reject(new Error("no"));
    const broken = { getLocalVariablesAsync: fails };
    const only = (missing: string, had: string) =>
      `Colour ${missing}, so hard-coded colours were only matched against colour ${had}.`;
    const neither = (why: string) =>
      `Colour variables and colour styles ${why}, so the hard-coded colour check was skipped.`;
    const [absent, unread] = ["are not available in this editor", "could not be read"];
    const cases: Array<[object, number, number, string[]]> = [
      [{ variables, getLocalPaintStylesAsync }, 1, 1, []],
      [{ getLocalPaintStylesAsync }, 0, 1, [only(`variables ${absent}`, "styles")]],
      [{ variables }, 1, 0, [only(`styles ${absent}`, "variables")]],
      [
        { variables: broken, getLocalPaintStylesAsync },
        0,
        1,
        [only(`variables ${unread}`, "styles")],
      ],
      [
        { variables, getLocalPaintStylesAsync: fails },
        1,
        0,
        [only(`styles ${unread}`, "variables")],
      ],
      [{ variables: broken, getLocalPaintStylesAsync: fails }, 0, 0, [neither(unread)]],
      [{}, 0, 0, [neither(absent)]],
    ];
    for (const [env, variableCount, styleCount, notes] of cases) {
      const out = await loadColourSources(env);
      const counts = [out.variables?.length ?? 0, out.paintStyles?.length ?? 0];
      expect([...counts, out.notes]).toEqual([variableCount, styleCount, notes]);
    }
  });
});

describe("the walk", () => {
  const kids = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      at(`n${i}`, [(i % 100) * 10, Math.floor(i / 100) * 10, 8, 8])
    );

  test("stops at 5,000 layers and says so; a frame it did not finish is not called empty", async () => {
    const result = await run(frame(kids(6000)));
    expect(result).toMatchObject({ findings: [], walkedNodes: 5000, stoppedAt: 5000 });
    expect(result.notes?.[0]).toStartWith("Stopped after 5000 nodes; the rest was not checked.");
    const cutShort = frame([holder("k", [0, 0, 10, 10], [at("c", [0, 0, 5, 5])])]);
    expect(await run(cutShort, { limit: 2 })).toMatchObject({ findings: [], stoppedAt: 2 });
  });

  // Calling tick is not enough: the walk must wait for it, reading nothing until it settles.
  test("waits for every tick before it reads the next layer", async () => {
    let [reads, ticks, readsAtFirstTick] = [0, 0, -1];
    const get = (target: any, key: string) => (reads++, target[key]);
    const counted = (node: any) => new Proxy(node, { get });
    let release!: () => void;
    const tick = () => {
      if (++ticks > 1) return Promise.resolve();
      readsAtFirstTick = reads;
      return new Promise<void>((resolve) => (release = resolve));
    };
    const running = run(counted(frame(kids(10).map(counted))), { tick });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([ticks, reads]).toEqual([1, readsAtFirstTick]);
    release();
    await running;
    expect(ticks).toBe(11);
  });

  test("loadOwningPage loads the page a layer lives on, if any", async () => {
    let loads = 0;
    const page = { type: "PAGE", loadAsync: async () => void loads++ };
    await loadOwningPage({ type: "FRAME", parent: { type: "GROUP", parent: page } } as any);
    expect(loads).toBe(1);
    await loadOwningPage({ type: "PAGE" } as any);
    await loadOwningPage({ type: "FRAME", parent: null } as any);
  });
});
