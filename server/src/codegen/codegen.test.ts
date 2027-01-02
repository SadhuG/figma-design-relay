import { describe, expect, test } from "bun:test";
import card from "./fixtures/card.json" with { type: "json" };
import { cssVarName } from "./css.js";
import { generateCode, type CodeFormat } from "./index.js";
import { toReact, type CodegenOptions } from "./react.js";
import { collectTokens, type SerializedNode } from "./tokens.js";

const node = (fields: object) =>
  ({ id: "1:1", name: "Box", type: "FRAME", ...fields }) as SerializedNode;
const code = (fields: object, options?: CodegenOptions, format: CodeFormat = "react") =>
  generateCode(node(fields), format, options).split("\n");

test("the card fixture in every format", () => {
  const tree = card as unknown as SerializedNode;
  expect(generateCode(tree, "react")).toBe(`\
<div className="flex flex-col gap-[12px] p-[16px] rounded-[8px]" style={{ background: "var(--color-surface)" }}>
  {/* text style: Heading/M */}
  <span style={{ color: "#FFFFFF" }}>Monthly report</span>
  {/* Figma component: Button/Primary — map with Code Connect */}
  {/* component description: Primary call to action. */}
  {/* annotation: Pinned to the card's bottom edge [layoutAlign] */}
  <div data-figma-node="1:3" />
</div>`);
  expect(generateCode(tree, "html")).toBe(`\
<div class="flex flex-col gap-[12px] p-[16px] rounded-[8px]" style="background: var(--color-surface)">
  <!-- text style: Heading/M -->
  <span style="color: #FFFFFF">Monthly report</span>
  <!-- Figma component: Button/Primary — map with Code Connect -->
  <!-- component description: Primary call to action. -->
  <!-- annotation: Pinned to the card's bottom edge [layoutAlign] -->
  <div data-figma-node="1:3"></div>
</div>`);
  expect(generateCode(tree, "css")).toBe(`\
.card {
  background: var(--color-surface);
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px 16px 16px 16px;
  border-radius: 8px;
}

.title {
  color: #FFFFFF;
}`);
  expect(JSON.parse(generateCode(tree, "json"))).toEqual(card);
  expect(() => generateCode(tree, "swift" as never)).toThrow(/swift/);
});

test("a token path becomes a CSS custom property", () => {
  expect(cssVarName("color/brand/primary")).toBe("--color-brand-primary");
  expect(cssVarName("Heading/M Bold")).toBe("--heading-m-bold");
});

test("layout: uneven padding, rows, fill sizing, and pixels rounded to two decimals", () => {
  const styles = {
    autoLayout: { direction: "HORIZONTAL", gap: 13.333333969116211 },
    padding: { top: 12, right: 28.000001, bottom: 11, left: 27 },
    cornerRadius: 5.333333492279053,
  };
  const layout = { sizingHorizontal: "FILL", sizingVertical: "FILL" };
  expect(code({ styles, layout })).toEqual([
    '<div className="flex flex-row gap-[13.33px] pt-[12px] pr-[28px] pb-[11px] pl-[27px] rounded-[5.33px] w-full h-full" />',
  ]);
});

describe("a grid", () => {
  const grid = {
    columns: [80, "2fr", "hug"],
    rows: ["hug", "hug"],
    columnGap: 12,
    rowGap: 8,
    flow: "AUTO",
    autoRows: true,
  };
  const box = (more: object = {}, children: object[] = []) => ({
    styles: { autoLayout: { direction: "GRID", grid: { ...grid, ...more } } },
    children: children.map((cell, i) =>
      node({ id: `1:${i + 2}`, name: `Card ${i + 1}`, layout: { grid: cell } })
    ),
  });
  const css = (fields: object) => code(fields, undefined, "css").map((line) => line.trim());
  const classes = (line: string) => /class(?:Name)?="(.*?)"/.exec(line)?.[1];

  test("has its tracks and gaps; rows that fit their content go unsaid", () => {
    expect(css(box())).toEqual([
      ".box {",
      "display: grid;",
      "grid-template-columns: 80px minmax(0, 2fr) fit-content(100%);",
      "column-gap: 12px;",
      "row-gap: 8px;",
      "}",
    ]);
    const names = "grid grid-cols-[80px_minmax(0,2fr)_fit-content(100%)] gap-x-[12px] gap-y-[8px]";
    expect(classes(code(box())[0])).toBe(names);
    expect(classes(code(box(), undefined, "html")[0])).toBe(names);
  });

  // Left unsaid, a browser sizes each by its content, and Figma shares the height between them.
  test("whose rows Figma adds says how tall each new one is", () => {
    const shared = box({ rows: ["1fr", "1fr", "1fr"] });
    expect(css(shared)).toContain("grid-auto-rows: minmax(0, 1fr);");
    expect(classes(code(shared)[0])).toContain(" auto-rows-[minmax(0,1fr)] ");
    expect(css(box({ rows: [80, 80] }))).toContain("grid-auto-rows: 80px;");
    const mixed = css(box({ rows: [80, "hug"] }));
    expect(mixed).toContain("grid-template-rows: 80px fit-content(100%);");
    expect(mixed.join()).not.toContain("auto-rows");
  });

  test("has its rows when they are fixed, and no gap of 0", () => {
    const fixed = box({ autoRows: false, rows: [60, "1fr"], columnGap: 0, rowGap: 0 });
    expect(css(fixed)).toContain("grid-template-rows: 60px minmax(0, 1fr);");
    expect(css(fixed).join()).not.toContain("gap");
    expect(classes(code(fixed)[0])).toBe(
      "grid grid-cols-[80px_minmax(0,2fr)_fit-content(100%)] grid-rows-[60px_minmax(0,1fr)]"
    );
  });

  const cells = [
    { row: 0, column: 0 },
    { row: 0, column: 1, columnSpan: 2 },
    { row: 1, column: 0, rowSpan: 2, horizontalAlign: "CENTER", verticalAlign: "MAX" },
  ];

  // A flowing layer's cell follows from its order: fixing it would break on the next one added.
  test("that flows gives its layers their spans alone", () => {
    const rules = css(box({}, cells));
    expect(rules.slice(rules.indexOf("}") + 2)).toEqual([
      ".card-2 {",
      "grid-column: span 2;",
      "}",
      "",
      ".card-3 {",
      "grid-row: span 2;",
      "justify-self: center;",
      "align-self: end;",
      "}",
    ]);
    expect(code(box({}, cells)).slice(1, -1).map(classes)).toEqual([
      undefined,
      "col-span-2",
      "row-span-2 justify-self-center self-end",
    ]);
  });

  // Figma counts cells from 0, CSS from 1.
  test("whose layers are placed gives each its cell", () => {
    const manual = box({ flow: "MANUAL" }, cells);
    expect(css(manual).filter((line) => line.startsWith("grid-"))).toEqual([
      "grid-template-columns: 80px minmax(0, 2fr) fit-content(100%);",
      ...["grid-column: 1;", "grid-row: 1;"],
      ...["grid-column: 2 / span 2;", "grid-row: 1;"],
      ...["grid-column: 1;", "grid-row: 2 / span 2;"],
    ]);
    expect(code(manual).slice(1, -1).map(classes)).toEqual([
      "[grid-column:1] [grid-row:1]",
      "[grid-column:2_/_span_2] [grid-row:1]",
      "[grid-column:1] [grid-row:2_/_span_2] justify-self-center self-end",
    ]);
  });

  test("keeps an exported picture in its cell", () => {
    const [, image] = code(box({}, [cells[1]]), { assets: { "1:2": "a.png" } });
    expect(image.trim()).toBe(
      '<img src="a.png" alt="Card 1" data-figma-node="1:2" className="col-span-2" />'
    );
  });

  // In a cell of its own, it would push the others along.
  test("keeps an absolute layer out of its cells, over the layers before it and under the rest", () => {
    const at = (x: number, y: number) => ({
      bounds: { x, y, width: 20, height: 20 },
      layout: { positioning: "ABSOLUTE" },
    });
    const layers = {
      ...box(),
      children: [
        node({ id: "1:2", name: "First", layout: { grid: cells[0] } }),
        node({ id: "1:3", name: "Badge", ...at(-8, 4.5) }),
        node({ id: "1:4", name: "Wide", layout: { grid: cells[1] } }),
      ],
    };
    const rules = css(layers);
    expect(rules.slice(0, rules.indexOf("}"))).toContain("position: relative;");
    expect(rules.join(" ")).toContain(
      ".badge { position: absolute; left: -8px; top: 4.5px; }  .wide { grid-column: span 2; position: relative; }"
    );
    const lines = code(layers).map(classes);
    expect(lines[0]).toEndWith(" relative");
    expect(lines.slice(1, -1)).toEqual([
      undefined,
      "absolute left-[-8px] top-[4.5px]",
      "col-span-2 relative",
    ]);
  });

  test("an absolute grid in a grid stays absolute around its own absolute layers", () => {
    const deep = node({ layout: { positioning: "ABSOLUTE" }, bounds: { x: 0, y: 0 } });
    const inner = node({ ...deep, ...box(), id: "1:2", name: "Inner", children: [deep] });
    const rules = css({ ...box(), children: [inner] }).join(" ");
    const own = /\.inner \{(.*?)\}/.exec(rules)![1];
    expect(own.match(/position: \w+/g)).toEqual(["position: absolute"]);
  });

  test("puts a mapped component in its cell with a wrapper, as it may take no classes", () => {
    const mappings = { "1:2": { component: "Card", source: "Card.figma.tsx" } };
    const manual = box({ flow: "MANUAL" }, [cells[1]]);
    (manual.children[0] as SerializedNode).type = "INSTANCE";
    expect(code(manual, { mappings }).slice(1, -1)).toEqual([
      "  {/* Code Connect: Card — Card.figma.tsx */}",
      '  <div className="[grid-column:2_/_span_2] [grid-row:1]">',
      '    <Card data-figma-node="1:2" />',
      "  </div>",
    ]);
  });

  test("read by an older plugin is a grid, and no more is known", () => {
    const older = { styles: { autoLayout: { direction: "GRID", gap: 16 } } };
    expect(css(older)).toEqual([".box {", "display: grid;", "}"]);
    expect(code(older)).toEqual(['<div className="grid" />']);
  });

  test("a layer read on its own has no grid around it, so no cell", () => {
    expect(code({ layout: { grid: cells[1] } })).toEqual(["<div />"]);
  });
});

test("a fill takes its own token, whatever lies under it", () => {
  const solid = { type: "SOLID", color: "#112233" };
  const themed = { ...solid, boundVariables: { color: "V:1" } };
  // Figma lists bound fills without their place, so `fills[0]` is the first bound one.
  const bound = [{ property: "fills[0]", variableId: "V:1", variableName: "color/ink" }];
  const background = (...fills: object[]) =>
    code({ styles: { fills }, design: { boundVariables: bound } }, undefined, "css")[1]?.trim();
  for (const under of [
    { type: "PATTERN" },
    { type: "VIDEO" },
    { type: "SHADER" },
    { type: "HOLOGRAM", unsupported: true },
  ]) {
    expect(background(under, themed)).toBe("background: var(--color-ink);");
  }
  expect(background(solid, themed)).toBe("background: #112233;");
  expect(background({ type: "IMAGE" }, themed)).toBeUndefined();
});

test("CSS gives two layers of one name their own rules", () => {
  const styles = { cornerRadius: 4 };
  const children = [node({ id: "1:2", styles }), node({ id: "1:3", styles })];
  const rules = code({ name: "Row", children }, undefined, "css");
  expect(rules.filter((line) => line.startsWith("."))).toEqual([".box {", ".box-13 {"]);
});

describe("instances", () => {
  const label = node({ id: "4:2", type: "TEXT", characters: "Save" });
  const instance = {
    id: "4:1",
    type: "INSTANCE",
    annotations: [
      { label: "Confirm first", properties: ["fills"] },
      { properties: ["cornerRadius"] },
      {},
    ],
    design: {
      mainComponent: {
        id: "9:1",
        name: "Size=lg",
        setName: "Button",
        description: "Destructive.\nOne per view.",
      },
    },
    children: [label],
  };
  const hints = [
    "{/* component description: Destructive. One per view. */}",
    "{/* annotation: Confirm first [fills] */}",
    "{/* annotation: [cornerRadius] */}",
  ];

  test("an unmapped one is a placeholder naming its component, with its content", () => {
    expect(code(instance)).toEqual([
      "{/* Figma component: Button (Size=lg) — map with Code Connect */}",
      ...hints,
      '<div data-figma-node="4:1">',
      "  <span>Save</span>",
      "</div>",
    ]);
  });

  test("a mapped one is the mapped component, and says where the mapping is", () => {
    const mappings = { "4:1": { component: "Danger", source: "src/*/Danger.figma.tsx" } };
    expect(code(instance, { mappings })).toEqual([
      "{/* Code Connect: Danger — src/* /Danger.figma.tsx */}",
      ...hints,
      '<Danger data-figma-node="4:1">',
      "  <span>Save</span>",
      "</Danger>",
    ]);
    // HTML has no self-closing tags, except void ones.
    expect(code({ ...instance, children: [] }, { mappings }, "html").at(-1)).toBe(
      '<Danger data-figma-node="4:1"></Danger>'
    );
  });
});

test("an exported node is an image, not its paths, with its attributes escaped", () => {
  const icon = node({ id: "5:4", name: 'Say "hi" & <go>', type: "INSTANCE", children: [node({})] });
  const assets = { "5:4": 'a&copy;/"x".svg' };
  const image =
    '  <img src="a&amp;copy;/&quot;x&quot;.svg" alt="Say &quot;hi&quot; &amp; &lt;go&gt;" data-figma-node="5:4" />';
  for (const format of ["react", "html"] as const) {
    expect(code({ children: [icon] }, { assets }, format)).toContain(image);
  }
});

test("design copy can't break out of its text or its comment", () => {
  const text = {
    type: "TEXT",
    characters: "Total < 100 & {user}",
    annotations: [{ label: "a */ b --> c" }],
    design: { styles: { text: { id: "S:1", name: "Heading */ -->\nLarge" } } },
  };
  expect(code(text)).toEqual([
    "{/* annotation: a * / b -- > c */}",
    "{/* text style: Heading * / -- > Large */}",
    "<span>Total &lt; 100 &amp; &#123;user&#125;</span>",
  ]);
});

test("toReact needs no options", () => {
  expect(toReact(node({}))).toBe("<div />");
});

describe("collectTokens", () => {
  const bound = (variableId: string, variableName?: string, property = "fills[0]") => ({
    boundVariables: [{ property, variableId, variableName, collectionName: "Brand" }],
  });

  test("lists each token once, by first use, with every user", () => {
    const tree = node({
      design: bound("V:1", "surface"),
      children: [
        node({
          id: "1:2",
          design: { ...bound("V:2", "Primary"), styles: { text: { id: "S:1", name: "Primary" } } },
        }),
        node({ id: "1:3", design: { ...bound("V:2", "Primary"), styles: { fill: "mixed" } } }),
      ],
    });
    const shared = { collection: "Brand", property: "fills[0]", kind: "variable" };
    expect(collectTokens(tree) as unknown[]).toEqual([
      { ...shared, name: "surface", usedBy: ["1:1"] },
      { ...shared, name: "Primary", usedBy: ["1:2", "1:3"] },
      { name: "Primary", kind: "style", property: "text", usedBy: ["1:2"] },
    ]);
  });

  test("keeps a token whose name never resolved, under its id", () => {
    const [token] = collectTokens(node({ design: bound("V:9", undefined, "opacity") }));
    expect(token).toMatchObject({ name: "V:9", property: "opacity", resolved: false });
    expect(collectTokens(node({}))).toEqual([]);
  });
});
