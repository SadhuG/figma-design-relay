import { describe, expect, test } from "bun:test";
import { processImageInput, toolInputSchemas, validateRpc } from "./schema.js";
import { canonicalParamsHash } from "./jobs.js";

// A blank fileKey is not "no fileKey": treated as omitted, it would send an edit to the only
// open file. Only an omitted key may use implicit routing.
describe("a blank fileKey", () => {
  test("is refused by every tool schema that takes a fileKey, with what to do", () => {
    let checked = 0;
    for (const [name, schema] of Object.entries(toolInputSchemas)) {
      // Every advertised schema is an object, or refinements wrapping one; read its fileKey field.
      let inner: any = schema;
      while (inner && !inner.shape && inner._def?.schema) inner = inner._def.schema;
      const shape = inner?.shape as
        Record<string, { safeParse: (value: unknown) => any }> | undefined;
      expect(shape, `${name} has no object shape`).toBeDefined();
      if (!shape || !("fileKey" in shape)) continue;
      checked += 1;
      for (const fileKey of ["", "   "]) {
        const result = shape.fileKey.safeParse(fileKey);
        expect(result.success, `${name} accepted ${JSON.stringify(fileKey)}`).toBe(false);
        if (!result.success) {
          expect(result.error.issues[0].message).toContain("omit fileKey");
          expect(result.error.issues[0].message).toContain("list_files");
        }
      }
      expect(shape.fileKey.safeParse(undefined).success).toBe(true);
      expect(shape.fileKey.safeParse("k-1").success).toBe(true);
    }
    expect(checked).toBeGreaterThan(40);
  });
});

describe("validateRpc get_layout_tree", () => {
  test("retains the root and bounded budget on the follower hop", () => {
    const result = validateRpc("get_layout_tree", ["3:0"], { maxNodes: 2 });
    expect(result.error).toBeNull();
    expect(result.params).toMatchObject({ rootId: "3:0", maxNodes: 2 });
  });
  test("rejects invalid roots and budgets", () => {
    expect(validateRpc("get_layout_tree", ["3-0"]).error).toContain("colon format");
    expect(validateRpc("get_layout_tree").error).not.toBeNull();
    for (const maxNodes of [0, 10001, 1.5]) {
      expect(validateRpc("get_layout_tree", ["3:0"], { maxNodes }).error).not.toBeNull();
    }
  });
});

describe("validateRpc", () => {
  test("refuses process_image, which runs on the server, even with valid params", () => {
    const result = validateRpc("process_image", undefined, { source: { path: "a.png" } });
    expect(result.error).toContain("runs in the MCP server process");
    expect(result.params).toBeUndefined();
  });

  test("accepts a well-formed get_node request", () => {
    const result = validateRpc("get_node", ["4029:12345"]);
    expect(result.error).toBeNull();
  });

  test("rejects a hyphenated node id", () => {
    const result = validateRpc("get_node", ["4029-12345"]);
    expect(result.error).toContain("colon format");
  });

  test("passes through tools that have no schema", () => {
    const result = validateRpc("not_a_real_tool");
    expect(result.error).toBeNull();
  });
});

describe("validateRpc get_design_context", () => {
  // The node to describe travels as transport-level nodeIds, like every other
  // tool that names a node. validateRpc strips `nodeId` from params, so a
  // nodeId placed inside params would never reach the plugin from a follower.
  test("validates the node id carried on nodeIds", () => {
    const result = validateRpc("get_design_context", ["4029-12345"], { depth: 1 });
    expect(result.error).toContain("colon format");
  });

  test("forwards depth, format and assetDir untouched", () => {
    const result = validateRpc("get_design_context", ["4029:12345"], {
      depth: 3,
      format: "css",
      assetDir: "assets",
    });
    expect(result.error).toBeNull();
    expect(result.params).toEqual({ depth: 3, format: "css", assetDir: "assets" });
  });

  test("rejects an unknown format", () => {
    const result = validateRpc("get_design_context", undefined, { format: "vue" });
    expect(result.error).not.toBeNull();
  });

  test("depth is a whole number of 0 or more; a legacy decimal is rounded down", () => {
    const schema = toolInputSchemas.get_design_context;
    expect(schema.safeParse({ depth: 0 }).success).toBe(true);
    expect(schema.parse({ depth: 3 }).depth).toBe(3);
    // Accepted before 0.15.0, so it is floored rather than refused.
    expect(schema.parse({ depth: 2.5 }).depth).toBe(2);
    expect(schema.parse({ depth: 0.5 }).depth).toBe(0);
    expect(schema.safeParse({ depth: -1 }).success).toBe(false);
    // Past what a cursor can carry: held to the largest safe whole number.
    expect(schema.parse({ depth: 1e16 }).depth).toBe(Number.MAX_SAFE_INTEGER);
    const hop = validateRpc("get_design_context", undefined, { depth: 1.5 });
    expect(hop.error).toBeNull();
    expect(hop.params).toEqual({ depth: 1 });
  });
});

describe("paged-read cursors", () => {
  test("take any cursor the plugin can hand out (up to 16,384 characters), no longer", () => {
    for (const tool of ["get_document", "get_design_context"] as const) {
      const schema = toolInputSchemas[tool];
      expect(schema.safeParse({ cursor: "A".repeat(16_384) }).success).toBe(true);
      expect(schema.safeParse({ cursor: "A".repeat(16_385) }).success).toBe(false);
    }
  });
});

describe("validateRpc run_script", () => {
  test("accepts a script", () => {
    const result = validateRpc("run_script", undefined, { code: "return figma.root.name" });
    expect(result.error).toBeNull();
    expect(result.params).toEqual({ code: "return figma.root.name" });
  });

  test("rejects a missing script", () => {
    expect(validateRpc("run_script", undefined, {}).error).not.toBeNull();
  });

  test("rejects an empty script", () => {
    expect(validateRpc("run_script", undefined, { code: "" }).error).not.toBeNull();
  });

  test("rejects a script over the character cap", () => {
    const result = validateRpc("run_script", undefined, { code: "x".repeat(100_001) });
    expect(result.error).toContain("100000");
  });

  test("drops fileKey from the forwarded params", () => {
    const result = validateRpc("run_script", undefined, { code: "return 1", fileKey: "abc" });
    expect(result.error).toBeNull();
    expect(result.params).toEqual({ code: "return 1" });
  });
});

describe("validateRpc run_script fonts", () => {
  const font = { family: "Inter", style: "Bold" };

  test("fonts and fontsOptional survive validation", () => {
    const result = validateRpc("run_script", undefined, {
      code: "return 1",
      fonts: [font],
      fontsOptional: true,
    });
    expect(result.error).toBeNull();
    expect(result.params).toEqual({ code: "return 1", fonts: [font], fontsOptional: true });
  });

  test("fonts capped at 50", () => {
    const fonts = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ family: `F${i}`, style: "R" }));
    expect(validateRpc("run_script", undefined, { code: "x", fonts: fonts(50) }).error).toBeNull();
    expect(
      validateRpc("run_script", undefined, { code: "x", fonts: fonts(51) }).error
    ).not.toBeNull();
  });

  test("a font needs a family and a style", () => {
    expect(
      validateRpc("run_script", undefined, { code: "x", fonts: [{ family: "Inter", style: "" }] })
        .error
    ).not.toBeNull();
  });
});

describe("validateRpc list_fonts", () => {
  test("family and refresh survive; fileKey is dropped", () => {
    const result = validateRpc("list_fonts", undefined, {
      family: "inter",
      refresh: true,
      fileKey: "abc",
    });
    expect(result.error).toBeNull();
    expect(result.params).toEqual({ family: "inter", refresh: true });
  });

  test("accepts no params", () => {
    expect(validateRpc("list_fonts", undefined, {}).error).toBeNull();
  });
});

describe("validateRpc script_helpers and run_script use", () => {
  test("use survives the follower hop and is capped at five", () => {
    const ok = validateRpc("run_script", undefined, { code: "x", use: ["a", "b"], fileKey: "k" });
    expect(ok.error).toBeNull();
    expect(ok.params).toEqual({ code: "x", use: ["a", "b"] });
    const six = ["a", "b", "c", "d", "e", "f"];
    expect(validateRpc("run_script", undefined, { code: "x", use: six }).error).not.toBeNull();
    expect(validateRpc("run_script", undefined, { code: "x", use: ["Bad"] }).error).not.toBeNull();
  });

  test("save, list and delete params survive; fileKey is dropped", () => {
    const save = validateRpc("script_helpers", undefined, {
      action: "save",
      name: "slug-tools",
      code: "return {};",
      fileKey: "k",
    });
    expect(save.error).toBeNull();
    expect(save.params).toEqual({ action: "save", name: "slug-tools", code: "return {};" });
    expect(validateRpc("script_helpers", undefined, { action: "list" }).error).toBeNull();
    expect(
      validateRpc("script_helpers", undefined, { action: "delete", name: "slug-tools" }).error
    ).toBeNull();
  });

  test("the name and size limits hold", () => {
    expect(validateRpc("script_helpers", undefined, { action: "nope" }).error).not.toBeNull();
    for (const name of ["Upper", "1a", "a b", "a".repeat(41)]) {
      expect(
        validateRpc("script_helpers", undefined, { action: "save", name, code: "x" }).error
      ).not.toBeNull();
    }
    expect(
      validateRpc("script_helpers", undefined, {
        action: "save",
        name: "a",
        code: "x".repeat(50_001),
      }).error
    ).not.toBeNull();
  });
});

describe("validateRpc file_notes", () => {
  test("read, append and replace params survive; fileKey is dropped", () => {
    const append = validateRpc("file_notes", undefined, {
      action: "append",
      text: "done",
      fileKey: "k",
    });
    expect(append.error).toBeNull();
    expect(append.params).toEqual({ action: "append", text: "done" });
    expect(validateRpc("file_notes", undefined, { action: "read" }).error).toBeNull();
    expect(validateRpc("file_notes", undefined, { action: "replace", text: "" }).error).toBeNull();
  });

  test("the action and the 4000-character text limit hold", () => {
    expect(validateRpc("file_notes", undefined, { action: "nope" }).error).not.toBeNull();
    expect(validateRpc("file_notes", undefined, {}).error).not.toBeNull();
    expect(
      validateRpc("file_notes", undefined, { action: "append", text: "x".repeat(4000) }).error
    ).toBeNull();
    expect(
      validateRpc("file_notes", undefined, { action: "append", text: "x".repeat(4001) }).error
    ).not.toBeNull();
  });
});

describe("validateRpc check_layout", () => {
  test("nodeId rides on nodeIds; deep and maxFindings survive; fileKey is dropped", () => {
    const result = validateRpc("check_layout", ["1:2"], {
      deep: true,
      maxFindings: 50,
      fileKey: "abc",
    });
    expect(result.error).toBeNull();
    expect(result.params).toEqual({ deep: true, maxFindings: 50 });
  });

  test("accepts no node and no params", () => {
    expect(validateRpc("check_layout", undefined, {}).error).toBeNull();
  });

  test("maxFindings is 1 to 200", () => {
    expect(validateRpc("check_layout", undefined, { maxFindings: 0 }).error).not.toBeNull();
    expect(validateRpc("check_layout", undefined, { maxFindings: 201 }).error).not.toBeNull();
    expect(validateRpc("check_layout", undefined, { maxFindings: 200 }).error).toBeNull();
  });
});

describe("validateRpc get_code_connect_map", () => {
  test("accepts node ids", () => {
    expect(validateRpc("get_code_connect_map", ["1:2"], {}).error).toBeNull();
  });

  test("rejects a hyphenated node id", () => {
    expect(validateRpc("get_code_connect_map", ["1-2"], {}).error).toMatch(/colon format/);
  });
});

describe("validateRpc get_context_for_code_connect", () => {
  test("validates the node id carried on nodeIds", () => {
    expect(validateRpc("get_context_for_code_connect", ["1-2"], {}).error).toMatch(/colon format/);
  });

  test("requires a node id", () => {
    expect(validateRpc("get_context_for_code_connect", undefined, {}).error).not.toBeNull();
  });
});

describe("validateRpc get_code_connect_suggestions", () => {
  test("requires at least one node id", () => {
    expect(validateRpc("get_code_connect_suggestions", [], {}).error).not.toBeNull();
  });

  test("accepts component ids", () => {
    expect(validateRpc("get_code_connect_suggestions", ["1:2"], {}).error).toBeNull();
  });
});

describe("validateRpc add_code_connect_map", () => {
  const params = { component: "Button", importPath: "./Button", file: "ui/Button.figma.tsx" };

  test("accepts a complete mapping", () => {
    expect(validateRpc("add_code_connect_map", ["1:2"], params).error).toBeNull();
  });

  test("requires the component name", () => {
    expect(
      validateRpc("add_code_connect_map", ["1:2"], { ...params, component: "" }).error
    ).not.toBeNull();
  });
});

describe("validateRpc add_code_connect_map figmaFileKey", () => {
  const params = { component: "Button", importPath: "./Button", file: "ui/Button.figma.tsx" };

  test("accepts the key from a Figma URL", () => {
    expect(
      validateRpc("add_code_connect_map", ["1:2"], { ...params, figmaFileKey: "AbC123" }).error
    ).toBeNull();
  });

  test("rejects a whole URL where the key belongs", () => {
    expect(
      validateRpc("add_code_connect_map", ["1:2"], {
        ...params,
        figmaFileKey: "https://www.figma.com/design/AbC123/DS",
      }).error
    ).not.toBeNull();
  });
});

describe("validateRpc add_code_connect_map component", () => {
  const params = { importPath: "./Button", file: "ui/Button.figma.tsx" };

  test("accepts a dotted identifier", () => {
    expect(
      validateRpc("add_code_connect_map", ["1:2"], { ...params, component: "Icons.Search" }).error
    ).toBeNull();
  });

  test("rejects a name that is not an identifier", () => {
    expect(
      validateRpc("add_code_connect_map", ["1:2"], { ...params, component: "my-button" }).error
    ).not.toBeNull();
  });
});

describe("validateRpc whoami", () => {
  test("accepts a bare call and forwards no params", () => {
    const result = validateRpc("whoami", undefined, { fileKey: "abc" });
    expect(result.error).toBeNull();
    expect(result.params).toEqual({});
  });
});

describe("validateRpc get_libraries", () => {
  test("accepts a call with no collection key", () => {
    expect(validateRpc("get_libraries", undefined, {}).error).toBeNull();
  });

  test("forwards a collection key", () => {
    const result = validateRpc("get_libraries", undefined, { collectionKey: "abc123" });
    expect(result.params).toEqual({ collectionKey: "abc123" });
  });

  test("rejects an empty collection key", () => {
    expect(validateRpc("get_libraries", undefined, { collectionKey: "" }).error).not.toBeNull();
  });
});

describe("validateRpc import_library_asset", () => {
  test("forwards kind and key", () => {
    const result = validateRpc("import_library_asset", undefined, { kind: "style", key: "abc" });
    expect(result.error).toBeNull();
    expect(result.params).toEqual({ kind: "style", key: "abc" });
  });

  test("rejects an unknown kind", () => {
    expect(
      validateRpc("import_library_asset", undefined, { kind: "page", key: "abc" }).error
    ).not.toBeNull();
  });

  test("rejects an empty key", () => {
    expect(
      validateRpc("import_library_asset", undefined, { kind: "component", key: "" }).error
    ).not.toBeNull();
  });
});

describe("validateRpc search_design_system", () => {
  test("forwards the query", () => {
    const result = validateRpc("search_design_system", undefined, { query: "button" });
    expect(result.error).toBeNull();
    expect(result.params).toEqual({ query: "button" });
  });

  test("rejects a blank query", () => {
    expect(validateRpc("search_design_system", undefined, { query: "  " }).error).not.toBeNull();
  });

  test("forwards a limit", () => {
    const result = validateRpc("search_design_system", undefined, { query: "button", limit: 5 });
    expect(result.params).toEqual({ query: "button", limit: 5 });
  });

  test("forwards allPages", () => {
    const result = validateRpc("search_design_system", undefined, {
      query: "button",
      allPages: true,
    });
    expect(result.params).toEqual({ query: "button", allPages: true });
  });

  test("rejects a non-boolean allPages", () => {
    expect(
      validateRpc("search_design_system", undefined, { query: "button", allPages: "yes" }).error
    ).toMatch(/allPages/);
  });

  test("forwards files", () => {
    const result = validateRpc("search_design_system", undefined, {
      query: "button",
      files: ["Acme"],
    });
    expect(result.params).toEqual({ query: "button", files: ["Acme"] });
  });

  test.each([[[]], [[""]], [Array.from({ length: 21 }, (_, i) => `f${i}`)]])(
    "rejects files of %p",
    (files) => {
      expect(
        validateRpc("search_design_system", undefined, { query: "button", files }).error
      ).toMatch(/files/);
    }
  );

  test.each([0, 201, 2.5])("rejects a limit of %p", (limit) => {
    expect(
      validateRpc("search_design_system", undefined, { query: "button", limit }).error
    ).toMatch(/limit/);
  });
});

// Phase 6: the FigJam write surface. Each tool validates on the follower hop
// exactly as a design write does, so a bad call fails before it reaches Figma.
describe("validateRpc create_sticky", () => {
  test("forwards text and position", () => {
    const result = validateRpc("create_sticky", undefined, { text: "Ship it", x: 10, y: 20 });
    expect(result.error).toBeNull();
    expect(result.params).toEqual({ text: "Ship it", x: 10, y: 20 });
  });

  // Since 0.7.9 an omitted label means an empty sticky, as upstream creates it.
  test("a sticky with no text gets an empty label", () => {
    expect(validateRpc("create_sticky", undefined, { x: 10 }).params).toEqual({ text: "", x: 10 });
  });

  test("rejects a label that is not text", () => {
    expect(validateRpc("create_sticky", undefined, { text: 5 }).error).not.toBeNull();
  });
});

describe("validateRpc create_shape_with_text", () => {
  test("accepts any FigJam shape, including the engineering ones", () => {
    const result = validateRpc("create_shape_with_text", undefined, {
      text: "DB",
      shapeType: "ENG_DATABASE",
    });
    expect(result.error).toBeNull();
  });

  test("rejects a design-file shape name", () => {
    expect(
      validateRpc("create_shape_with_text", undefined, { text: "x", shapeType: "RECTANGLE" }).error
    ).not.toBeNull();
  });

  test("rejects a non-positive size", () => {
    expect(
      validateRpc("create_shape_with_text", undefined, { text: "x", width: 0, height: 40 }).error
    ).not.toBeNull();
  });
});

describe("validateRpc create_connector", () => {
  test("keeps both endpoint ids through the follower hop", () => {
    const result = validateRpc("create_connector", undefined, {
      startNodeId: "1:2",
      endNodeId: "1:3",
      text: "then",
    });
    expect(result.error).toBeNull();
    expect(result.params).toEqual({ startNodeId: "1:2", endNodeId: "1:3", text: "then" });
  });

  test("rejects a hyphenated endpoint id", () => {
    expect(
      validateRpc("create_connector", undefined, { startNodeId: "1-2", endNodeId: "1:3" }).error
    ).toContain("colon format");
  });

  test("rejects a connector with one end", () => {
    expect(validateRpc("create_connector", undefined, { startNodeId: "1:2" }).error).not.toBeNull();
  });
});

describe("validateRpc create_section", () => {
  test("accepts an empty request, since every field is optional", () => {
    expect(validateRpc("create_section", undefined, {}).error).toBeNull();
  });

  test("rejects a width without a height", () => {
    expect(validateRpc("create_section", undefined, { width: 400 }).error).not.toBeNull();
  });
});

describe("validateRpc generate_diagram", () => {
  test("forwards the Mermaid source", () => {
    const result = validateRpc("generate_diagram", undefined, {
      mermaid: "flowchart TD\n A --> B",
    });
    expect(result.error).toBeNull();
    expect(result.params).toEqual({ mermaid: "flowchart TD\n A --> B" });
  });

  test("rejects empty source", () => {
    expect(validateRpc("generate_diagram", undefined, { mermaid: "" }).error).not.toBeNull();
  });
});

describe("upstream relay contracts", () => {
  test("get_node keeps includePrototype across the follower hop", () => {
    expect(validateRpc("get_node", ["1:2"], { includePrototype: true }).params).toEqual({
      includePrototype: true,
    });
  });

  test("a set_node_properties batch forwards only the property patch", () => {
    expect(validateRpc("set_node_properties", ["1:2", "1:3"], { visible: false }).params).toEqual({
      visible: false,
    });
  });

  test("a connector may run between two free coordinates", () => {
    expect(
      validateRpc("create_connector", undefined, {
        startX: 0,
        startY: 0,
        endX: 10,
        endY: 20,
        text: "go",
      }).error
    ).toBeNull();
  });

  test("a shape with text keeps its name and fill across the follower hop", () => {
    expect(
      validateRpc("create_shape_with_text", undefined, {
        text: "DB",
        name: "Database",
        fillHex: "#123456",
      }).params
    ).toMatchObject({ text: "DB", name: "Database", fillHex: "#123456" });
  });
});

describe("prototype read schemas", () => {
  test("bounds reject zero, fractions and one past the maximum", () => {
    for (const maxNodes of [0, 1.5, 50001]) {
      expect(validateRpc("get_prototype_connections", ["1:2"], { maxNodes }).error).not.toBeNull();
    }
    for (const maxScreens of [0, 2.5, 501]) {
      expect(validateRpc("trace_prototype_flow", ["1:2"], { maxScreens }).error).not.toBeNull();
    }
    for (const maxNodesPerScreen of [0, 0.5, 50001]) {
      expect(
        validateRpc("trace_prototype_flow", ["1:2"], { maxNodesPerScreen }).error
      ).not.toBeNull();
    }
  });

  test("the maximums themselves are accepted", () => {
    expect(validateRpc("get_prototype_connections", ["1:2"], { maxNodes: 50000 }).error).toBeNull();
    expect(
      validateRpc("trace_prototype_flow", ["1:2"], { maxScreens: 500, maxNodesPerScreen: 50000 })
        .error
    ).toBeNull();
  });

  test("a scan root is optional but a trace start is required", () => {
    expect(validateRpc("get_prototype_connections", undefined, {}).error).toBeNull();
    expect(validateRpc("trace_prototype_flow", undefined, {}).error).not.toBeNull();
  });

  test("instance-child ids are accepted and options forwarded without them", () => {
    const result = validateRpc("trace_prototype_flow", ["I1:2;3:4"], { maxScreens: 3 });
    expect(result.error).toBeNull();
    expect(result.params).toEqual({ maxScreens: 3 });
  });
});

describe("layout helper schemas", () => {
  test("distribution needs three ids", () => {
    expect(validateRpc("distribute_horizontally", ["1:1", "1:2"]).error).not.toBeNull();
    expect(validateRpc("distribute_vertically", ["1:1", "1:2", "I1:3;4:5"]).error).toBeNull();
  });

  test("grid size must be positive; padding and gap must not be negative", () => {
    expect(validateRpc("align_to_grid", ["1:1"], { gridSize: 0 }).error).not.toBeNull();
    expect(validateRpc("align_to_grid", ["1:1"], { gridSize: 0.5 }).error).toBeNull();
    expect(validateRpc("fit_to_content", ["1:1"], { padding: -1 }).error).not.toBeNull();
    expect(
      validateRpc("place_below", ["1:1"], { relativeToId: "1:2", gap: -1 }).error
    ).not.toBeNull();
  });

  test("relative placement needs a valid reference and a known alignment", () => {
    expect(validateRpc("place_right_of", ["1:1"], {}).error).not.toBeNull();
    expect(validateRpc("place_right_of", ["1:1"], { relativeToId: "1-2" }).error).not.toBeNull();
    expect(
      validateRpc("place_right_of", ["1:1"], { relativeToId: "1:2", align: "end" }).error
    ).not.toBeNull();
  });

  test("duplicate offsets are required numbers", () => {
    expect(validateRpc("duplicate_with_offset", ["1:1"], { offsetX: 1 }).error).not.toBeNull();
    expect(
      validateRpc("duplicate_with_offset", ["1:1"], { offsetX: 1, offsetY: "2" }).error
    ).not.toBeNull();
  });
});

describe("FigJam creator extensions", () => {
  const params = (tool: string, input: Record<string, unknown>) =>
    validateRpc(tool, undefined, input);

  test("text wins over characters; characters alone and no label normalise onto text", () => {
    for (const tool of ["create_sticky", "create_shape_with_text"]) {
      expect(params(tool, { text: "a", characters: "b" }).params).toMatchObject({ text: "a" });
      expect(params(tool, { characters: "b" }).params).toMatchObject({ text: "b" });
      expect(params(tool, {}).params).toMatchObject({ text: "" });
      expect(params(tool, { text: "" }).params).toMatchObject({ text: "" });
      expect(params(tool, { characters: "b" }).params).not.toHaveProperty("characters");
    }
  });

  test("the old shape call still validates, and a lone width is still refused", () => {
    expect(params("create_shape_with_text", { text: "DB" }).error).toBeNull();
    expect(params("create_shape_with_text", { text: "DB", width: 10 }).error).toContain("together");
    expect(params("create_section", { width: 10 }).error).toContain("together");
  });

  test("sticky placement and width survive the follower hop", () => {
    expect(
      params("create_sticky", {
        text: "hi",
        name: "Idea",
        parentId: "1:2",
        isWideWidth: true,
        x: 1,
        y: 2,
        bogus: 1,
      }).params
    ).toEqual({ text: "hi", name: "Idea", parentId: "1:2", isWideWidth: true, x: 1, y: 2 });
  });

  test("shape styling survives the follower hop", () => {
    const styled = {
      text: "DB",
      shapeType: "ENG_DATABASE",
      name: "Store",
      parentId: "1:2",
      fontFamily: "Inter",
      fontStyle: "Bold",
      fontSize: 18,
      rotation: 15,
      fillHex: "#112233",
      fillOpacity: 0.5,
      strokeHex: "#445566",
      strokeOpacity: 0.25,
      strokeWeight: 2,
      textFillHex: "#ffffff",
      textFillOpacity: 0.9,
    };
    expect(params("create_shape_with_text", styled).params).toEqual(styled);
  });

  test("an opacity needs its colour", () => {
    for (const [tool, key] of [
      ["create_shape_with_text", "fillOpacity"],
      ["create_shape_with_text", "strokeOpacity"],
      ["create_shape_with_text", "textFillOpacity"],
      ["create_section", "fillOpacity"],
    ]) {
      expect(params(tool, { [key]: 0.5 }).error, `${tool} ${key}`).not.toBeNull();
    }
  });

  test("section parent, fill and hidden contents survive the follower hop", () => {
    const section = {
      name: "Area",
      parentId: "1:2",
      fillHex: "#eeeeee",
      fillOpacity: 0.3,
      sectionContentsHidden: true,
    };
    expect(params("create_section", section).params).toEqual(section);
  });

  test("each connector end is a node id or a full coordinate, never both or half", () => {
    const ok = (input: Record<string, unknown>) => params("create_connector", input).error;
    expect(ok({ startNodeId: "1:1", endNodeId: "1:2" })).toBeNull();
    expect(ok({ startX: 0, startY: 0, endNodeId: "1:2", endAnchor: "top" })).toBeNull();
    expect(ok({ startNodeId: "1:1", startAnchor: "left", endX: 3, endY: 4 })).toBeNull();
    expect(ok({ startX: 0, endNodeId: "1:2" })).toMatch(/start/);
    expect(ok({ startNodeId: "1:1", startX: 0, startY: 0, endNodeId: "1:2" })).toMatch(/start/);
    expect(ok({ startNodeId: "1:1", endX: 1, endY: 2, endAnchor: "top" })).toMatch(/endAnchor/);
    expect(ok({ startNodeId: "1:1", endNodeId: "1:2", endAnchor: "middle" })).not.toBeNull();
  });

  test("connector label, name, parent and stroke survive the follower hop", () => {
    const connector = {
      startNodeId: "1:1",
      endX: 10,
      endY: 20,
      text: "yes",
      name: "Edge",
      parentId: "1:9",
      strokeWeight: 3,
      strokeHex: "#000000",
      startAnchor: "bottom",
    };
    expect(params("create_connector", connector).params).toEqual(connector);
  });
});

describe("process_image schema", () => {
  const source = { base64: "AAAA" };
  test("maxSidePx above 16384 is refused", () => {
    expect(processImageInput.safeParse({ source, maxSidePx: 16385 }).success).toBe(false);
    expect(processImageInput.safeParse({ source, maxSidePx: 16384 }).success).toBe(true);
  });
  test("crop needs a positive size", () => {
    const crop = { x: 0, y: 0, width: 0, height: 10 };
    expect(processImageInput.safeParse({ source, crop }).success).toBe(false);
    expect(processImageInput.safeParse({ source, crop: { ...crop, width: 5 } }).success).toBe(true);
  });
  test("quality stays within 0.1 to 1 and the source takes exactly one kind", () => {
    expect(processImageInput.safeParse({ source, quality: 0.05 }).success).toBe(false);
    expect(processImageInput.safeParse({ source: {} }).success).toBe(false);
    expect(processImageInput.safeParse({ source: { path: "a", url: "b" } }).success).toBe(false);
  });
  test("fileKey is no longer an input", () => {
    expect("fileKey" in processImageInput.shape).toBe(false);
  });
  test("an old wire-form call through validateRpc is refused, not a crash", () => {
    const result = validateRpc("process_image", undefined, { base64: "AAAA", op: {} });
    expect(result.error).not.toBeNull();
  });
});

describe("fields on JSON read tools", () => {
  const tools = [
    "get_document",
    "get_node",
    "get_selection",
    "get_layout_tree",
    "get_variable_defs",
    "get_styles",
  ] as const;
  const base: Record<string, Record<string, unknown>> = {
    get_node: { nodeId: "1:2" },
    get_layout_tree: { rootId: "1:2" },
  };

  test("every JSON read tool accepts fields, optionally", () => {
    for (const tool of tools) {
      const schema = toolInputSchemas[tool];
      expect(schema.safeParse({ ...base[tool] }).success, tool).toBe(true);
      expect(schema.safeParse({ ...base[tool], fields: ["id", "name"] }).success, tool).toBe(true);
    }
  });

  test("fields holds 1 to 30 names of 1 to 64 characters", () => {
    for (const tool of tools) {
      const schema = toolInputSchemas[tool];
      const ok = (fields: string[]) => schema.safeParse({ ...base[tool], fields }).success;
      expect(ok([]), tool).toBe(false);
      expect(ok(Array.from({ length: 30 }, (_, i) => `k${i}`)), tool).toBe(true);
      expect(ok(Array.from({ length: 31 }, (_, i) => `k${i}`)), tool).toBe(false);
      expect(ok([""]), tool).toBe(false);
      expect(ok(["a".repeat(64)]), tool).toBe(true);
      expect(ok(["a".repeat(65)]), tool).toBe(false);
    }
  });
});

describe("get_job input", () => {
  test("waitMs above 60000 is refused by the schema", () => {
    expect(toolInputSchemas.get_job.safeParse({ jobId: "j", waitMs: 60_001 }).success).toBe(false);
    expect(validateRpc("get_job", undefined, { jobId: "j", waitMs: 60_001 }).error).not.toBeNull();
  });
  test("waitMs defaults to 0 and 60000 is allowed", () => {
    expect(toolInputSchemas.get_job.parse({}).waitMs).toBe(0);
    expect(toolInputSchemas.get_job.safeParse({ waitMs: 60_000 }).success).toBe(true);
    expect(toolInputSchemas.get_job.safeParse({ waitMs: -1 }).success).toBe(false);
  });
  test("the fields describe the three modes and when waitMs applies", () => {
    const shape = toolInputSchemas.get_job.shape;
    expect(shape.jobId.description).toContain("Not with requestKey");
    expect(shape.requestKey.description).toContain("Needs fileKey");
    expect(shape.requestKey.description).toContain("Not with jobId");
    expect(shape.waitMs.description).toContain("jobId or requestKey");
    expect(shape.jobId.description).toContain("Omit both");
  });

  test("requestKey survives the follower hop", () => {
    const v = validateRpc("get_job", undefined, { requestKey: "k" });
    expect(v.error).toBeNull();
    expect(v.params).toMatchObject({ requestKey: "k" });
  });
});

describe("requestKey", () => {
  test.each(["run_script", "import_html_layers", "generate_diagram", "search_design_system"])(
    "%s accepts a requestKey and rejects an empty or oversized one",
    (tool) => {
      const shape = (toolInputSchemas as Record<string, { shape: Record<string, any> }>)[tool]
        .shape;
      expect(shape.requestKey.safeParse("k").success).toBe(true);
      expect(shape.requestKey.safeParse(undefined).success).toBe(true);
      expect(shape.requestKey.safeParse("").success).toBe(false);
      expect(shape.requestKey.safeParse("x".repeat(129)).success).toBe(false);
    }
  );

  test("run_script requestKey survives the follower hop validation", () => {
    const result = validateRpc("run_script", undefined, { code: "1", requestKey: "k" });
    expect(result.error).toBeNull();
    expect(result.params).toMatchObject({ code: "1", requestKey: "k" });
  });
});

describe("requestKey on every tracked tool's RPC path", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["run_script", { code: "1", requestKey: "k" }],
    ["import_html_layers", { layers: { type: "FRAME" }, requestKey: "k" }],
    ["render_diagram", { diagram: { nodes: [] }, requestKey: "k" }],
    ["search_design_system", { query: "button", requestKey: "k" }],
  ];

  test.each(cases)("%s keeps requestKey after validateRpc", (tool, params) => {
    const result = validateRpc(tool, undefined, params);
    expect(result.error).toBeNull();
    // No schema means the leader forwards the caller's own params.
    expect((result.params ?? params).requestKey).toBe("k");
  });

  test.each(cases)("%s validation fills no defaults, so the hash matches", (tool, params) => {
    const result = validateRpc(tool, undefined, params);
    expect(canonicalParamsHash(result.params ?? params)).toBe(canonicalParamsHash(params));
  });
});

test("import_html_layers keeps loaded image bytes across the follower hop", () => {
  const fill = { type: "IMAGE", scaleMode: "FILL", imageHash: null, relayImageRef: "i0" };
  const layers = {
    type: "FRAME",
    relayImages: { i0: "AQID" },
    fills: [fill],
    children: [{ type: "FRAME", fills: [{ type: "SOLID" }, fill] }],
  };
  const result = validateRpc("import_html_layers", undefined, { layers });
  expect(result.error).toBeNull();
  expect((result.params ?? { layers }).layers).toEqual(layers);
});

describe("cancel_job input", () => {
  test("needs a jobId and takes an optional fileKey", () => {
    expect(toolInputSchemas.cancel_job.safeParse({}).success).toBe(false);
    expect(toolInputSchemas.cancel_job.safeParse({ jobId: "" }).success).toBe(false);
    expect(toolInputSchemas.cancel_job.safeParse({ jobId: "j", fileKey: "k" }).success).toBe(true);
    expect(validateRpc("cancel_job", undefined, {}).error).not.toBeNull();
    expect(validateRpc("cancel_job", undefined, { jobId: "j" }).error).toBeNull();
  });
});

describe("create_image input", () => {
  const image = toolInputSchemas.create_image;

  test("accepts a plain source and a target fill", () => {
    expect(image.safeParse({ source: "a.png" }).success).toBe(true);
    expect(
      image.safeParse({
        source: "a.png",
        targetNodeId: "1:2",
        replaceFills: true,
        scaleMode: "FIT",
      }).success
    ).toBe(true);
  });

  test("targetNodeId refuses parentId/x/y/width/height/name/cornerRadius", () => {
    const fields = {
      parentId: "1:1",
      x: 1,
      y: 1,
      width: 5,
      height: 5,
      name: "n",
      cornerRadius: 2,
    };
    for (const [key, value] of Object.entries(fields)) {
      const result = image.safeParse({ source: "a.png", targetNodeId: "1:2", [key]: value });
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.issues[0].message).toContain(key);
    }
  });

  test("replaceFills needs targetNodeId", () => {
    expect(image.safeParse({ source: "a.png", replaceFills: true }).success).toBe(false);
  });

  test("exactly one of imageBase64 and imageHash", () => {
    expect(validateRpc("create_image", undefined, {}).error).toContain(
      "exactly one of imageBase64 and imageHash"
    );
    expect(
      validateRpc("create_image", undefined, { imageBase64: "AA==", imageHash: "abc" }).error
    ).toContain("exactly one of imageBase64 and imageHash");
    expect(validateRpc("create_image", undefined, { imageBase64: "AA==" }).error).toBeNull();
    const hit = validateRpc("create_image", undefined, { imageHash: "abc", targetNodeId: "1:2" });
    expect(hit.error).toBeNull();
    expect(hit.params).toEqual({ imageHash: "abc", targetNodeId: "1:2" });
  });

  test("the wire shape refuses targetNodeId with placement too", () => {
    expect(
      validateRpc("create_image", undefined, { imageHash: "abc", targetNodeId: "1:2", x: 3 }).error
    ).toContain("x");
  });
});

describe("find_free_space schema", () => {
  test("the follower hop keeps every id and option; fileKey is dropped", () => {
    const result = validateRpc("find_free_space", undefined, {
      pageId: "0:1",
      sectionId: "1:2",
      width: 400,
      height: 300,
      nearNodeId: "1:3",
      prefer: "below",
      gap: 120,
      fileKey: "abc",
    });
    expect(result.error).toBeNull();
    expect(result.params).toEqual({
      pageId: "0:1",
      sectionId: "1:2",
      width: 400,
      height: 300,
      nearNodeId: "1:3",
      prefer: "below",
      gap: 120,
    });
  });

  test("width and height are required, positive and at most 100000", () => {
    const check = (params: Record<string, unknown>) =>
      toolInputSchemas.find_free_space.safeParse(params).success;
    expect(check({ width: 10, height: 10 })).toBe(true);
    expect(check({ width: 100_000, height: 100_000 })).toBe(true);
    expect(check({ height: 10 })).toBe(false);
    expect(check({ width: 10 })).toBe(false);
    expect(check({ width: 0, height: 10 })).toBe(false);
    expect(check({ width: 10, height: -1 })).toBe(false);
    expect(check({ width: 100_001, height: 10 })).toBe(false);
  });

  test("gap is 0 to 2000 and prefer is right or below", () => {
    const check = (extra: Record<string, unknown>) =>
      toolInputSchemas.find_free_space.safeParse({ width: 10, height: 10, ...extra }).success;
    expect(check({ gap: 0 })).toBe(true);
    expect(check({ gap: 2000 })).toBe(true);
    expect(check({ gap: -1 })).toBe(false);
    expect(check({ gap: 2001 })).toBe(false);
    expect(check({ prefer: "right" })).toBe(true);
    expect(check({ prefer: "above" })).toBe(false);
  });
});

test("import_html_layers keeps the relay's report across the follower hop", () => {
  const relayReport = { skipped: { "image-not-loaded": 2 }, notes: ["n"], note: "m" };
  const layers = { type: "FRAME" };
  const result = validateRpc("import_html_layers", undefined, { layers, relayReport });
  expect(result.error).toBeNull();
  expect((result.params as any).relayReport).toEqual(relayReport);
});
