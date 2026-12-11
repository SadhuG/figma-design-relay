import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { registerTools } from "./tools.js";
import type { BridgeResponse, ConnectedFile } from "./types.js";

// One node id, 1:2, is mapped in two Figma files. Which mapping a tool reports depends only on
// which file key it uses, so each test pins down where that key comes from.
const KEY_A = "AaaaaaaaaaaaaaaaaaaaaA";
const KEY_B = "BbbbbbbbbbbbbbbbbbbbbB";

let workspace: string;
let previousCwd: string;

beforeEach(async () => {
  previousCwd = process.cwd();
  workspace = await mkdtemp(path.join(tmpdir(), "cc-tools-"));
  await writeFile(
    path.join(workspace, "Button.figma.tsx"),
    `figma.connect(WebButton, "https://figma.com/design/${KEY_A}/DS?node-id=1-2");\n` +
      `figma.connect(AppButton, "https://figma.com/design/${KEY_B}/DS?node-id=1-2");`
  );
  process.chdir(workspace);
});

afterEach(async () => {
  process.chdir(previousCwd);
  await rm(workspace, { recursive: true, force: true });
});

type Answer = (type: string, nodeIds?: string[]) => Omit<BridgeResponse, "requestId" | "type">;

/** A registered tool handler, over a fake node whose plugin answers from file `answeredBy`. */
function tool(
  name: string,
  connected: ConnectedFile[],
  answer: Answer = () => ({}),
  departed: string[] = []
) {
  const handlers = new Map<string, (...args: any[]) => Promise<any>>();
  registerTools(
    { tool: (tool: string, ...args: any[]) => handlers.set(tool, args.at(-1)) } as any,
    {
      listConnectedFiles: () => connected,
      departedKeys: () => departed,
      sendWithParams: async (
        type: string,
        nodeIds?: string[],
        _params?: unknown,
        fileKey?: string
      ) => {
        const answered = answer(type, nodeIds);
        // As the bridge labels it: a fileKey that is the answering file's own key was matched
        // as a key. An answer that lists matchedBy (even as undefined) keeps its own.
        const byKey =
          fileKey !== undefined && answered.fileKey === fileKey && !("matchedBy" in answered);
        return { type, requestId: "r", ...(byKey ? { matchedBy: "key" } : {}), ...answered };
      },
    } as any,
    0
  );
  return handlers.get(name)!;
}

const text = (result: { content: Array<{ text?: string }> }) =>
  result.content.map((block) => block.text ?? "").join("\n");

describe("get_code_connect_map (local index only)", () => {
  test("A's real key with only B connected reports A's mapping", async () => {
    const result = await tool("get_code_connect_map", [{ fileKey: KEY_B, fileName: "App" }])({
      nodeIds: ["1:2"],
      fileKey: KEY_A,
    });
    expect(text(result)).toContain("WebButton");
    expect(text(result)).not.toContain("AppButton");
  });

  // Keys the local mappings use win before any name or stale-key fallback, however short.
  describe("a short key the local mappings use", () => {
    beforeEach(async () => {
      await writeFile(
        path.join(workspace, "Short.figma.tsx"),
        'figma.connect(ShortButton, "https://figma.com/design/AbC/DS?node-id=7-7");\n' +
          'figma.connect(ZedButton, "https://figma.com/design/Zed/DS?node-id=7-7");'
      );
    });
    const connected = [{ fileKey: "Zed", fileName: "Zed file" }];

    test("with nodeIds, picks that file's mapping, not the connected file's", async () => {
      const result = await tool(
        "get_code_connect_map",
        connected
      )({
        nodeIds: ["7:7"],
        fileKey: "AbC",
      });
      expect(text(result)).toContain("ShortButton");
      expect(text(result)).not.toContain("ZedButton");
    });

    test("without nodeIds, lists that file's mappings only", async () => {
      const result = await tool("get_code_connect_map", connected)({ fileKey: "AbC" });
      expect(text(result)).toContain("ShortButton");
      expect(text(result)).not.toContain("ZedButton");
      expect(text(result)).not.toContain("WebButton");
    });

    test("without nodeIds, a connected file's name lists that file's mappings", async () => {
      const result = await tool("get_code_connect_map", connected)({ fileKey: "Zed file" });
      expect(text(result)).toContain("ZedButton");
      expect(text(result)).not.toContain("ShortButton");
    });
  });
});

describe("get_code_connect_map with a filter that matches no file", () => {
  const connected = [
    { fileKey: KEY_A, fileName: "Web" },
    { fileKey: KEY_B, fileName: "App" },
  ];

  test("without nodeIds, says no file matches and lists no mappings", async () => {
    const result = await tool("get_code_connect_map", connected)({ fileKey: "nope" });
    expect(text(result)).toContain('No file matches "nope"');
    expect(text(result)).toContain(`"Web" (fileKey: ${KEY_A})`);
    expect(text(result)).not.toContain("WebButton");
    expect(text(result)).not.toContain("AppButton");
  });

  test("with nodeIds, says no file matches rather than guessing", async () => {
    const result = await tool(
      "get_code_connect_map",
      connected
    )({
      nodeIds: ["1:2"],
      fileKey: "nope",
    });
    expect(text(result)).toContain('No file matches "nope"');
    expect(text(result)).not.toContain("WebButton");
  });

  test("a filter that reaches only a session key asks for the file's URL key", async () => {
    const result = await tool("get_code_connect_map", [
      { fileKey: "unsaved-1-1", fileName: "Draft" },
    ])({ fileKey: "nope" });
    expect(text(result)).toContain('"Draft" (fileKey: unsaved-1-1)');
    expect(text(result)).toContain("key from the file's URL");
    expect(text(result)).not.toContain("WebButton");
    expect(text(result)).not.toContain("AppButton");
  });

  // Round 4: a filter reaching a file known only by its relay key listed every mapping.
  test("a filter that reaches a relay- or -w-keyed file asks for the URL key too", async () => {
    for (const fileKey of ["relay-mhx2k3-ab12cd34", "relay-mhx2k3-ab12cd34-w1a2b"]) {
      for (const filter of [fileKey, "Draft"]) {
        const result = await tool("get_code_connect_map", [{ fileKey, fileName: "Draft" }])({
          fileKey: filter,
        });
        expect(text(result)).toContain(`"Draft" (fileKey: ${fileKey})`);
        expect(text(result)).toContain("key from the file's URL");
        expect(text(result)).not.toContain("WebButton");
        expect(text(result)).not.toContain("AppButton");
      }
    }
  });

  test("a known departed session key never lists the only open file's mappings", async () => {
    const result = await tool(
      "get_code_connect_map",
      [{ fileKey: KEY_B, fileName: "App" }],
      undefined,
      ["unsaved-mfx2k8q1-a1b2c3d4"]
    )({ fileKey: "unsaved-mfx2k8q1-a1b2c3d4" });
    expect(text(result)).not.toContain("AppButton");
    expect(text(result)).toContain("key from the file's URL");
  });

  test("an unknown session-shaped key says it may be closed or not open, and lists nothing", async () => {
    const result = await tool("get_code_connect_map", [{ fileKey: KEY_B, fileName: "App" }])({
      fileKey: "unsaved-mfx2k8q1-a1b2c3d4",
    });
    expect(text(result)).not.toContain("AppButton");
    expect(text(result)).toContain("may be a session that has closed, or a file that is not open");
    expect(text(result)).toContain("list_files");
  });

  // File A (no mappings) closed; B, still open with mappings, is displayed under A's real key.
  // A's key must never bring back B's mappings.
  for (const nodeIds of [undefined, ["1:2"]]) {
    test(`a departed real key never returns a same-named open file's mappings (${nodeIds ? "with" : "without"} nodeIds)`, async () => {
      const aKey = "AaaaClosedAaaaClosedA1";
      const result = await tool(
        "get_code_connect_map",
        [{ fileKey: KEY_B, fileName: aKey }],
        undefined,
        [aKey]
      )({ fileKey: aKey, ...(nodeIds ? { nodeIds } : {}) });
      expect(text(result)).not.toContain("AppButton");
      expect(text(result)).not.toContain("WebButton");
      expect(JSON.parse(result.content[0].text).mappings).toEqual([]);
    });
  }

  test("an open file named like a session key is looked up by name", async () => {
    const result = await tool("get_code_connect_map", [
      { fileKey: KEY_B, fileName: "unsaved-template-v2" },
      { fileKey: KEY_A, fileName: "Web" },
    ])({ nodeIds: ["1:2"], fileKey: "unsaved-template-v2" });
    expect(text(result)).toContain("AppButton");
    expect(text(result)).not.toContain("WebButton");
  });

  // Callers parse the first block as JSON (R-X-01). A filter that scopes nothing keeps that
  // envelope, says why in a status field, and puts the guidance in a second block.
  describe("the first block stays JSON when the filter scopes nothing", () => {
    const draft = { fileKey: "unsaved-1-1", fileName: "Draft" };
    const cases = [
      { name: "no file matches", files: connected, fileKey: "nope", status: "no-match" },
      {
        name: "a connected session-key file",
        files: [draft],
        fileKey: "Draft",
        status: "needs-url-key",
        file: draft,
      },
      {
        name: "a known departed session key",
        files: [{ fileKey: KEY_B, fileName: "App" }],
        fileKey: "unsaved-mfx2k8q1-a1b2c3d4",
        status: "needs-url-key",
        departed: ["unsaved-mfx2k8q1-a1b2c3d4"],
      },
      {
        name: "an unknown session-shaped key",
        files: [{ fileKey: KEY_B, fileName: "App" }],
        fileKey: "unsaved-mfx2k8q1-a1b2c3d4",
        status: "unknown-session",
      },
    ];
    for (const each of cases as Array<(typeof cases)[number] & { departed?: string[] }>) {
      for (const nodeIds of [undefined, ["1:2"]]) {
        test(`${each.name}, ${nodeIds ? "with" : "without"} nodeIds`, async () => {
          const result = await tool(
            "get_code_connect_map",
            each.files,
            undefined,
            each.departed
          )({
            fileKey: each.fileKey,
            ...(nodeIds ? { nodeIds } : {}),
          });
          // The exact shape of a normal answer of that form (R-X-01): with nodeIds a lookup
          // answers `unmapped` too, so a refusal does as well, empty.
          expect(JSON.parse(result.content[0].text)).toEqual({
            mappings: [],
            ...(nodeIds ? { unmapped: [] } : {}),
            filter: {
              status: each.status,
              requested: each.fileKey,
              ...(each.file ? { file: each.file } : {}),
            },
            filesScanned: 1,
            errors: [],
          });
          expect(result.content[1].text.length).toBeGreaterThan(0);
        });
      }
    }
  });

  test("an omitted filter still lists every mapping", async () => {
    const result = await tool("get_code_connect_map", connected)({});
    expect(text(result)).toContain("WebButton");
    expect(text(result)).toContain("AppButton");
  });

  test("a connected file's key-shaped name resolves to that file", async () => {
    const result = await tool("get_code_connect_map", [
      { fileKey: KEY_B, fileName: "MarketingDesignSystem" },
    ])({ nodeIds: ["1:2"], fileKey: "MarketingDesignSystem" });
    expect(text(result)).toContain("AppButton");
    expect(text(result)).not.toContain("WebButton");
  });
});

describe("get_code_connect_suggestions results", () => {
  test("is an error when every node failed, keeping each node's reason", async () => {
    const result = await tool("get_code_connect_suggestions", [], () => ({
      error: "Component not found",
      fileKey: KEY_A,
      fileName: "Web",
    }))({ nodeIds: ["1:1", "1:2"] });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('"nodeId": "1:1"');
    expect(text(result)).toContain("Component not found");
  });

  test("is a success when at least one node answered", async () => {
    let calls = 0;
    const result = await tool("get_code_connect_suggestions", [], () =>
      ++calls === 1
        ? { error: "Component not found", fileKey: KEY_A, fileName: "Web", session: "s1" }
        : { data: { id: "1:2", name: "Button" }, fileKey: KEY_A, fileName: "Web", session: "s1" }
    )({ nodeIds: ["1:1", "1:2"] });
    expect(result.isError).toBeUndefined();
  });
});

describe("plugin-backed Code Connect keys come from the file that answered", () => {
  const component =
    (fileKey: string): Answer =>
    (type, nodeIds) => ({
      data:
        type === "get_design_context"
          ? { context: [{ id: "1:2", name: "Button", type: "COMPONENT" }] }
          : type === "get_screenshot"
            ? { exports: [] }
            : { id: nodeIds?.[0] ?? "1:2", name: "Button" },
      fileKey,
      fileName: "App",
      session: "s1",
    });

  test("get_design_context maps by the key of the file that gave the tree", async () => {
    // No connection list says which file this is; the tree read's own answer does.
    const result = await tool("get_design_context", [], component(KEY_B))({ nodeId: "1:2" });
    expect(text(result)).toContain("AppButton");
    expect(text(result)).not.toContain("WebButton");
  });

  // The tree's own answer names its key even without a session (a 0.12 relay). The mapping
  // reads only that answer, so it still uses the key; only follow-ups need the session.
  test("get_design_context maps the tree by its answer's key even without a session", async () => {
    const sent: string[] = [];
    const result = await tool("get_design_context", [], (type, nodeIds) => {
      sent.push(type);
      const { session: _session, ...noSession } = component(KEY_B)(type, nodeIds);
      return noSession;
    })({ nodeId: "1:2" });
    expect(text(result)).toContain("AppButton");
    expect(text(result)).not.toContain("WebButton");
    // The screenshot is still skipped: it would be a follow-up.
    expect(sent).toEqual(["get_design_context"]);
    expect(text(result)).toContain("Screenshot and assets skipped");
  });

  // Node ids recur across files, so the key decides which mapping is claimed. A key in the
  // workspace's mappings that equals the open file's name must not be claimed for it when the
  // bridge found the file by that name.
  test("get_design_context found by name never claims a mapping keyed by that name", async () => {
    await writeFile(
      path.join(workspace, "Named.figma.tsx"),
      'figma.connect(NamedButton, "https://figma.com/design/App/DS?node-id=1-2");'
    );
    const answer = component("unsaved-1-1");
    const result = await tool("get_design_context", [], (type, ids) => ({
      ...answer(type, ids),
      matchedBy: "name",
    }))({ nodeId: "1:2", fileKey: "App" });
    expect(text(result)).not.toContain("NamedButton");
  });

  // With ONE mapping for the id, a lookup with no key would find it by id alone. A rejected
  // name must skip the lookup, not fall back to an unscoped one.
  describe("a name rejected as a key skips the lookup, even with one mapping for the id", () => {
    beforeEach(async () => {
      await writeFile(
        path.join(workspace, "Only.figma.tsx"),
        'figma.connect(OnlyButton, "https://figma.com/design/App/DS?node-id=5-5");'
      );
    });
    const byName: Answer = (type, nodeIds) => ({
      data:
        type === "get_design_context"
          ? { context: [{ id: "5:5", name: "Button", type: "COMPONENT" }] }
          : type === "get_screenshot"
            ? { exports: [] }
            : { id: nodeIds?.[0] ?? "5:5", name: "Button" },
      fileKey: "unsaved-1-1",
      fileName: "App",
      session: "s1",
      matchedBy: "name",
    });

    test("get_design_context", async () => {
      const result = await tool(
        "get_design_context",
        [],
        byName
      )({ nodeId: "5:5", fileKey: "App" });
      expect(text(result)).not.toContain("OnlyButton");
    });

    // The first answer found the file by name. A later one goes exactly to that key, so it says
    // "key", and by then the file reports another name. The scope must not be re-derived.
    test("get_code_connect_suggestions keeps the first answer's scope for the batch", async () => {
      let calls = 0;
      const result = await tool("get_code_connect_suggestions", [], (type, nodeIds) =>
        ++calls === 1
          ? byName(type, nodeIds)
          : { ...byName(type, nodeIds), fileName: "Renamed", matchedBy: "key" }
      )({ nodeIds: ["5:5", "5:5"], fileKey: "App" });
      expect(calls).toBe(2);
      expect(text(result)).not.toContain("OnlyButton");
    });

    test("get_code_connect_suggestions takes its scope from a first answer that failed", async () => {
      let calls = 0;
      const result = await tool("get_code_connect_suggestions", [], (type, nodeIds) =>
        ++calls === 1
          ? { ...byName(type, nodeIds), data: undefined, error: "Component not found" }
          : { ...byName(type, nodeIds), fileName: "Renamed", matchedBy: "key" }
      )({ nodeIds: ["9:9", "5:5"], fileKey: "App" });
      expect(text(result)).not.toContain("OnlyButton");
    });

    test("get_code_connect_suggestions", async () => {
      const result = await tool(
        "get_code_connect_suggestions",
        [],
        byName
      )({
        nodeIds: ["5:5"],
        fileKey: "App",
      });
      expect(text(result)).not.toContain("OnlyButton");
    });

    test("with no key at all, the single mapping is still found by id", async () => {
      const unnamed: Answer = (type, ids) => ({
        ...byName(type, ids),
        matchedBy: undefined,
      });
      const result = await tool("get_design_context", [], unnamed)({ nodeId: "5:5" });
      expect(text(result)).toContain("OnlyButton");
    });
  });

  test("get_design_context on an unsaved file uses the caller's real key", async () => {
    const result = await tool(
      "get_design_context",
      [],
      component("unsaved-1-1")
    )({ nodeId: "1:2", fileKey: KEY_A });
    expect(text(result)).toContain("WebButton");
  });

  test("get_code_connect_suggestions reports the answering file's mapping", async () => {
    const result = await tool(
      "get_code_connect_suggestions",
      [{ fileKey: KEY_A, fileName: "Web" }],
      component(KEY_B)
    )({ nodeIds: ["1:2"], fileKey: "App" });
    expect(text(result)).toContain("AppButton");
    expect(text(result)).not.toContain("WebButton");
  });

  test("add_code_connect_map writes the answering file's key into the URL", async () => {
    // The connection list names another file; the exact answer is what counts.
    const result = await tool(
      "add_code_connect_map",
      [{ fileKey: KEY_A, fileName: "Web" }],
      component(KEY_B)
    )({
      nodeId: "9:9",
      component: "Card",
      importPath: "./Card",
      file: "Card.figma.tsx",
      fileKey: KEY_B,
    });
    expect(result.isError).toBeUndefined();
    const written = await readFile(path.join(workspace, "Card.figma.tsx"), "utf8");
    expect(written).toContain(`/design/${KEY_B}/`);
  });

  test("add_code_connect_map on an unsaved file uses the caller's real key", async () => {
    // The file is named exactly by its session key; the real key comes as figmaFileKey.
    const result = await tool(
      "add_code_connect_map",
      [],
      component("unsaved-1-1")
    )({
      nodeId: "9:9",
      component: "Card",
      importPath: "./Card",
      file: "Card.figma.tsx",
      fileKey: "unsaved-1-1",
      figmaFileKey: KEY_A,
    });
    expect(result.isError).toBeUndefined();
    const written = await readFile(path.join(workspace, "Card.figma.tsx"), "utf8");
    expect(written).toContain(`/design/${KEY_A}/`);
  });

  test("get_design_context on a relay-keyed file uses the caller's real key", async () => {
    for (const answered of ["relay-mhx2k3-ab12cd34", "relay-mhx2k3-ab12cd34-w1a2b"]) {
      const result = await tool(
        "get_design_context",
        [],
        component(answered)
      )({ nodeId: "1:2", fileKey: KEY_B });
      expect(text(result)).toContain("AppButton");
      expect(text(result)).not.toContain("WebButton");
    }
  });

  // Round 8: a padded URL key fell back to the node id alone, so the one mapping for 1:2 (in
  // another Figma file) was attached to this relay-keyed file.
  test("a padded URL key never claims another file's mapping for a colliding node id", async () => {
    await writeFile(
      path.join(workspace, "Button.figma.tsx"),
      `figma.connect(WebButton, "https://figma.com/design/${KEY_A}/DS?node-id=1-2");\n`
    );
    const padded = `  ${KEY_B} `;
    const context = await tool(
      "get_design_context",
      [],
      component("relay-mhx2k3-ab12cd34")
    )({ nodeId: "1:2", fileKey: padded });
    expect(text(context)).not.toContain("WebButton");
    const suggestions = await tool(
      "get_code_connect_suggestions",
      [],
      component("relay-mhx2k3-ab12cd34")
    )({ nodeIds: ["1:2"], fileKey: padded });
    expect(text(suggestions)).not.toContain("WebButton");
    // The same key unpadded scopes the same way.
    const bare = await tool(
      "get_design_context",
      [],
      component("relay-mhx2k3-ab12cd34")
    )({ nodeId: "1:2", fileKey: KEY_B });
    expect(text(bare)).not.toContain("WebButton");
  });

  test("add_code_connect_map never writes a relay key into the URL", async () => {
    const result = await tool(
      "add_code_connect_map",
      [],
      component("relay-mhx2k3-ab12cd34-w1a2b")
    )({
      nodeId: "9:9",
      component: "Card",
      importPath: "./Card",
      file: "Card.figma.tsx",
      fileKey: "relay-mhx2k3-ab12cd34-w1a2b",
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Pass figmaFileKey");
  });
});

// The mapping file is written from one plugin's answer, so that answer must say exactly which
// file and plugin session gave it. An older leader can omit them, or ignore `exact` and answer
// from another file; either way nothing is written.
describe("add_code_connect_map needs the answering file's identity", () => {
  const write = (fileKey?: string) => ({
    nodeId: "9:9",
    component: "Card",
    importPath: "./Card",
    file: "Card.figma.tsx",
    figmaFileKey: KEY_A,
    ...(fileKey === undefined ? {} : { fileKey }),
  });
  const answering =
    (fields: Partial<BridgeResponse>): Answer =>
    () => ({ data: { id: "9:9", name: "Card" }, ...fields });
  const nothingWritten = () =>
    expect(readFile(path.join(workspace, "Card.figma.tsx"), "utf8")).rejects.toThrow();

  test("a 0.11 answer, with no file named, is refused", async () => {
    const result = await tool("add_code_connect_map", [], answering({}))(write());
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("did not say which file");
    await nothingWritten();
  });

  test("a 0.12 answer, with a key but no plugin session, is refused", async () => {
    const result = await tool(
      "add_code_connect_map",
      [],
      answering({ fileKey: "relay-a-1", fileName: "Kit", matchedBy: "key" })
    )(write("relay-a-1"));
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("plugin session");
    await nothingWritten();
  });

  test("an answer from another file than the relay key given is refused", async () => {
    // An older leader ignored `exact` and used the only open file.
    const result = await tool(
      "add_code_connect_map",
      [],
      answering({ fileKey: "relay-b-2", fileName: "Kit", session: "s9", matchedBy: "only-file" })
    )(write("relay-a-1"));
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("relay-a-1");
    expect(text(result)).toContain("relay-b-2");
    await nothingWritten();
  });

  test("an answer that does not say how the key found the file is refused", async () => {
    const result = await tool(
      "add_code_connect_map",
      [],
      answering({ fileKey: "relay-a-1", fileName: "Kit", session: "s1", matchedBy: undefined })
    )(write("relay-a-1"));
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("without saying how it found it");
    await nothingWritten();
  });

  test("the exact key and its session, confirmed, are written", async () => {
    const result = await tool(
      "add_code_connect_map",
      [],
      answering({ fileKey: "relay-a-1", fileName: "Kit", session: "s1", matchedBy: "key" })
    )(write("relay-a-1"));
    expect(result.isError).toBeUndefined();
    const written = await readFile(path.join(workspace, "Card.figma.tsx"), "utf8");
    expect(written).toContain(`/design/${KEY_A}/`);
  });

  // The bridge routes a padded key by its trimmed value and answers with that key, so the
  // confirmation compares against the trimmed key too.
  test("a padded exact key, confirmed by its trimmed answer, is written", async () => {
    const result = await tool(
      "add_code_connect_map",
      [],
      answering({ fileKey: "relay-a-1", fileName: "Kit", session: "s1", matchedBy: "key" })
    )(write(" relay-a-1 "));
    expect(result.isError).toBeUndefined();
  });
});

// add_code_connect_map writes a workspace file from what one plugin confirms. Sent to a guessed
// relaunch, it could pair file B's component with file A's figmaFileKey, so it needs the exact
// key of a file connected right now.
describe("add_code_connect_map through a real relay", () => {
  test("a departed key is refused, even with a likely relaunch open, and nothing is written", async () => {
    const { Leader } = await import("./leader.js");
    const { Node } = await import("./node.js");
    const { WebSocket } = await import("ws");
    const leader = new Leader(0);
    await leader.start();
    const port = leader.address()!.port;
    const open = (fileKey: string) =>
      new Promise<InstanceType<typeof WebSocket>>((resolve, reject) => {
        const socket = new WebSocket(
          `ws://127.0.0.1:${port}/ws?fileKey=${fileKey}&fileName=App&editorType=figma`
        );
        socket.once("open", () => resolve(socket));
        socket.once("error", reject);
      });
    const before = await open("unsaved-a");
    before.close();
    const bridge = leader.getBridge();
    for (let i = 0; i < 200 && bridge.listConnectedFiles().length > 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const after = await open("unsaved-b");
    let received = false;
    after.on("message", (raw) => {
      received = true;
      const request = JSON.parse(raw.toString());
      after.send(JSON.stringify({ ...request, data: { id: "9:9", name: "Card" } }));
    });
    try {
      const node = new Node(port); // never became leader, so it proxies over /rpc
      const tools = new Map<string, (...args: any[]) => Promise<any>>();
      registerTools(
        { tool: (name: string, ...args: any[]) => tools.set(name, args.at(-1)) } as any,
        node,
        port
      );
      const result = await tools.get("add_code_connect_map")!({
        nodeId: "9:9",
        component: "Card",
        importPath: "./Card",
        file: "Card.figma.tsx",
        figmaFileKey: KEY_A,
        fileKey: "unsaved-a",
      });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("no longer connected");
      expect(received).toBe(false);
      await expect(readFile(path.join(workspace, "Card.figma.tsx"), "utf8")).rejects.toThrow();
    } finally {
      after.terminate();
      leader.stop();
    }
  });

  // The identity the write needs (key, session, matchedBy) survives the follower hop.
  test("the exact relay key, through a follower, confirms its file and writes", async () => {
    const { Leader } = await import("./leader.js");
    const { Node } = await import("./node.js");
    const { WebSocket } = await import("ws");
    const leader = new Leader(0);
    await leader.start();
    const port = leader.address()!.port;
    const plugin = await new Promise<InstanceType<typeof WebSocket>>((resolve, reject) => {
      const socket = new WebSocket(
        `ws://127.0.0.1:${port}/ws?fileKey=relay-a-1&fileName=App&session=s1&durable=1`
      );
      socket.once("open", () => resolve(socket));
      socket.once("error", reject);
    });
    plugin.on("message", (raw) => {
      const request = JSON.parse(raw.toString());
      plugin.send(JSON.stringify({ ...request, data: { id: "9:9", name: "Card" } }));
    });
    try {
      const node = new Node(port); // never became leader, so it proxies over /rpc
      const tools = new Map<string, (...args: any[]) => Promise<any>>();
      registerTools(
        { tool: (name: string, ...args: any[]) => tools.set(name, args.at(-1)) } as any,
        node,
        port
      );
      const result = await tools.get("add_code_connect_map")!({
        nodeId: "9:9",
        component: "Card",
        importPath: "./Card",
        file: "Card.figma.tsx",
        figmaFileKey: KEY_A,
        fileKey: "relay-a-1",
      });
      expect(result.isError).toBeUndefined();
      const written = await readFile(path.join(workspace, "Card.figma.tsx"), "utf8");
      expect(written).toContain(`/design/${KEY_A}/`);
    } finally {
      plugin.terminate();
      leader.stop();
    }
  });
});
