import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { HTML_IMPORT_DEADLINE_MS } from "../../plugin/src/html-figma/figma/images";
import { REQUEST_TIMEOUT_MS } from "./bridge.js";
import { noMatchHint } from "./fields.js";
import { RELAY_INSTRUCTIONS } from "./instructions.js";
import { toolInputSchemas } from "./schema.js";
import { TOOL_DESCRIPTIONS } from "./tool-descriptions.js";
import {
  callTool,
  fakeNode,
  jsonOf,
  startRelay,
  tempDir,
  textOf,
  toolsOver,
  until,
  type FakePlugin,
} from "./testing/harness.js";
import { VERSION } from "./version.js";

const dir = tempDir({ chdir: true });

/**
 * The tools of a follower process, in front of a real leader and a plugin: what a row expects is
 * what the plugin received, so it survived the handler, the hop and both validations.
 */
let relay: Awaited<ReturnType<typeof startRelay>>;
let plugin: FakePlugin;
let answer: unknown;
let online = true;
let tools: ReturnType<typeof toolsOver>;
const call = (name: string, args: object = {}) => tools.get(name)!.call(args);

beforeAll(async () => {
  relay = await startRelay();
  const query = { fileKey: "k", fileName: "Brand", session: "s", pluginVersion: VERSION };
  plugin = await relay.plugin(query, () => ({ data: answer }));
  tools = toolsOver(
    relay.follower,
    {
      fetchImage: async () => {
        if (!online) throw new Error("offline");
        return Buffer.from("remote");
      },
    },
    relay.port
  );
});
beforeEach(() => {
  plugin.received.length = 0;
  answer = { ok: true };
});
afterAll(() => relay.stop());

const svg = "<svg xmlns='http://www.w3.org/2000/svg'/>";
const fonts = [{ family: "Inter", style: "Bold" }];
const space = {
  ...{ pageId: "0:1", sectionId: "1:2", width: 10, height: 10 },
  ...{ nearNodeId: "1:3", prefer: "below", gap: 50 },
};

// [tool, its arguments, the ids the plugin gets, its params (default: the rest), its request type]
const FORWARDED: Array<[string, object, string[]?, object?, string?]> = [
  ["get_node", { nodeId: "1:2", includePrototype: true }, ["1:2"], { includePrototype: true }],
  ["get_document", {}, undefined, { pageable: true }],
  ["get_document", { cursor: "c=" }, undefined, { cursor: "c=", pageable: true }],
  // Only the relay may ask for parts, and a filtered read is one whole read.
  ["get_document", { pageable: "yes", fields: ["id"] }, undefined, {}],
  ["get_layout_tree", { rootId: "1:2" }, ["1:2"]],
  [
    "get_prototype_connections",
    { nodeId: "I1:2;3:4", maxNodes: 10, includeEmpty: true },
    ["I1:2;3:4"],
    { maxNodes: 10, includeEmpty: true },
  ],
  ["get_prototype_connections", {}],
  ["trace_prototype_flow", { nodeId: "1:2", maxScreens: 4 }, ["1:2"], { maxScreens: 4 }],
  ["set_node_properties", { nodeId: "1:2", visible: false }, ["1:2"], { visible: false }],
  [
    "set_node_properties",
    { nodeId: "1:2", nodeIds: ["3:4", "I1:3;4:5"], x: 1 },
    ["3:4", "I1:3;4:5"],
    { x: 1 },
  ],
  ["duplicate_nodes", { nodeIds: ["1:2"] }, ["1:2"], {}],
  ["reparent_nodes", { nodeIds: ["1:2"], parentId: "3:4" }, ["1:2"], { parentId: "3:4" }],
  ["group_nodes", { nodeIds: ["1:2", "1:3"] }, ["1:2", "1:3"], {}],
  ["delete_nodes", { nodeIds: ["1:2"], confirm: true }, ["1:2"], { confirm: true }],
  ["fit_to_content", { nodeId: "1:1", padding: 4 }, ["1:1"], { padding: 4 }],
  ["distribute_horizontally", { nodeIds: ["1:1", "1:2", "1:3"] }, ["1:1", "1:2", "1:3"], {}],
  ["distribute_vertically", { nodeIds: ["1:1", "1:2", "1:3"] }, ["1:1", "1:2", "1:3"], {}],
  ["align_to_grid", { nodeIds: ["1:1"], gridSize: 8 }, ["1:1"], { gridSize: 8 }],
  [
    "place_below",
    { nodeId: "1:1", relativeToId: "1:2", gap: 3, align: "center" },
    ["1:1"],
    { relativeToId: "1:2", gap: 3, align: "center" },
  ],
  ["place_right_of", { nodeId: "1:1", relativeToId: "1:2" }, ["1:1"], { relativeToId: "1:2" }],
  [
    "duplicate_with_offset",
    { nodeIds: ["1:1"], offsetX: 5, offsetY: -3 },
    ["1:1"],
    { offsetX: 5, offsetY: -3 },
  ],
  [
    "create_svg",
    { source: svg, name: "Logo", parentId: "1:2", x: 4, width: 10 },
    undefined,
    { svgText: svg, name: "Logo", parentId: "1:2", x: 4, width: 10 },
  ],
  ["create_svg", { source: "logo.svg" }, undefined, { svgText: svg }],
  ["create_sticky", { characters: "Idea" }, undefined, { text: "Idea" }],
  ["create_connector", { startX: 0, startY: 0, endNodeId: "1:2", text: "go" }],
  ["find_free_space", space],
  ["find_layers", { nodeId: "1:2", text: "Get" }, ["1:2"], { text: "Get" }],
  ["find_layers", { allPages: true, types: ["TEXT"], details: true }],
  ["file_notes", { action: "append", text: "left: footer" }],
  ["list_fonts", { family: "int", refresh: true }],
  [
    "check_layout",
    { nodeId: "1:2", deep: true, maxFindings: 25 },
    ["1:2"],
    { deep: true, maxFindings: 25 },
  ],
  ["script_helpers", { action: "save", name: "slug", code: "return {};" }],
  ["run_script", { code: "1", use: ["slug"] }],
  ["run_script", { code: "1", fonts: [] }],
  // A script with fonts is its own request type, which a plugin that would ignore them refuses.
  [
    "run_script",
    { code: "1", fonts, fontsOptional: true },
    undefined,
    undefined,
    "run_script_fonts",
  ],
];

// The design system tools: [tool, its ids, its params]. The plugin gets both as they are.
const DESIGN_SYSTEM: Array<
  [string, { nodeId?: string; nodeIds?: string[]; componentId?: string }, object]
> = [
  ["set_node_constraints", { nodeIds: ["1:2", "1:3"] }, { horizontal: "STRETCH" }],
  ["apply_paint_style", { nodeId: "1:2" }, { styleId: "S:1," }],
  ["apply_text_style", { nodeId: "1:2" }, { styleId: "Body" }],
  ["apply_effect_style", { nodeId: "1:2" }, { styleId: "Card" }],
  ["create_component_from_node", { nodeId: "1:2" }, { name: "Button" }],
  ["combine_as_variants", { nodeIds: ["1:2", "1:3"] }, { layout: "GRID", columns: 2 }],
  ["create_variant_matrix", { componentId: "1:2" }, { axes: { Type: ["A", "B"] }, gap: 24 }],
  [
    "add_component_property",
    { componentId: "1:2" },
    { name: "Label", type: "TEXT", defaultValue: "Go", bindTo: ["1:3"] },
  ],
  ["edit_component_property", { componentId: "1:2" }, { property: "Label", defaultValue: "Save" }],
  ["delete_component_property", { componentId: "1:2" }, { property: "Label", confirm: true }],
  ["create_instance", { componentId: "1:2" }, { variant: { State: "Hover" }, parentId: "1:9" }],
  ["set_instance_properties", { nodeId: "1:2" }, { properties: { Label: "Save" } }],
  ["create_variable_collection", {}, { name: "Theme", modes: ["Light", "Dark"] }],
  ["update_variable_collection", {}, { collection: "Theme", addModes: ["Dim"] }],
  [
    "create_variables",
    {},
    {
      collection: "Theme",
      items: [{ name: "bg", type: "COLOR", valuesByMode: { Light: "#fff" } }],
    },
  ],
  ["update_variables", {}, { items: [{ variable: "bg", value: { alias: "surface" } }] }],
  ["delete_variables", {}, { variables: ["bg"], confirm: true }],
  ["bind_variables", { nodeIds: ["1:2"] }, { bindings: { fills: "bg", padding: null } }],
  ["set_variable_mode", { nodeId: "1:2" }, { collection: "Theme", mode: null }],
  ["create_paint_style", {}, { name: "Brand", solid: { hex: "#ff0000" } }],
  [
    "create_text_style",
    {},
    { name: "H1", fontFamily: "Inter", fontStyle: "Bold", fontSize: 28, lineHeightPx: 36 },
  ],
  ["create_effect_style", {}, { name: "Blur", effects: [{ type: "LAYER_BLUR", radius: 4 }] }],
  ["update_style", {}, { style: "H1", fontSize: 30 }],
  ["delete_styles", {}, { styles: ["H1"], confirm: true }],
  ["set_flow_starting_points", {}, { flows: [{ nodeId: "1:2", name: "Main" }] }],
  ["set_layout_sizing", { nodeId: "1:2" }, { horizontal: "FILL" }],
  ["place_in_grid", { nodeId: "1:2" }, { row: 0, column: 2, columnSpan: 2 }],
  ["clear_paints", { nodeIds: ["1:2"] }, { target: "stroke" }],
  ["set_pattern_fill", { nodeIds: ["1:2", "1:3"] }, { sourceNodeId: "1:9", scale: 0.5 }],
  ["set_stroke_properties", { nodeId: "1:2" }, { strokeRightWeight: 1 }],
];
for (const [tool, ids, params] of DESIGN_SYSTEM) {
  const { nodeId, componentId = nodeId, nodeIds = componentId ? [componentId] : undefined } = ids;
  FORWARDED.push([tool, { ...ids, ...params }, nodeIds, params]);
}

describe("what a tool call sends the plugin", () => {
  beforeAll(() => writeFile(dir.file("logo.svg"), svg));

  for (const [name, args, nodeIds, params = args, type = name] of FORWARDED) {
    test(`${name} ${JSON.stringify(args)}`, async () => {
      expect((await call(name, { ...args, fileKey: "k" })).isError).toBeUndefined();
      const [request] = plugin.received;
      expect(request.type).toBe(type);
      expect(request.nodeIds).toEqual(nodeIds);
      expect(request.params ?? {}).toEqual(params);
    });
  }

  // [tool, arguments, what the refusal says]
  test.each<[string, object, string]>([
    ["set_node_properties", { visible: true }, "nodeId"],
    ["set_node_properties", { nodeIds: [], visible: true }, ""],
    ["set_node_properties", { nodeId: "1:2" }, ""],
    ["set_layout_sizing", { horizontal: "FILL" }, "nodeId or nodeIds is required"],
    ["clear_paints", {}, "nodeId or nodeIds is required"],
    ["set_node_constraints", { horizontal: "MIN" }, "nodeId or nodeIds is required"],
    [
      "apply_animation_style",
      { nodeId: "1:2", styleId: "fade", animationStyleData: { direction: "up" } },
      "under props",
    ],
    [
      "create_effect_style",
      { name: "Card", effects: [{ type: "DROP_SHADOW", radius: 4 }] },
      "effects.0.color is required",
    ],
    ["create_connector", { startX: 0, endNodeId: "1:2" }, "startY"],
    ["create_svg", { source: "<html/>" }, "svg"],
    ["generate_diagram", { mermaid: "nonsense" }, "Nothing was drawn. Fix the source"],
    ["search_design_system", { query: "button", fileKey: "" }, "fileKey is empty"],
    ["search_design_system", { query: "button", fileKey: "   " }, "fileKey is empty"],
    ["create_image", { source: "http://127.0.0.1/a.png" }, ""],
  ])("%s %j is refused, and nothing is sent", async (name, args, says) => {
    const result = await call(name, args);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(says);
    expect(plugin.received).toEqual([]);
  });

  test.each<[string, object]>([
    ["set_layout_sizing", { horizontal: "FILL" }],
    ["clear_paints", {}],
    ["set_node_constraints", { horizontal: "MIN" }],
    ["bind_variables", { bindings: { width: "size" } }],
    ["get_screenshot", { raw: true }],
  ])("%s given both nodeId and nodeIds takes every node, once each", async (name, args) => {
    await call(name, { ...args, nodeId: "1:1", nodeIds: ["1:2", "1:1"] });
    expect(plugin.received.map(({ nodeIds }) => nodeIds)).toEqual([["1:1", "1:2"]]);
  });

  test("get_screenshot takes one nodeId, beside an empty list too", async () => {
    for (const more of [{}, { nodeIds: [] }]) {
      await call("get_screenshot", { nodeId: "1:2", raw: true, ...more });
      expect(plugin.received.pop()!.nodeIds).toEqual(["1:2"]);
    }
  });

  test("set_reactions fills in what Figma requires of a navigation", async () => {
    const action = { type: "NODE", destinationId: "1:3" };
    const push = { type: "PUSH", direction: "LEFT" };
    const reaction = { trigger: { type: "ON_CLICK" }, actions: [{ ...action, transition: push }] };
    await call("set_reactions", { nodeId: "1:2", reactions: [reaction] });
    const [{ nodeIds, params }] = plugin.received;
    expect(nodeIds).toEqual(["1:2"]);
    const eased = { ...push, matchLayers: false, easing: { type: "EASE_OUT" }, duration: 0.3 };
    expect((params as any).reactions[0].actions).toEqual([
      { ...action, navigation: "NAVIGATE", transition: eased },
    ]);
  });

  test("set_image_fill loads the image once and sends its bytes to every node", async () => {
    const nodeIds = ["1:2", "1:3"];
    const source = "data:image/png;base64,AAEC";
    const result = await call("set_image_fill", { nodeIds, source, scaleMode: "TILE" });
    expect(result.isError).toBeUndefined();
    expect(plugin.received).toHaveLength(1);
    expect(plugin.received[0]).toMatchObject({ type: "set_image_fill", nodeIds });
    expect(plugin.received[0].params).toEqual({ scaleMode: "TILE", imageBase64: "AAEC" });
  });

  test("a repeated generate_diagram key is answered from the first run", async () => {
    const args = { mermaid: "flowchart LR\nA --> B", requestKey: "d" };
    expect(jsonOf(await call("generate_diagram", args))).toEqual({ ok: true });
    expect(jsonOf(await call("generate_diagram", args))).toEqual({ ok: true, duplicate: true });
    expect(plugin.received).toHaveLength(1);
    expect(plugin.received[0].type).toBe("render_diagram");
    expect(plugin.received[0].params).not.toHaveProperty("requestKey");
  });

  test("create_image places an uploaded image again by its hash, in a layer", async () => {
    answer = { nodeId: "4:7", nodeType: "RECTANGLE", imageHash: "hh" };
    const source = "data:image/png;base64,AAEC";
    expect((await call("create_image", { source })).isError).toBeUndefined();
    const target = { targetNodeId: "4:7", replaceFills: true };
    const again = await call("create_image", { source, ...target });
    expect(jsonOf(again)).toEqual({ ...(answer as object), reused: true });
    expect(plugin.received.map(({ params }) => params)).toEqual([
      { imageBase64: "AAEC" },
      { ...target, imageHash: "hh" },
    ]);
  });
});

describe("fields", () => {
  const tree = {
    ...{ id: "1:2", name: "A", fills: [1] },
    children: [{ id: "1:3", name: "B", fills: [2] }],
  };
  const reads: Array<[string, object]> = [
    ["get_document", {}],
    ["get_node", { nodeId: "1:2" }],
    ["get_selection", {}],
    ["get_layout_tree", { rootId: "1:2" }],
    ["get_variable_defs", {}],
    ["get_styles", {}],
  ];

  test.each(reads)("%s trims its answer to them, in the relay", async (name, args) => {
    answer = tree;
    expect(await call(name, args)).toEqual({
      content: [{ type: "text", text: JSON.stringify(tree) }],
    });
    const trimmed = await call(name, { ...args, fields: ["id"] });
    expect(trimmed.content).toHaveLength(1);
    expect(jsonOf(trimmed)).toEqual({ id: "1:2", children: [{ id: "1:3" }] });
    expect(plugin.received[1].params ?? {}).not.toHaveProperty("fields");
    const none = await call(name, { ...args, fields: ["bogus"] });
    expect(none.content[1]).toEqual({ type: "text", text: noMatchHint(tree) });
  });

  test("a part of a paged read keeps its shape and each layer's id", async () => {
    const card = { id: "1:1", name: "Card", type: "FRAME", children: [{ id: "2:1", name: "T" }] };
    const part = {
      ...{ paged: true, rootId: "0:1", cursor: "next=", note: "Part of a read" },
      nodes: [{ parentId: "0:1", index: 0, node: card }],
    };
    answer = part;
    expect(jsonOf(await call("get_document"))).toEqual(part);
    const trimmed = await call("get_document", { fields: ["name"], cursor: "prev=" });
    expect(jsonOf(trimmed)).toEqual({
      ...part,
      nodes: [{ ...part.nodes[0], node: { id: "1:1", name: "Card", children: [{ name: "T" }] } }],
    });
    const none = await call("get_document", { fields: ["nope"], cursor: "prev=" });
    expect(textOf(none)).toContain(noMatchHint(card));
  });

  test("only the two paged reads take a cursor, and none lets an agent ask for parts", () => {
    const names = Object.keys(toolInputSchemas) as Array<keyof typeof toolInputSchemas>;
    const taking = (field: string) =>
      names.filter((name) => field in (tools.get(name)!.shape as object));
    expect(taking("cursor")).toEqual(["get_document", "get_design_context"]);
    expect(taking("pageable")).toEqual([]);
  });
});

describe("import_html_layers", () => {
  const page = (more = {}) => ({
    ...{ type: "FRAME", relaySerializer: 1, relaySkipped: { gradient: 1 } },
    children: [
      { type: "FRAME", fills: [{ type: "IMAGE", url: "data:image/png;base64,AAEC" }] },
      { type: "FRAME", fills: [{ type: "IMAGE", url: "https://flaky.example/a.png" }] },
      // Long CJK text: the /rpc body arrives in many chunks, some ending inside a character.
      { type: "TEXT", characters: "漢字のテキスト".repeat(40_000) },
    ],
    ...more,
  });
  const write = (layers: object) => writeFile(dir.file("page.json"), JSON.stringify(layers));

  test("sends the images, the report and the text; the same key and file is a duplicate", async () => {
    await write(page());
    online = false;
    const args = { source: "page.json", requestKey: "page" };
    expect(jsonOf(await call("import_html_layers", args))).toEqual({ ok: true });
    const { params } = plugin.received[0];
    expect(Object.keys(params).sort()).toEqual(["layers", "relayReport"]);
    const [embedded, flaky, text] = params.layers.children;
    expect(params.layers.relayImages).toEqual({ i0: "AAEC" });
    expect([embedded.fills, flaky.fills]).toEqual([[{ type: "IMAGE", relayImageRef: "i0" }], []]);
    expect(text).toEqual(page().children[2]);
    expect(params.layers.relaySkipped).toEqual({ gradient: 1 });
    expect(params.relayReport).toEqual({
      skipped: { "image-not-loaded": 1 },
      notes: [expect.stringContaining("Image not loaded (https://flaky.example/a.png)")],
    });
    // The retry loads the flaky image this time; it is still the same call.
    online = true;
    const retry = await call("import_html_layers", args);
    expect(jsonOf(retry)).toEqual({ ok: true, duplicate: true });
    // Other params or another file under that key are not.
    const renamed = await call("import_html_layers", { ...args, name: "Other" });
    await write(page({ name: "v2" }));
    for (const other of [renamed, await call("import_html_layers", args)]) {
      expect(textOf(other)).toContain("with different parameters");
    }
    expect(plugin.received).toHaveLength(1);
  });

  test("JSON made without the relay's serializer gets a note naming where to get it", async () => {
    await write({ type: "FRAME" });
    await call("import_html_layers", { source: "page.json" });
    const { note } = plugin.received[0].params.relayReport;
    expect(note).toContain(`${relay.url}/html-to-figma.js`);
    expect(note).toContain("htmlFigma.htmlToFigmaAsync('body')");
    await write({ type: "FRAME", relaySerializer: 1 });
    await call("import_html_layers", { source: "page.json" });
    expect(plugin.received[1].params).not.toHaveProperty("relayReport");
  });

  // [the plugin's version, whether the page has images, whether it is sent]
  test.each<[string | undefined, boolean, boolean]>([
    ["0.14.0", true, false],
    [undefined, true, false],
    ["0.14.0", false, true],
    [VERSION, true, true],
  ])("with plugin %s and images %p", async (pluginVersion, hasImages, sends) => {
    await write(hasImages ? page() : { type: "FRAME" });
    const node = fakeNode();
    const listFiles = async () => ({
      files: [{ fileKey: "relay-a", fileName: "A", pluginVersion }],
      serverVersion: VERSION,
    });
    const args = { source: "page.json" };
    const result = await callTool(node, "import_html_layers", args, { listFiles } as any);
    expect(node.sent).toHaveLength(sends ? 1 : 0);
    if (sends && hasImages) expect(node.sent[0].fileKey).toBe("relay-a");
    if (!sends)
      expect(textOf(result)).toMatch(
        /Nothing was sent.*[Rr]elaunch|[Rr]elaunch.*Nothing was sent/s
      );
  });

  // A keyed retry whose (often temporary) source file is gone is answered from the stored job.
  describe("retried without its source file", () => {
    const retry = async (stored: () => any) => {
      const node = fakeNode(stored);
      const args = { source: "gone.json", fileKey: "f", requestKey: "k" };
      const result = await callTool(node, "import_html_layers", args);
      // Held to this file and this tool, so no other job is marked read.
      expect(node.sent).toEqual([
        {
          ...{ type: "get_job", nodeIds: undefined, params: { requestKey: "k" }, fileKey: "f" },
          options: expect.objectContaining({ storedJobOf: "import_html_layers" }),
        },
      ]);
      return result;
    };
    const job = { state: "done", tool: "import_html_layers", jobId: "j1", data: { ok: true } };

    test("answers the stored job, keeping the relay's notice about it", async () => {
      const result = await retry(() => ({ data: job, notice: "Held by another run." }));
      expect(result.isError).toBeUndefined();
      expect(textOf(result)).toContain("stored record of job j1");
      expect(textOf(result)).toContain("Held by another run.");
    });

    test.each<[string, () => any]>([
      ["no stored job", () => ({ data: { state: "none" } })],
      ["an expired one", () => ({ data: { ...job, state: "expired" } })],
      ["another tool's", () => ({ data: { ...job, tool: "run_script" } })],
      ["an error", () => ({ data: job, error: "x" })],
      ["a failed lookup", () => Promise.reject(new Error("Leader returned status 500"))],
    ])("%s leaves the missing source as the error", async (_name, stored) => {
      const result = await retry(stored);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe("Layers source not found: gone.json");
    });
  });

  // The relay stops waiting without telling the plugin, so an import must stop itself first, with
  // room for one Figma call already in flight (about 10 s) and the reply.
  test("its deadline in Figma stays under the relay's own wait", () => {
    expect(HTML_IMPORT_DEADLINE_MS + 20_000).toBeLessThanOrEqual(REQUEST_TIMEOUT_MS);
  });

  test("a file: url is loaded from the working directory", async () => {
    await writeFile(dir.file("pic.png"), "local");
    const url = pathToFileURL(dir.file("pic.png")).href;
    await write({ type: "FRAME", fills: [{ type: "IMAGE", url }] });
    await call("import_html_layers", { source: "page.json" });
    await rm(dir.file("pic.png"));
    expect(plugin.received[0].params.layers.relayImages).toEqual({ i0: "bG9jYWw=" });
  });
});

describe("list_files", () => {
  test("answers the files as JSON, then the version lines; a follower asks the leader", async () => {
    const expected = { fileKey: "k", fileName: "Brand", pluginVersion: VERSION };
    const result = await call("list_files");
    expect(result.content).toHaveLength(2);
    expect(jsonOf(result)).toEqual([expect.objectContaining(expected)]);
    expect(result.content[1]).toEqual({ type: "text", text: `Relay server v${VERSION}` });
    expect(jsonOf(result)[0]).not.toHaveProperty("hasNotes");
    for (const hasNotes of [true, false]) {
      plugin.send({ type: "relay-file-state", hasNotes });
      await until(() => relay.bridge.listConnectedFiles()[0].hasNotes === hasNotes);
      expect(jsonOf(await call("list_files"))[0].hasNotes).toBe(hasNotes);
    }
  });

  test("a plugin that sent no version is warned about", async () => {
    const files = [{ fileKey: "k1", fileName: "Brand", editorType: "figma" as const }];
    const result = await callTool(fakeNode(undefined, files), "list_files");
    expect(jsonOf(result)).toEqual(files);
    expect(textOf(result)).toContain("older than 0.12.0");
  });
});

describe("what an agent is told", () => {
  const sentences = (text: string) => text.split(/(?<=\.)\s+(?=[A-Z`])/);

  test("all 104 tools are registered, each with its description", () => {
    expect([...tools.keys()].sort()).toEqual(Object.keys(TOOL_DESCRIPTIONS).sort());
    expect(tools.size).toBe(104);
    for (const { description } of tools.values()) expect(description.length).toBeGreaterThan(20);
  });

  // Where the relay is narrower than Figma's own server, the first sentence says so.
  test.each<[string, RegExp[]]>([
    ["import_html_layers", [/design editor/, /JSON file/, /working directory/]],
    ["generate_diagram", [/FigJam (boards )?only/, /subset of Mermaid|Mermaid subset/]],
    ["run_script", [/restricted/i, /dynamic-page/, /no network/i, /no rollback/i]],
    ["file_notes", [/20000/, /per plugin/, /not Figma comments/, /append and replace/, /Dev Mode/]],
    ["add_code_connect_map", [/local \*\.figma\.tsx file/, /publishes nothing to Figma/]],
  ])("%s says first where it is narrower", (name, limits) => {
    const [first] = sentences(tools.get(name)!.description);
    for (const limit of limits) expect(first).toMatch(limit);
  });

  test.each<[string, Array<string | RegExp>]>([
    ["generate_diagram", [/progress .* only when drawing ends/]],
    [
      "run_script",
      [
        ...[/still runs? in Figma/, /load .*fonts? once/i, /do not await .* loop/i],
        ...["create_image", "requestKey", /creates? layers/, "Work incrementally"],
      ],
    ],
    [
      "get_screenshot",
      ["before 0.13.0", "must pass raw: true", "a later image that fits as it is"],
    ],
    [
      // A same-name copy passes any check by name or node: only the user can tell.
      "list_files",
      [
        "a copy whose name is still the one stored with the copied id can take",
        "open with its plugin not running",
        "no file id that survives a copy",
        "ask the user which file is open and that no copy of it is",
        "a duplicate whose name differs from the name stored with its id",
        "an edit sent without a fileKey",
        "even for a key list_files just returned",
      ],
    ],
  ])("%s explains its traps", (name, phrases) => {
    for (const phrase of phrases) expect(tools.get(name)!.description).toMatch(phrase);
  });

  test("the instructions sent on connect hold the core rules, in 2,500 characters", () => {
    expect(RELAY_INSTRUCTIONS.length).toBeLessThanOrEqual(2500);
    for (const phrase of [
      ...[
        "list_files",
        "call find_layers",
        "check_layout",
        "create_image",
        "save_screenshots",
        "minimised",
      ],
      ...["load fonts once", "still running", "docs/guides/agent-guide.md", "hasNotes: true"],
      "before a re-run, make sure it ended and the open file is no copy, then inspect",
      ...["before re-sending", "whose relay plugin is connected", "can take that file's key"],
      "ask the user which file is open and that no copy of it is",
    ]) {
      expect(RELAY_INSTRUCTIONS).toContain(phrase);
    }
  });
});
