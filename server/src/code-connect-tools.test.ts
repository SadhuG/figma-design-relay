import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { Node } from "./node.js";
import { callTool, fakeNode, jsonOf, startRelay, tempDir, textOf } from "./testing/harness.js";
import type { BridgeResponse, ConnectedFile } from "./types.js";

// One node id, 1:2, is mapped in two Figma files. Which mapping a tool reports depends only on
// which file key it uses, so each test pins down where that key comes from.
const KEY_A = "AaaaaaaaaaaaaaaaaaaaaA";
const KEY_B = "BbbbbbbbbbbbbbbbbbbbbB";
const RELAY = "relay-mhx2k3-ab12cd34";
const SECOND = `${RELAY}-w1a2b`;
const SESSION = "unsaved-mfx2k8q1-a1b2c3d4";
const web = { fileKey: KEY_A, fileName: "Web" };
const app = { fileKey: KEY_B, fileName: "App" };

const dir = tempDir({ chdir: true });
const connect = (component: string, key: string, id = "1-2") =>
  `figma.connect(${component}, "https://figma.com/design/${key}/DS?node-id=${id}");\n`;
const MAPPINGS = "Button.figma.tsx";
const map = (source: string) => writeFileSync(dir.file(MAPPINGS), source);
beforeEach(() => map(connect("WebButton", KEY_A) + connect("AppButton", KEY_B)));
afterEach(() => rmSync(dir.file("Card.figma.tsx"), { force: true }));

/** The components a result names, of those the test mapped. */
const found = (result: Parameters<typeof textOf>[0]) =>
  [...new Set(textOf(result).match(/\b(Web|App|Short|Named)Button\b/g))].sort();

describe("get_code_connect_map", () => {
  const lookup = (args: object, files: ConnectedFile[], departed?: string[]) =>
    callTool(fakeNode(undefined, files, departed), "get_code_connect_map", args);

  test("uses a real key as given, a name's file, and lists everything without a filter", async () => {
    for (const ids of [{}, { nodeIds: ["1:2"] }]) {
      expect(found(await lookup({ ...ids, fileKey: KEY_A }, [app]))).toEqual(["WebButton"]);
      expect(found(await lookup({ ...ids, fileKey: "app" }, [web, app]))).toEqual(["AppButton"]);
    }
    expect(found(await lookup({}, [web, app]))).toEqual(["AppButton", "WebButton"]);
    map(connect("ShortButton", "AbC"));
    expect(found(await lookup({ fileKey: "AbC" }, [app]))).toEqual(["ShortButton"]);
  });

  test("a closed file's real key never returns a same-named open file's mappings", async () => {
    const closed = "AaaaClosedAaaaClosedA1";
    const files = [{ fileKey: KEY_B, fileName: closed }];
    for (const ids of [{}, { nodeIds: ["1:2"] }]) {
      expect(found(await lookup({ ...ids, fileKey: closed }, files, [closed]))).toEqual([]);
    }
  });

  // Callers parse the first block as JSON: it keeps its shape, empty, beside the guidance.
  const draft = { fileKey: SESSION, fileName: "Draft" };
  const second = { fileKey: SECOND, fileName: "Draft" };
  const cases: Array<[string, string, ConnectedFile[], string, string, ConnectedFile?]> = [
    ["no file matches", "nope", [web, app], "no-match", `"Web" (fileKey: ${KEY_A})`],
    [
      "a name on a session key",
      "Draft",
      [draft],
      "needs-url-key",
      "key from the file's URL",
      draft,
    ],
    ["a -w key", SECOND, [second], "needs-url-key", "key from the file's URL", second],
    ["a closed file's key", RELAY, [app], "needs-url-key", "no longer connected"],
    ["an unknown relay key", SESSION, [app], "unknown-session", "may be a session that has closed"],
  ];
  for (const [name, fileKey, files, status, guidance, file] of cases) {
    test(`a filter that scopes nothing answers empty and says why: ${name}`, async () => {
      for (const ids of [{}, { nodeIds: ["1:2"] }]) {
        const result = await lookup({ ...ids, fileKey }, files, [RELAY]);
        expect(jsonOf(result)).toEqual({
          mappings: [],
          ...("nodeIds" in ids && { unmapped: [] }),
          filter: { status, requested: fileKey, ...(file && { file }) },
          filesScanned: 1,
          errors: [],
        });
        expect(textOf(result)).toContain(guidance);
      }
    });
  }
});

/** A plugin holding one component, answering as the given file. */
const answering =
  (fields: Partial<BridgeResponse>, id = "1:2") =>
  ({ type, nodeIds }: { type: string; nodeIds?: string[] }): Partial<BridgeResponse> => ({
    data:
      type === "get_design_context"
        ? { context: [{ id, name: "Button", type: "COMPONENT" }] }
        : type === "get_screenshot"
          ? { exports: [] }
          : { id: nodeIds?.[0] ?? id, name: "Button" },
    fileName: "App",
    session: "s1",
    ...fields,
  });

describe("reads scope mappings by the file that answered", () => {
  const TOOLS = {
    get_design_context: (id: string) => ({ nodeId: id }),
    get_code_connect_suggestions: (id: string) => ({ nodeIds: [id] }),
  };
  for (const [name, args] of Object.entries(TOOLS)) {
    const mapped = async (fields: Partial<BridgeResponse>, fileKey?: string) =>
      found(await callTool(fakeNode(answering(fields), [web]), name, { ...args("1:2"), fileKey }));

    test(`${name} uses its key, else the caller's real one, else none`, async () => {
      expect(await mapped({ fileKey: KEY_B }, "App")).toEqual(["AppButton"]);
      for (const fileKey of [SESSION, RELAY, SECOND]) {
        expect(await mapped({ fileKey }, ` ${KEY_A} `)).toEqual(["WebButton"]);
      }
      // The one mapping for 1:2 is in another file.
      map(connect("WebButton", KEY_A));
      expect(await mapped({ fileKey: RELAY }, ` ${KEY_B} `)).toEqual([]);
      expect(await mapped({ fileKey: RELAY })).toEqual(["WebButton"]);
    });

    test(`${name} never claims a mapping whose key is only the file's name`, async () => {
      map(connect("NamedButton", "App"));
      expect(await mapped({ fileKey: SESSION, matchedBy: "name" }, "App")).toEqual([]);
    });
  }

  test("get_design_context maps an answer without a session, and skips the follow-ups", async () => {
    const node = fakeNode(answering({ fileKey: KEY_B, session: undefined }));
    const result = await callTool(node, "get_design_context", { nodeId: "1:2" });
    expect(found(result)).toEqual(["AppButton"]);
    expect(node.sent.map(({ type }) => type)).toEqual(["get_design_context"]);
    expect(textOf(result)).toContain("Screenshot and assets skipped");
  });

  // Later requests go exactly to the first answer's key, so they say "key"; by then the file may
  // have another name too.
  for (const error of [undefined, "Component not found"]) {
    test(`a batch of suggestions keeps the first answer's scope (error: ${error})`, async () => {
      map(connect("NamedButton", "App"));
      const answers = [
        { fileKey: SESSION, matchedBy: "name", error },
        { fileKey: SESSION, matchedBy: "key", fileName: "Renamed" },
      ] as const;
      const node = fakeNode((sent) => answering(answers[node.sent.length - 1])(sent));
      const args = { nodeIds: ["1:2", "1:2"], fileKey: "App" };
      const result = await callTool(node, "get_code_connect_suggestions", args);
      expect(node.sent).toHaveLength(2);
      expect(found(result)).toEqual([]);
      expect(result.isError).toBeUndefined();
    });
  }

  test("suggestions are an error only when every node failed", async () => {
    const node = fakeNode(answering({ fileKey: KEY_A, error: "Component not found" }));
    const args = { nodeIds: ["1:1", "1:2"] };
    const result = await callTool(node, "get_code_connect_suggestions", args);
    expect(result.isError).toBe(true);
    expect(jsonOf(result).suggestions).toEqual([
      { nodeId: "1:1", error: "Component not found" },
      { nodeId: "1:2", error: "Component not found" },
    ]);
    const empty = fakeNode(() => ({ data: null, fileKey: KEY_A, session: "s1" }));
    expect((await callTool(empty, "get_code_connect_suggestions", args)).isError).toBe(true);
  });
});

describe("add_code_connect_map", () => {
  const FILE = "Card.figma.tsx";
  const args = { nodeId: "9:9", component: "Card", importPath: "./Card", file: FILE };
  const urlKey = async () => /\/design\/(\w+)\//.exec(await readFile(dir.file(FILE), "utf8"))?.[1];

  const written: Array<[string, Partial<BridgeResponse>, object, string]> = [
    ["the answering file's key", { fileKey: KEY_B, matchedBy: "key" }, { fileKey: KEY_B }, KEY_B],
    ["the only file's key", { fileKey: KEY_B }, {}, KEY_B],
    [
      "figmaFileKey, for a file reached by its own relay key, padded or not",
      { fileKey: RELAY, matchedBy: "key" },
      { fileKey: ` ${RELAY} `, figmaFileKey: KEY_A },
      KEY_A,
    ],
  ];
  for (const [name, answer, extra, key] of written) {
    test(`writes ${name} into the URL`, async () => {
      const node = fakeNode(answering(answer), [web]);
      const result = await callTool(node, "add_code_connect_map", { ...args, ...extra });
      expect(result.isError).toBeUndefined();
      expect(await urlKey()).toBe(key);
    });
  }

  // The file is written from one plugin's answer, so the answer must say exactly which file and
  // session gave it. An older leader can leave them out, or answer from another file.
  const real = { figmaFileKey: KEY_A };
  const KEYED = { fileKey: RELAY, matchedBy: "key" } as const;
  const refused: Array<[string, Partial<BridgeResponse>, object, string[]]> = [
    ["a relay key alone", { fileKey: RELAY }, {}, ["Pass figmaFileKey"]],
    ["a -w key alone", { ...KEYED, fileKey: SECOND }, { fileKey: SECOND }, ["Pass figmaFileKey"]],
    [
      "a key-shaped file name",
      { fileKey: RELAY, fileName: "MobileDesignSystemV2", matchedBy: "name" },
      { fileKey: "MobileDesignSystemV2", ...real },
      ["matched a file by its name", "figmaFileKey"],
    ],
    ["an answer naming no file", {}, real, ["did not say which file"]],
    [
      "no session",
      { ...KEYED, session: undefined },
      { fileKey: RELAY, ...real },
      ["plugin session"],
    ],
    [
      "another file's answer",
      { fileKey: "relay-b-2", matchedBy: "only-file" },
      { fileKey: RELAY, ...real },
      [RELAY, "relay-b-2"],
    ],
    [
      "an answer that doesn't say how the key matched",
      { fileKey: RELAY },
      { fileKey: RELAY, ...real },
      ["without saying how it found it"],
    ],
  ];
  for (const [name, answer, extra, says] of refused) {
    test(`writes nothing for ${name}`, async () => {
      const node = fakeNode(answering(answer));
      const result = await callTool(node, "add_code_connect_map", { ...args, ...extra });
      expect(result.isError).toBe(true);
      for (const words of says) expect(textOf(result)).toContain(words);
      expect(node.sent.map(({ type }) => type)).toEqual(["get_context_for_code_connect"]);
      expect(existsSync(dir.file(FILE))).toBe(false);
    });
  }

  test("through a follower, needs the exact key of a file open now", async () => {
    const relay = await startRelay();
    try {
      const follower = new Node(relay.port);
      const add = (fileKey: string) =>
        callTool(follower, "add_code_connect_map", { ...args, ...real, fileKey });
      const answer = () => ({ data: { id: "9:9", name: "Card" } });
      await (await relay.plugin({ fileKey: "unsaved-a", fileName: "App" }, answer)).close();
      const relaunch = await relay.plugin({ fileKey: "unsaved-b", fileName: "App" }, answer);
      const gone = await add("unsaved-a");
      expect(gone.isError).toBe(true);
      expect(textOf(gone)).toContain("no longer connected");
      expect(relaunch.received).toEqual([]);
      expect(existsSync(dir.file(FILE))).toBe(false);

      await relay.plugin({ fileKey: RELAY, fileName: "App", session: "s1", durable: "1" }, answer);
      expect((await add(RELAY)).isError).toBeUndefined();
      expect(await urlKey()).toBe(KEY_A);
    } finally {
      relay.stop();
    }
  });
});
