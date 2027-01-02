import { describe, expect, test } from "bun:test";
import { canonicalParamsHash } from "./jobs.js";
import { shapeOf, toolInputSchemas, validateRpc, type ToolName } from "./schema.js";

type Params = Record<string, unknown>;
const many = (count: number) => Array.from({ length: count }, (_, i) => `f${i}`);
const chars = (count: number) => "x".repeat(count);
const font = { family: "Inter", style: "Bold" };
const mapping = { component: "Button", importPath: "./Button", file: "ui/Button.figma.tsx" };
const ends = { startNodeId: "1:1", endNodeId: "1:2" };
const spot = { width: 10, height: 10 };

const shadow = { type: "DROP_SHADOW", color: "#000000", offset: { x: 0, y: 4 }, radius: 8 };
const noise = { type: "NOISE", noiseType: "MONOTONE", color: "#000", noiseSize: 2, density: 0.5 };
const texture = { type: "TEXTURE", noiseSize: 3, radius: 10, clipToShape: true };
const glass = {
  ...{ type: "GLASS", radius: 6, depth: 40, refraction: 0.9, dispersion: 0.3 },
  ...{ lightIntensity: 0.8, lightAngle: -45 },
};
const fade = {
  ...{ type: "LAYER_BLUR", blurType: "PROGRESSIVE", startRadius: 0, radius: 20 },
  ...{ startOffset: { x: 0.5, y: 0 }, endOffset: { x: 0.5, y: 1 } },
};
const without = ({ ...fields }: Params, key: string) => (delete fields[key], fields);
/** The effects every effect setter takes, and what it refuses with the field it names. */
const EFFECTS = {
  keeps: [
    [],
    [
      { type: "LAYER_BLUR", radius: 4 },
      { type: "BACKGROUND_BLUR", radius: 4, visible: false },
    ],
    [shadow, { ...shadow, type: "INNER_SHADOW", opacity: 0.2, spread: -2, blendMode: "SCREEN" }],
    [{ ...shadow, showShadowBehindNode: false, boundVariables: { color: "VariableID:1:2" } }],
    [fade, { ...glass, visible: false }, texture],
    [noise, { ...noise, noiseSizeVector: { x: 2, y: 5 }, noiseSize: 100, opacity: 0.4 }],
    [{ ...noise, noiseType: "DUOTONE", secondaryColor: "#ffffff", secondaryOpacity: 0.5 }],
    [{ ...without(noise, "color"), noiseType: "MULTITONE", opacity: 0.5, colorOpacity: 0.4 }],
    [{ type: "SHADER", id: "S:1", properties: { "1:0": 0.5 } }],
  ],
  refuses: [
    [[without(shadow, "color")], "effects.0.color is required"],
    [[without(glass, "refraction")], "effects.0.refraction is required"],
    [[shadow, { ...glass, refraction: 1.2 }], "effects.1.refraction"],
    [[{ ...glass, depth: 101 }], "effects.0.depth: Figma cuts this to 100"],
    [[{ ...noise, noiseSize: 101 }], "effects.0.noiseSize: Figma cuts this to 100"],
    [[{ ...noise, density: 1.1 }], "effects.0.density"],
    [[without(noise, "color")], "effects.0.color is required"],
    [[without(noise, "noiseType")], "effects.0.noiseType is required"],
    [[{ ...noise, noiseType: "DUOTONE" }], "effects.0.secondaryColor is required"],
    [[{ ...noise, noiseType: "MULTITONE" }], "effects.0.opacity is required"],
    [[without(fade, "endOffset")], "effects.0.endOffset is required"],
    [[without(texture, "clipToShape")], "effects.0.clipToShape is required"],
    [[{ type: "SHADER" }], "effects.0.id is required"],
    [[glass, shadow, glass], "effects.2.type: A layer takes one GLASS effect"],
    [[texture, texture], "effects.1.type: A layer takes one TEXTURE effect"],
    [[{ type: "HOLOGRAM", unsupported: true }], "effects.0.type: The relay can't write HOLOGRAM"],
  ] as Array<[object[], string]>,
};

/**
 * Params on their way from a follower to the plugin: what arrives unchanged, and what is refused
 * (with what the refusal mentions). Both lists sit just inside and just outside each limit.
 */
const RPC: Array<{
  tool: string;
  ids?: string[];
  base?: Params;
  keeps?: Params[];
  refuses?: Array<Params | [Params, string]>;
}> = [
  { tool: "get_node", ids: ["4029:12345"], keeps: [{ includePrototype: true }] },
  { tool: "get_design_context", ids: ["4029:12345"], refuses: [{ format: "vue" }, { depth: -1 }] },
  {
    tool: "get_design_context",
    keeps: [
      { depth: 3, format: "css", assetDir: "assets" },
      { pageable: true, depth: 0 },
    ],
    refuses: [{ cursor: chars(16_385) }, { cursor: "" }],
  },
  {
    tool: "get_document",
    // The plugin's cap on the cursors it hands out.
    keeps: [{ pageable: true, cursor: "c=" }, { cursor: chars(16_384) }],
    refuses: [{ cursor: chars(16_385) }, { cursor: "" }, { pageable: "yes" }],
  },
  {
    tool: "run_script",
    base: { code: "return 1" },
    keeps: [
      { fonts: [font], fontsOptional: true, requestKey: chars(128) },
      { fonts: many(50).map((family) => ({ family, style: "R" })) },
      { use: many(5) },
      { code: chars(100_000) },
    ],
    refuses: [
      ...[{ code: undefined }, { code: "" }, { requestKey: "" }, { requestKey: chars(129) }],
      ...[{ use: many(6) }, { use: ["Bad"] }, { fonts: [{ family: "Inter", style: "" }] }],
      { fonts: many(51).map((family) => ({ family, style: "R" })) },
      [{ code: chars(100_001) }, "100000"],
    ],
  },
  { tool: "run_script_fonts", keeps: [{ code: "1", fonts: [font] }], refuses: [{ fonts: [font] }] },
  { tool: "list_fonts", keeps: [{}, { family: "inter", refresh: true }] },
  {
    tool: "script_helpers",
    keeps: [
      { action: "save", name: "slug-tools", code: chars(50_000) },
      ...[{ action: "list" }, { action: "delete", name: "slug-tools" }],
    ],
    refuses: [
      { action: "nope" },
      { action: "save", name: "a", code: chars(50_001) },
      ...["Upper", "1a", "a b", chars(41)].map((name) => ({ action: "save", name, code: "x" })),
    ],
  },
  {
    tool: "file_notes",
    keeps: [
      { action: "read" },
      { action: "replace", text: "" },
      { action: "append", text: chars(4000) },
    ],
    refuses: [{}, { action: "nope" }, { action: "append", text: chars(4001) }],
  },
  {
    tool: "check_layout",
    ids: ["1:2"],
    keeps: [{}, { deep: true, maxFindings: 200 }],
    refuses: [{ maxFindings: 0 }, { maxFindings: 201 }],
  },
  {
    tool: "set_auto_layout",
    ids: ["1:2"],
    keeps: [
      {
        layoutMode: "GRID",
        gridColumns: [80, "1fr", "0.5fr", "hug"],
        gridRows: ["12.5fr", "0.001fr"],
      },
      { gridColumnGap: 0, gridRowGap: 12 },
      { gridColumns: many(100).map(() => 10) },
      { primaryAxisAlignItems: "SPACE_EVENLY" },
      { primaryAxisAlignItems: "SPACE_AROUND" },
    ],
    refuses: [
      ...[
        0,
        -1,
        "0fr",
        "0.0fr",
        "fr",
        "1px",
        "auto",
        "1 fr",
        "HUG",
        0.0004,
        "0.0004fr",
        2e6,
        `${"9".repeat(310)}fr`,
      ].map((track): [Params, string] => [{ gridColumns: [track] }, '"1fr"']),
      { gridColumns: [] },
      { gridRows: many(101).map(() => 10) },
      ...[{ gridColumnGap: -1 }, { gridRowGap: -1 }, { primaryAxisAlignItems: "EVENLY" }],
    ],
  },
  {
    tool: "place_in_grid",
    ids: ["1:2"],
    keeps: [
      { row: 0, column: 0, rowSpan: 2, columnSpan: 1 },
      { columnSpan: 2 },
      { horizontalAlign: "AUTO", verticalAlign: "MAX" },
    ],
    refuses: [
      ...[{ row: 1 }, { column: 1 }].map((p): [Params, string] => [p, "row and column together"]),
      ...[{ row: -1, column: 0 }, { row: 0, column: 0.5 }, { rowSpan: 0 }, {}],
      { verticalAlign: "STRETCH" },
    ],
  },
  { tool: "place_in_grid", base: { columnSpan: 2 }, refuses: [{}] },
  { tool: "get_code_connect_map", ids: ["1:2"], keeps: [{}] },
  { tool: "get_code_connect_suggestions", ids: ["1:2"], keeps: [{}] },
  { tool: "get_code_connect_suggestions", ids: [], refuses: [{}] },
  {
    tool: "add_code_connect_map",
    ids: ["1:2"],
    base: mapping,
    keeps: [{}, { figmaFileKey: "AbC123" }, { component: "Icons.Search" }],
    refuses: [
      ...[{ component: "" }, { component: "my-button" }],
      { figmaFileKey: "https://www.figma.com/design/AbC123/DS" },
    ],
  },
  { tool: "whoami", keeps: [{}] },
  { tool: "get_libraries", keeps: [{}, { collectionKey: "a" }], refuses: [{ collectionKey: "" }] },
  {
    tool: "import_library_asset",
    keeps: [{ kind: "style", key: "abc" }],
    refuses: [
      { kind: "page", key: "abc" },
      { kind: "component", key: "" },
    ],
  },
  {
    tool: "search_design_system",
    base: { query: "button" },
    keeps: [{ limit: 200, allPages: true, files: many(20), requestKey: "k" }, { limit: 1 }],
    refuses: [
      { query: "  " },
      [{ allPages: "yes" }, "allPages"],
      ...[[], [""], many(21)].map((files): [Params, string] => [{ files }, "files"]),
      ...[0, 201, 2.5].map((limit): [Params, string] => [{ limit }, "limit"]),
    ],
  },
  {
    tool: "create_sticky",
    keeps: [{ text: "hi", name: "Idea", parentId: "1:2", isWideWidth: true, x: 1, y: 2 }],
    refuses: [{ text: 5 }],
  },
  {
    tool: "create_shape_with_text",
    base: { text: "DB" },
    keeps: [
      {},
      {
        ...{ shapeType: "ENG_DATABASE", name: "Store", parentId: "1:2", rotation: 15 },
        ...{ fontFamily: "Inter", fontStyle: "Bold", fontSize: 18 },
        ...{ fillHex: "#112233", fillOpacity: 0.5, textFillHex: "#ffffff", textFillOpacity: 0.9 },
        ...{ strokeHex: "#445566", strokeOpacity: 0.25, strokeWeight: 2 },
      },
    ],
    refuses: [
      ...[{ shapeType: "RECTANGLE" }, { width: 0, height: 40 }],
      ...[{ fillOpacity: 0.5 }, { strokeOpacity: 0.5 }, { textFillOpacity: 0.5 }],
      [{ width: 10 }, "together"],
    ],
  },
  {
    tool: "create_section",
    keeps: [
      {},
      {
        ...{ name: "Area", parentId: "1:2", fillHex: "#eeeeee", fillOpacity: 0.3 },
        sectionContentsHidden: true,
      },
    ],
    refuses: [{ fillOpacity: 0.5 }, [{ width: 10 }, "together"]],
  },
  {
    // Each end is a layer or a whole coordinate, never both or half; an anchor needs a layer.
    tool: "create_connector",
    keeps: [
      { ...ends, text: "then" },
      { startX: 0, startY: 0, endNodeId: "1:2", endAnchor: "top" },
      { startX: 0, startY: 0, endX: 10, endY: 20, text: "go" },
      {
        ...{ startNodeId: "1:1", startAnchor: "bottom", endX: 10, endY: 20, text: "yes" },
        ...{ name: "Edge", parentId: "1:9", strokeWeight: 3, strokeHex: "#000000" },
      },
    ],
    refuses: [
      ...[{ startNodeId: "1:2" }, { ...ends, endAnchor: "middle" }],
      [{ ...ends, startNodeId: "1-2" }, "colon format"],
      [{ startX: 0, endNodeId: "1:2" }, "start"],
      [{ ...ends, startX: 0, startY: 0 }, "start"],
      [{ startNodeId: "1:1", endX: 1, endY: 2, endAnchor: "top" }, "endAnchor"],
    ],
  },
  {
    tool: "generate_diagram",
    keeps: [{ mermaid: "flowchart TD\n A --> B" }],
    refuses: [{ mermaid: "" }],
  },
  {
    tool: "get_prototype_connections",
    keeps: [{}, { maxNodes: 50_000 }],
    refuses: [{ maxNodes: 0 }, { maxNodes: 1.5 }, { maxNodes: 50_001 }],
  },
  {
    tool: "trace_prototype_flow",
    ids: ["I1:2;3:4"],
    keeps: [{ maxScreens: 500, maxNodesPerScreen: 50_000 }],
    refuses: [
      ...[0, 2.5, 501].map((maxScreens) => ({ maxScreens })),
      ...[0, 0.5, 50_001].map((maxNodesPerScreen) => ({ maxNodesPerScreen })),
    ],
  },
  { tool: "trace_prototype_flow", refuses: [{}] },
  { tool: "set_node_properties", ids: ["1:2", "1:3"], keeps: [{ visible: false }] },
  { tool: "distribute_horizontally", ids: ["1:1", "1:2"], refuses: [{}] },
  { tool: "distribute_vertically", ids: ["1:1", "1:2", "I1:3;4:5"], keeps: [{}] },
  { tool: "align_to_grid", ids: ["1:1"], keeps: [{ gridSize: 0.5 }], refuses: [{ gridSize: 0 }] },
  { tool: "fit_to_content", ids: ["1:1"], keeps: [{ padding: 0 }], refuses: [{ padding: -1 }] },
  {
    tool: "place_below",
    ids: ["1:1"],
    base: { relativeToId: "1:2" },
    keeps: [{ gap: 0, align: "center" }],
    refuses: [
      ...[{ gap: -1 }, { relativeToId: undefined }, { relativeToId: "1-2" }, { align: "end" }],
    ],
  },
  {
    tool: "duplicate_with_offset",
    ids: ["1:1"],
    keeps: [{ offsetX: 1, offsetY: -2 }],
    refuses: [{ offsetX: 1 }, { offsetX: 1, offsetY: "2" }],
  },
  {
    tool: "import_html_layers",
    keeps: [
      {
        layers: {
          ...{ type: "FRAME", relayImages: { i0: "AQID" } },
          children: [{ type: "FRAME", fills: [{ type: "IMAGE", relayImageRef: "i0" }] }],
        },
        relayReport: { skipped: { "image-not-loaded": 2 }, notes: ["n"], note: "m" },
        requestKey: "k",
      },
    ],
  },
  { tool: "render_diagram", keeps: [{ diagram: { nodes: [] }, requestKey: "k" }] },
  {
    tool: "get_job",
    keeps: [{ requestKey: "k", waitMs: 60_000 }],
    refuses: [{ jobId: "j", waitMs: 60_001 }, { waitMs: -1 }],
  },
  { tool: "cancel_job", keeps: [{ jobId: "j" }], refuses: [{}, { jobId: "" }] },
  {
    // The wire form: the relay has loaded the image, or uploaded it before.
    tool: "create_image",
    keeps: [{ imageBase64: "AA==" }, { imageHash: "abc", targetNodeId: "1:2" }],
    refuses: [
      [{}, "exactly one of imageBase64 and imageHash"],
      [{ imageBase64: "AA==", imageHash: "abc" }, "exactly one of imageBase64 and imageHash"],
      [{ imageHash: "abc", targetNodeId: "1:2", x: 3 }, "x"],
    ],
  },
  {
    tool: "find_free_space",
    base: spot,
    keeps: [
      { width: 100_000, height: 100_000, gap: 0, prefer: "right" },
      {
        ...{ pageId: "0:1", sectionId: "1:2", nearNodeId: "1:3" },
        ...{ prefer: "below", gap: 2000 },
      },
    ],
    refuses: [
      ...[{ width: undefined }, { height: undefined }, { width: 0 }, { height: -1 }],
      ...[{ width: 100_001 }, { gap: -1 }, { gap: 2001 }, { prefer: "above" }],
    ],
  },
  {
    tool: "find_layers",
    keeps: [
      { allPages: true, name: "Card" },
      { allPages: true, text: "Get started" },
      { allPages: true, types: ["TEXT", "SLIDE"] },
    ],
    refuses: [
      ...[{ name: "" }, { text: "" }, { types: [] }, { types: ["BUTTON"] }],
      ...[{ maxDepth: 0 }, { limit: 0 }, { limit: 1001 }],
      [{ allPages: true }, "name, text or types"],
      [{ allPages: true, maxDepth: 2 }, "name, text or types"],
    ],
  },
  {
    tool: "find_layers",
    ids: ["1:2"],
    keeps: [
      {
        ...{ name: "Card", text: "Get", types: ["FRAME"] },
        ...{ maxDepth: 2, limit: 1000, details: true, allPages: false },
      },
    ],
    refuses: [[{ allPages: true, name: "Card" }, "nodeId or allPages, not both"]],
  },
  // The relay answers this one itself, from an old follower too.
  {
    tool: "process_image",
    refuses: [
      [{ source: { path: "a.png" } }, "runs in the MCP server process"],
      { base64: "AAAA", op: {} },
    ],
  },
  // A refusal names its field.
  {
    tool: "create_section",
    refuses: [[{ fillOpacity: 1 }, "create_section: fillOpacity: fillHex is required"]],
  },
  {
    tool: "create_connector",
    refuses: [[{ startX: 0 }, "create_connector: startNodeId: The start needs startNodeId"]],
  },
  {
    tool: "create_variable_collection",
    refuses: [[{}, "create_variable_collection: name is required"]],
  },
  ...[
    { tool: "set_effects", ids: ["1:2"], base: {} },
    { tool: "create_effect_style", base: { name: "Card" } },
    { tool: "update_style", base: { style: "Card" } },
  ].map((call) => ({
    ...call,
    keeps: EFFECTS.keeps
      .filter((effects) => effects.length > 0 || call.tool !== "create_effect_style")
      .map((effects) => ({ effects })),
    refuses: EFFECTS.refuses.map(([effects, says]): [Params, string] => [{ effects }, says]),
  })),
  {
    tool: "set_pattern_fill",
    ids: ["1:2", "1:3"],
    base: { sourceNodeId: "1:9" },
    keeps: [
      {},
      {
        ...{ tileType: "VERTICAL_HEXAGONAL", scale: 0.01, spacing: { x: -0.5, y: 2 } },
        ...{ horizontalAlign: "END", verticalAlign: "CENTER", opacity: 0, target: "stroke" },
      },
    ],
    refuses: [
      [{ sourceNodeId: undefined }, "sourceNodeId is required"],
      [{ sourceNodeId: "Dot" }, "sourceNodeId"],
      [{ scale: 0.009 }, "scale: Figma raises this to 0.01"],
      [{ scale: 21 }, "scale: Figma cuts this to 20"],
      [{ spacing: { x: 0, y: -0.6 } }, "spacing.y: Figma raises this to -0.5"],
      [{ spacing: { x: 21, y: 0 } }, "spacing.x: Figma cuts this to 20"],
      [{ tileType: "BRICK" }, "tileType"],
    ],
  },
  { tool: "set_pattern_fill", base: { sourceNodeId: "1:9" }, refuses: [[{}, "nodeId or nodeIds"]] },
  { tool: "not_a_real_tool", keeps: [{ anything: 1 }] },
];

describe("what a request keeps on its way to the plugin", () => {
  for (const { tool, ids, base, keeps = [], refuses = [] } of RPC) {
    // Titles are cut short: a 100,000-character one crashes Bun on Linux.
    for (const more of keeps) {
      test(`${tool} keeps ${JSON.stringify(more).slice(0, 80)}`, () => {
        const params = { ...base, ...more };
        const { error, params: kept = params } = validateRpc(tool, ids, { ...params });
        expect(error).toBeNull();
        expect(kept).toEqual(params);
        // No defaults are filled in, so a retry's parameters hash the same on either side.
        expect(canonicalParamsHash(kept)).toBe(canonicalParamsHash(params));
      });
    }
    for (const refused of refuses) {
      const [more, says] = Array.isArray(refused) ? refused : [refused, ""];
      test(`${tool} refuses ${JSON.stringify(more).slice(0, 80)}`, () => {
        const { error, params } = validateRpc(tool, ids, { ...base, ...more });
        expect(error).toBeString();
        expect(error).toContain(says);
        expect(params).toBeUndefined();
      });
    }
  }

  test("the file key and unknown fields stay behind", () => {
    const kept = validateRpc("list_fonts", undefined, { family: "i", fileKey: "abc", bogus: 1 });
    expect(kept.params).toEqual({ family: "i" });
    expect(validateRpc("whoami", undefined, { fileKey: "abc" }).params).toEqual({});
  });

  test("node ids use colons, on every tool that names a layer", () => {
    const tools = ["get_node", "get_layout_tree", "get_design_context", "get_code_connect_map"];
    for (const tool of [...tools, "get_context_for_code_connect"]) {
      expect(validateRpc(tool, ["4029-12345"]).error).toContain("colon format");
    }
    for (const tool of ["get_layout_tree", "get_context_for_code_connect"]) {
      expect(validateRpc(tool).error).toBeString();
    }
  });

  test("get_layout_tree carries its root in the params too, within its budget", () => {
    const tree = (maxNodes: number) => validateRpc("get_layout_tree", ["3:0"], { maxNodes });
    expect(tree(2).params).toEqual({ rootId: "3:0", maxNodes: 2 });
    for (const maxNodes of [0, 10_001, 1.5]) expect(tree(maxNodes).error).toBeString();
  });

  test("a legacy decimal depth is rounded down, and held to a safe whole number", () => {
    const depth = (value: number) =>
      validateRpc("get_design_context", undefined, { depth: value }).params?.depth;
    expect([2.5, 0.5, 1e16].map(depth)).toEqual([2, 0, Number.MAX_SAFE_INTEGER]);
  });

  test("a label's text wins over characters, and no label is an empty one", () => {
    const label = (tool: string, params: Params) => validateRpc(tool, undefined, params).params;
    for (const tool of ["create_sticky", "create_shape_with_text"]) {
      expect(label(tool, { text: "a", characters: "b" })).toEqual({ text: "a" });
      expect(label(tool, { text: "", characters: "b" })).toEqual({ text: "" });
      expect(label(tool, { characters: "b" })).toEqual({ text: "b" });
      expect(label(tool, { x: 10 })).toEqual({ text: "", x: 10 });
    }
  });
});

describe("what an agent may send", () => {
  const accepts = (tool: ToolName, params: Params) =>
    toolInputSchemas[tool].safeParse(params).success;

  // Treated as omitted, a blank key would send an edit to the only open file.
  test("a blank fileKey is refused by every tool that takes one, with what to do", () => {
    const fields = Object.values(toolInputSchemas).flatMap(
      (schema) => shapeOf(schema).fileKey ?? []
    );
    expect(fields.length).toBeGreaterThan(40);
    for (const field of fields) {
      for (const blank of ["", "   "]) {
        const message = field.safeParse(blank).error?.issues[0].message;
        expect(message).toContain("omit fileKey");
        expect(message).toContain("list_files");
      }
      expect([undefined, "k-1"].map((key) => field.safeParse(key).success)).toEqual([true, true]);
    }
  });

  test("fields: 1 to 30 names of 1 to 64 characters, on each JSON read", () => {
    const reads: Array<[ToolName, Params]> = [
      ...[
        ["get_node", { nodeId: "1:2" }],
        ["get_layout_tree", { rootId: "1:2" }],
      ],
      ...["get_document", "get_selection", "get_variable_defs", "get_styles"].map((t) => [t, {}]),
    ] as any;
    for (const [tool, base] of reads) {
      const lists = [undefined, many(30), [chars(64)], [], many(31), [""], [chars(65)]];
      expect(lists.map((fields) => accepts(tool, { ...base, fields }))).toEqual([
        ...[true, true, true],
        ...[false, false, false, false],
      ]);
    }
  });

  test("process_image: one source, sizes and quality within limits, and no fileKey", () => {
    const source = { base64: "AAAA" };
    const crop = { x: 0, y: 0, width: 5, height: 10 };
    for (const more of [{ maxSidePx: 16_384 }, { crop }, { quality: 0.1 }]) {
      expect(accepts("process_image", { source, ...more })).toBe(true);
    }
    for (const more of [
      ...[{ maxSidePx: 16_385 }, { crop: { ...crop, width: 0 } }, { quality: 0.05 }],
      ...[{ source: {} }, { source: { path: "a", url: "b" } }],
    ]) {
      expect(accepts("process_image", { source, ...more })).toBe(false);
    }
    expect(shapeOf(toolInputSchemas.process_image)).not.toHaveProperty("fileKey");
  });

  test("create_image fills a layer or places a new one, not both", () => {
    const source = "a.png";
    const fill = { source, targetNodeId: "1:2" };
    expect(accepts("create_image", { source })).toBe(true);
    expect(accepts("create_image", { ...fill, replaceFills: true, scaleMode: "FIT" })).toBe(true);
    expect(accepts("create_image", { source, replaceFills: true })).toBe(false);
    const placing = {
      parentId: "1:1",
      x: 1,
      y: 1,
      width: 5,
      height: 5,
      name: "n",
      cornerRadius: 2,
    };
    for (const [key, value] of Object.entries(placing)) {
      const { error } = toolInputSchemas.create_image.safeParse({ ...fill, [key]: value });
      expect(error?.issues[0].message).toContain(key);
    }
  });

  test("get_job waits 0 ms unless told, and explains its three modes", () => {
    expect(toolInputSchemas.get_job.parse({}).waitMs).toBe(0);
    const { jobId, requestKey, waitMs } = toolInputSchemas.get_job.shape;
    expect(jobId.description).toMatch(
      /Not with requestKey.*Omit both|Omit both.*Not with requestKey/s
    );
    expect(requestKey.description).toMatch(
      /Needs fileKey.*Not with jobId|Not with jobId.*Needs fileKey/s
    );
    expect(waitMs.description).toContain("jobId or requestKey");
  });

  test("every tracked tool takes a requestKey of 1 to 128 characters", () => {
    for (const tool of [
      ...["run_script", "import_html_layers", "generate_diagram", "search_design_system"],
    ] as ToolName[]) {
      const { requestKey } = shapeOf(toolInputSchemas[tool]);
      expect(
        [undefined, "k", chars(128), "", chars(129)].map((key) => requestKey.safeParse(key).success)
      ).toEqual([true, true, true, false, false]);
    }
  });
});
