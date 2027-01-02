import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import type { SerializedNode } from "./codegen/tokens.js";
import { composeDesignContext, type DesignContextInput } from "./design-context.js";
import { callTool, fakeNode, tempDir, textOf, type Sent } from "./testing/harness.js";
import { png, toBase64 } from "./testing/images.js";

const dir = tempDir({ chdir: true });

const node = (id: string, name: string, more: object = {}): any => ({
  ...{ id, name, type: "FRAME", styles: { fills: [] } },
  ...more,
});
const card = node("1:1", "Card", {
  styles: { fills: [{ type: "SOLID", color: "#101820", boundVariables: { color: "V:1" } }] },
  design: {
    boundVariables: [{ property: "fills[0]", variableId: "V:1", variableName: "color/surface" }],
  },
});

describe("the reply", () => {
  const compose = (tree: object, more: Partial<DesignContextInput> = {}) =>
    composeDesignContext({ tree: tree as SerializedNode, format: "react", assets: [], ...more });
  const textFor = (...args: Parameters<typeof compose>) => textOf({ content: compose(...args) });

  test("notes, mappings, code, tokens and assets, in that order, then the screenshot", () => {
    const icon = node("1:2", "icon/search", { type: "VECTOR" });
    icon.styles.fills = [{ type: "SOLID", color: "#123456" }];
    const file = "assets/icon-search.svg";
    const content = compose(
      { ...card, children: [icon, node("1:3", "Save")] },
      {
        notes: ["A caveat."],
        assets: [{ nodeId: "1:2", nodeName: "icon/search", file, format: "SVG", bytes: 1 }],
        mappings: {
          "1:3": {
            ...{ component: "Button", fileKey: "k", nodeId: "7:7", props: [] },
            ...{ source: "src/Button.figma.tsx", importPath: "src/Button" },
          },
        },
        screenshot: "AAAA",
      }
    );
    expect(content[1]).toEqual({ type: "image", data: "AAAA", mimeType: "image/png" });
    const text = textOf({ content });
    const order = [
      "A caveat.",
      "## Code Connect mappings",
      "- `1:3` Save → `Button` from `src/Button` — mapping in `src/Button.figma.tsx`",
      "## Reference code (react)",
      "var(--color-surface)",
      `<img src="${file}"`,
      "## Design tokens",
      "- `color/surface` (variable, fills[0]) — used by 1 node(s)",
      "## Exported assets",
      "do not hand-write `<svg>`",
      `- \`${file}\` — icon/search (1:2)`,
    ].map((part) => text.indexOf(part));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order[0]).toBe(0);
    expect(text).not.toContain("#123456");
  });

  test("only the sections it has something for", () => {
    expect(textFor(node("1:1", "Plain")).match(/^## .*/gm)).toEqual(["## Reference code (react)"]);
  });

  // The code falls back to the raw value for these, so they are no tokens to map.
  test("references whose name never resolved are listed apart from tokens", () => {
    const boundVariables = [
      { property: "fills[0]", variableId: "VariableID:abc/1:2" },
      { property: "strokes[0]", variableId: "V:2", variableName: "color/border" },
    ];
    const [tokens, unresolved] = textFor({ ...card, design: { boundVariables } })
      .split("## Design tokens")[1]
      .split("## Unresolved references");
    expect(tokens).toContain("color/border");
    expect(tokens).not.toContain("VariableID:abc/1:2");
    expect(unresolved).toContain("VariableID:abc/1:2");
  });

  // Silence would read as "there are no icons" and "no component exists".
  test("says what depth may hide, and that library instances can't be matched", () => {
    const closed = node("1:9", "Button", { type: "INSTANCE", childCount: 2 });
    expect(textFor({ ...card, children: [closed] }, { assetDir: "assets" })).toStartWith(
      "1 container was collapsed at depth; icons inside were not exported."
    );
    expect(textFor({ ...card, children: [closed] })).not.toContain("collapsed");

    const design = { mainComponent: { id: "9:1", name: "Button", remote: true } };
    const remote = node("2:2", "Save", { type: "INSTANCE", design });
    expect(textFor({ ...card, children: [remote] })).toStartWith(
      "1 instance comes from a library."
    );
    const mapped = {
      component: "B",
      fileKey: "L",
      nodeId: "1:1",
      source: "b.figma.tsx",
      props: [],
    };
    expect(textFor(remote, { mappings: { "2:2": mapped } })).not.toContain("from a library");
  });

  test("a reply too long is cut, and says so", () => {
    const children = Array.from({ length: 5000 }, (_, i) => ({ ...card, id: `9:${i}` }));
    expect(textFor({ ...card, children })).toEndWith(
      "[truncated at 200000 characters — request a smaller node or a lower depth]"
    );
  });

  test("a part too long drops whole blocks from its end and names them", () => {
    const nodes = Array.from({ length: 30 }, (_, index) => {
      const characters = "word ".repeat(2000);
      const item = node(`1:${index}`, `Paragraph ${index}`, { type: "TEXT", characters });
      return { parentId: "0:1", index, node: item };
    });
    const tree = { id: "", name: "", type: "PART", children: nodes.map((item) => item.node) };
    const text = textFor(tree, { part: { nodes, cursor: "next=" } });
    expect(text.length).toBeLessThan(202_000);
    const kept = text.match(/^### /gm)!.length;
    expect(kept).toBeGreaterThan(10);
    expect(text.match(/^```$/gm)).toHaveLength(kept * 2);
    const cut = /^Cut from this part: (.*)$/m.exec(text)![1];
    expect(cut).toStartWith(`Paragraph ${kept} (1:${kept}), `);
    expect(cut).toEndWith("Paragraph 29 (1:29); read them with get_design_context nodeId <id>");
    expect(text).not.toContain("[truncated");
    expect(text).toEndWith("\n\nMore: call get_design_context again with cursor next=");
  });
});

const screen = {
  fileKey: "k-brand",
  fileName: "Brand Kit",
  session: "s1",
  notice: "Used another.",
};
const from = (tree: object, more: object = {}) => ({
  data: { context: [tree], ...more },
  ...screen,
});
const shot = (bytes = png(20, 10)) => ({ data: { exports: [{ base64: toBase64(bytes) }] } });

/** The tool over a plugin that answers a tree, then each export. */
async function read(
  tree: object,
  args: object = {},
  exported: (sent: Sent) => any = () => ({ ...shot(), ...screen }),
  imageRunner?: any
) {
  const fake = fakeNode((sent) => (sent.type === "get_design_context" ? tree : exported(sent)));
  const result = await callTool(fake, "get_design_context", args, { imageRunner });
  return { ...result, text: textOf(result), sent: fake.sent };
}

describe("everything comes from the file that gave the tree", () => {
  test("the later requests are held to it, and its notice is shown once", async () => {
    const icon = node("1:2", "icon/search", { type: "VECTOR" });
    const label = node("1:4", "Title", { type: "TEXT", characters: "Hi" });
    const tree = from({ ...card, children: [icon, label] });
    const args = { nodeId: "1:1", depth: 3, assetDir: "out", fileKey: "stale" };
    const { sent, content, text } = await read(tree, args, ({ params }) =>
      params.format === "SVG"
        ? {
            data: { exports: [{ nodeId: "1:2", nodeName: "icon/search", base64: "PHN2Zy8+" }] },
            ...screen,
          }
        : { ...shot(), ...screen }
    );
    expect(sent[0]).toMatchObject({
      ...{ nodeIds: ["1:1"], params: { pageable: true, depth: 3 }, fileKey: "stale" },
    });
    expect(sent[0].options).toBeUndefined();
    expect(sent.slice(1)).toMatchObject([
      { type: "get_screenshot", nodeIds: ["1:2"], params: { format: "SVG" } },
      {
        nodeIds: ["1:1"],
        params: { format: "PNG", scale: 2, clip: true, fit: "single" },
      },
    ]);
    for (const { fileKey, options } of sent.slice(1)) {
      expect(fileKey).toBe("k-brand");
      expect(options).toMatchObject({ exact: true, session: "s1" });
    }
    expect(text).toContain("## Exported assets");
    expect(content.map(({ type }) => type)).toEqual(["text", "image", "text"]);
    expect(content.at(-1)).toEqual({ type: "text", text: "Used another." });
  });

  // An older relay names no file, or no session: a copy could answer.
  test("when that file is not certain, nothing more is asked for", async () => {
    for (const [answer, why] of [
      [{ fileKey: undefined }, "did not say which file sent this tree"],
      [{ session: undefined }, "did not say which plugin session of k-brand sent this tree"],
    ] as const) {
      const { sent, text, isError } = await read({ ...from(card), ...answer }, { assetDir: "out" });
      expect(isError).toBeUndefined();
      expect(sent).toHaveLength(1);
      expect(text).toStartWith(`Screenshot and assets skipped: the relay ${why}`);
      expect(text).toContain("## Reference code");
    }
  });
});

test("nothing selected, or a plugin error, is the answer", async () => {
  const nothing = await read({ data: { context: [] }, ...screen });
  expect(nothing.isError).toBe(true);
  expect(nothing.text).toBe(
    "Nothing to describe — select a node in Figma, or pass nodeId.\nUsed another."
  );
  expect(await read({ error: "No such node" })).toMatchObject({
    isError: true,
    text: "No such node",
  });
});

test("of several selected layers, it says which one is described", async () => {
  const tree = { data: { context: [card, node("1:9", "Other")] }, ...screen };
  expect((await read(tree)).text).toStartWith(
    "2 nodes are selected; only Card (1:1) is described. Pass nodeId for the others."
  );
});

test("mappings: found by the file that answered; what can't be read is said", async () => {
  await mkdir(dir.file("ui"));
  const url = "https://www.figma.com/design/k-brand/Kit?node-id=7-7";
  await writeFile(
    dir.file("ui/Button.figma.tsx"),
    `import { Button } from "./Button";\nfigma.connect(Button, "${url}", {});`
  );
  const design = { mainComponent: { id: "7:7", name: "Button" } };
  const { text } = await read(from(node("1:1", "Save", { type: "INSTANCE", design })));
  expect(text).toContain("- `1:1` Save → `Button`");
  await writeFile(dir.file("ui/Broken.figma.tsx"), `figma.connect(Button, "not a url", {});`);
  expect((await read(from(card))).text).toMatch(
    /^Some Code Connect mappings could not be read, .*:\n.*Broken\.figma\.tsx/
  );
  const named = { ...from(card), fileKey: "relay-1", matchedBy: "name" };
  expect((await read(named, { fileKey: "Brand Kit" })).text).toContain(
    'Code Connect mappings were not looked up: "Brand Kit" is this file\'s name'
  );
});

describe("the screenshot and assets never cost the tree", () => {
  test("a failed export is a note", async () => {
    const icon = node("1:2", "icon/search", { type: "VECTOR" });
    for (const exported of [
      () => ({ error: "closed", ...screen }),
      () => Promise.reject(new Error("closed")),
    ]) {
      const tree = from({ ...card, children: [icon] });
      const { text, content } = await read(tree, { assetDir: "out" }, exported);
      expect(text).toMatch(/^Assets unavailable: .*closed.*\.\nScreenshot unavailable: closed\./);
      expect(text).toContain("## Reference code");
      expect(content).toHaveLength(2);
    }
    const empty = await read(from(card), {}, () => ({ data: { exports: [] }, ...screen }));
    expect(empty.text).toStartWith("Screenshot unavailable: the export returned nothing.");
  });

  const big = png(3000, 1500);
  const withRunner = async (bytes: Uint8Array, run: () => Promise<object>) => {
    let held = 0;
    let runs = 0;
    const reserve = () => (held++, { release: () => held-- });
    const runner = { reserve, run: () => (runs++, run()) };
    const result = await read(from(card), {}, () => ({ ...shot(bytes), ...screen }), runner);
    expect(held).toBe(0);
    const images = result.content.flatMap((block) => (block.type === "image" ? [block.data] : []));
    return { ...result, images, runs };
  };

  // An older plugin ignores `fit`.
  test("one over the per-image limit is shrunk, or left out", async () => {
    const small = { bytes: png(2000, 1000), width: 2000, height: 1000 };
    const shrunk = await withRunner(big, async () => small);
    expect(shrunk.images).toEqual([toBase64(small.bytes)]);
    expect(shrunk.text).toStartWith("The screenshot was shrunk to 2000×1000 to fit");
    const heavy = Uint8Array.from([...png(800, 600), ...new Uint8Array(1_500_000)]);
    for (const bytes of [big, heavy]) {
      const left = await withRunner(bytes, () => Promise.reject(new Error("helper stopped")));
      expect(left.images).toEqual([]);
      expect(left.text).toStartWith("Screenshot left out: it is over the per-image limit");
    }
    const huge = await withRunner(png(8000, 6000), async () => small);
    expect([huge.runs, huge.images.length]).toEqual([0, 0]);
    expect(huge.text).toStartWith("Screenshot left out: too large to shrink (8000×6000 px");
  });

  test("with every image place taken it isn't asked for", async () => {
    const full = {
      reserve() {
        throw new Error("The relay is busy");
      },
    };
    const { sent, text } = await read(from(card), {}, undefined, full);
    expect(sent).toHaveLength(1);
    expect(text).toStartWith("Screenshot left out: the relay is busy with other images.");
  });
});

describe("a read in parts", () => {
  const paged = (nodes: object[], more: object = {}) => ({
    data: { paged: true, rootId: "0:1", rootCount: 1, nodes, note: "…", ...more },
    ...screen,
  });
  const nodes = [
    { parentId: null, index: 0, node: node("0:1", "Page root", { type: "PAGE" }), split: true },
    { parentId: "0:1", index: 0, node: node("1:1", "First", { children: [node("2:1", "In")] }) },
    { parentId: "0:1", index: 1, node: node("1:2", "Second") },
  ];

  test("each item is a block that says where it goes; the end says how to go on", async () => {
    const { text, sent } = await read(paged(nodes, { cursor: "next=" }));
    expect(text.match(/^### .*/gm)).toEqual([
      "### Page root (0:1) — the root; split: its children follow as blocks of their own",
      "### First (1:1) — child 0 of 0:1",
      "### Second (1:2) — child 1 of 0:1",
    ]);
    expect(text.match(/^```$/gm)).toHaveLength(6);
    expect(text).toContain("More: call get_design_context again with cursor next=\n");
    // get_screenshot refuses pages.
    expect(sent).toHaveLength(1);
  });

  test("a later part sends the cursor and takes no screenshot; the last ends without More", async () => {
    const { text, sent } = await read(paged(nodes.slice(2)), { cursor: "c1=" });
    expect(sent.map(({ params }) => params)).toEqual([{ pageable: true, cursor: "c1=" }]);
    expect(text).toContain("Second");
    expect(text).not.toContain("More: call");
  });

  test("an edit that ran meanwhile says to start over", async () => {
    const { text } = await read(paged(nodes, { editRunning: true }));
    expect(text).not.toContain("More: call");
    expect(text).toMatch(/An edit was running in Figma while this part was read.*without a cursor/);
  });

  test("one whole root in this shape reads exactly like an unpaged reply", async () => {
    const whole = await read({ data: { context: [card, node("1:9", "Other")] }, ...screen });
    const item = { parentId: null, index: 0, node: card };
    const same = await read(paged([item], { rootId: "1:1", rootCount: 2 }));
    expect(same.content).toEqual(whole.content);
  });
});
