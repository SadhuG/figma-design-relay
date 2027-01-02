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

test("a fill CSS can't draw doesn't hide the colour beside it", () => {
  const solid = { type: "SOLID", color: "#112233" };
  const css = (fills: object[], property = "fills[1]") =>
    code(
      {
        styles: { fills },
        design: { boundVariables: [{ property, variableId: "V:1", variableName: "color/ink" }] },
      },
      undefined,
      "css"
    );
  const themed = [".box {", "  background: var(--color-ink);", "}"];
  expect(css([{ type: "PATTERN" }, solid])).toEqual(themed);
  expect(css([{ type: "VIDEO" }, solid])).toEqual(themed);
  expect(css([{ type: "SHADER" }, solid])).toEqual(themed);
  expect(css([{ type: "HOLOGRAM", unsupported: true }, solid])).toEqual(themed);
  // The variable belongs to another fill, so this one keeps its own colour.
  expect(css([{ type: "PATTERN" }, solid], "fills[0]")).toEqual([
    ".box {",
    "  background: #112233;",
    "}",
  ]);
  expect(css([{ type: "IMAGE" }, solid])).toEqual([""]);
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
