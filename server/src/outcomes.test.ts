import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hookSchemaRefusals } from "./call-record.js";
import { CallHistory } from "./history.js";
import { Leader } from "./leader.js";
import { Node } from "./node.js";
import {
  connectPlugin,
  errorOf,
  jsonOf,
  tempDir,
  textOf,
  toolsOver,
  until,
} from "./testing/harness.js";
import type { FakePlugin } from "./testing/harness.js";
import { png, toBase64 } from "./testing/images.js";
import { registerTools } from "./tools.js";
import { VERSION } from "./version.js";

const dir = tempDir({ chdir: true });
const PIXEL = toBase64(png(1, 1));

/** The history's lines, each as its tool and what became of it. */
const outcomes = (): string[] =>
  !existsSync(dir.file("history.jsonl"))
    ? []
    : readFileSync(dir.file("history.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .map(({ tool, duplicate, errorKind }) =>
          [tool, duplicate ? "duplicate" : errorKind].filter(Boolean).join(" ")
        );

let leaderNode: Node;
let port: number;
let plugin: FakePlugin;
let answer: (request: any) => object;

beforeEach(async () => {
  rmSync(dir.file("history.jsonl"), { force: true });
  const probe = new Leader(0);
  await probe.start();
  ({ port } = probe.address()!);
  probe.stop();
  leaderNode = new Node(port, { history: new CallHistory(dir.file("history.jsonl")) });
  await leaderNode.becomeLeader();
  answer = ({ type, requestId, nodeIds }) => {
    const shot = { nodeId: nodeIds?.[0], nodeName: "N", base64: PIXEL, width: 1, height: 1 };
    if (type === "get_screenshot") return { exports: [shot] };
    if (type === "get_design_context")
      return { context: [{ id: "1:2", name: "C", type: "FRAME" }] };
    return { ok: true, value: requestId };
  };
  plugin = await connectPlugin(
    port,
    { fileKey: "relay-a", fileName: "A", session: "s1", pluginVersion: VERSION },
    (request) => {
      const data: any = answer(request);
      return data.error ? data : { data };
    }
  );
});
afterEach(() => {
  plugin.terminate();
  leaderNode.stop();
});

const closePlugin = async () => {
  plugin.terminate();
  await until(() => leaderNode.listConnectedFiles()!.length === 0);
};

// One tool call is one outcome in the history, whatever it asked of the plugin, and a keyed
// retry still gets its stored answer once the plugin has gone.
describe.each(["leader", "follower"])("tools on the %s", (role) => {
  const nodeOf = () => (role === "leader" ? leaderNode : new Node(port));
  const call = (name: string, args: object, tools = toolsOver(nodeOf(), undefined, port)) =>
    tools.get(name)!.call({ fileKey: "relay-a", ...args });
  const items = (format: string) => [
    { nodeId: "1:2", outputPath: "a.png", format },
    { nodeId: "1:3", outputPath: "b.png", format },
  ];

  test("a design context and its screenshot, or a batch of screenshots, is one call", async () => {
    await call("get_design_context", { nodeId: "1:2" });
    expect(plugin.received.map(({ type }) => type)).toContain("get_screenshot");
    expect(outcomes()).toEqual(["get_design_context"]);
    const saved = await call("save_screenshots", { items: items("PNG") });
    for (const name of ["a.png", "b.png"]) rmSync(dir.file(name));
    expect(jsonOf(saved).succeeded).toBe(2);
    expect(outcomes()).toEqual(["get_design_context", "save_screenshots"]);
    // The activity list keeps every request.
    const recent = (leaderNode as any).leader.getBridge().getActivity().recent();
    expect(recent.slice(0, 2).map(({ tool }: any) => tool)).toEqual([
      "get_screenshot",
      "get_screenshot",
    ]);
  });

  test("a batch refused before every export is one failure on the leader, none here on a follower", async () => {
    const result = jsonOf(await call("save_screenshots", { items: items("JPG") }));
    expect(result).toMatchObject({ failed: 2, hasErrors: true });
    expect(plugin.received).toEqual([]);
    // A follower's local failures are never counted (.claude/rules/server.md).
    expect(outcomes()).toEqual(role === "leader" ? ["save_screenshots validation"] : []);
  });

  test("an image hash Figma lost, then its bytes, is one create_image", async () => {
    writeFileSync(dir.file("hero.png"), Buffer.from(PIXEL, "base64"));
    const tools = toolsOver(nodeOf(), undefined, port);
    answer = ({ params }) =>
      params.imageHash
        ? { error: "image-missing: gone", code: "image-missing" }
        : { nodeId: "1:9", nodeType: "RECTANGLE", imageHash: "h1" };
    await call("create_image", { source: "hero.png" }, tools);
    const resent = await call("create_image", { source: "hero.png" }, tools);
    expect(jsonOf(resent).reused).toBe(false);
    expect(plugin.received).toHaveLength(3);
    expect(outcomes()).toEqual(["create_image", "create_image"]);
  });

  test("a stored answer outlives the plugin, and stays tied to its parameters", async () => {
    const args = { code: "return 1;", use: ["slug"], requestKey: "k" };
    const first = await call("run_script", args);
    writeFileSync(
      dir.file("page.json"),
      JSON.stringify({
        type: "FRAME",
        fills: [{ type: "IMAGE", url: `data:image/png;base64,${PIXEL}` }],
      })
    );
    const page = { source: "page.json", requestKey: "page" };
    await call("import_html_layers", page);
    answer = () => ({ error: "Boom. Changes: created 1:9" });
    const failing = { code: "throw 1;", use: ["slug"], requestKey: "bad" };
    await call("run_script", failing);
    await closePlugin();

    expect(jsonOf(await call("run_script", args))).toEqual({ ...jsonOf(first), duplicate: true });
    expect(jsonOf(await call("import_html_layers", page)).duplicate).toBe(true);
    expect(textOf(await call("run_script", failing))).toContain("Changes: created 1:9");
    expect(outcomes()).toEqual([
      ...["run_script", "import_html_layers", "run_script plugin"],
      ...["run_script duplicate", "import_html_layers duplicate", "run_script duplicate"],
    ]);
    const conflict = await call("run_script", { ...failing, code: "throw 2;" });
    expect(textOf(conflict)).toContain("with different parameters");
    // Nothing stored under this key: the version check can't be made, so nothing goes out.
    expect(textOf(await call("run_script", { ...args, requestKey: "new" }))).toContain(
      "Nothing was sent"
    );
    expect(plugin.received).toHaveLength(3);
  });

  test("a stored conflict still names the file that answered, by its own key", async () => {
    const node = nodeOf();
    const params = { query: "a", requestKey: "k" };
    const send = (query: string, fileKey: string, options?: object) =>
      node.sendWithParams(
        "search_design_system",
        undefined,
        { ...params, query },
        fileKey,
        options
      );
    await send("a", "relay-a");
    const conflict = await send("b", " relay-a ", { exact: true, storedOnly: true });
    expect(conflict).toMatchObject({ fileKey: "relay-a", fileName: "A", session: "s1" });
    expect(conflict.error).toContain("with different parameters");
  });
});

test("a call that fails before dispatch is the leader's one failure, and no follower's", async () => {
  const args = { source: "a.png", targetNodeId: "1:2", x: 4 };
  const result = await toolsOver(leaderNode, undefined, port).get("create_image")!.call(args);
  expect(result.isError).toBe(true);
  expect(await errorOf(leaderNode.sendWithParams("get_node", ["1:1"], {}, "relay-gone"))).not.toBe(
    ""
  );
  expect(outcomes()).toEqual(["create_image validation", "get_node not-connected"]);
  expect(new Node(port).startCall("create_image")).toBeUndefined();
});

test("a batch sent straight to the leader and refused before every export is one failure", async () => {
  const item = { nodeId: "1:2", outputPath: "a.png", format: "JPG" };
  const res = await fetch(`http://127.0.0.1:${port}/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tool: "save_screenshots",
      fileKey: "relay-a",
      params: { items: [item] },
    }),
  });
  expect((await res.json()).data).toMatchObject({ failed: 1, hasErrors: true });
  expect(outcomes()).toEqual(["save_screenshots validation"]);
});

describe("calls the MCP SDK refuses by schema", () => {
  test("are recorded once like the relay's own refusals, for tools that reach a plugin", async () => {
    const recorded: any[] = [];
    const sent: string[] = [];
    const node = {
      listConnectedFiles: () => [{ fileKey: "relay-a", fileName: "A" }],
      async sendWithParams(type: string) {
        sent.push(type);
        return { type, requestId: "r", data: {} };
      },
      startCall: (tool: string) =>
        Object.assign((_error?: string, how?: any) => recorded.push([tool, how?.errorKind]), {
          jobEnded() {},
        }),
    };
    const server = new McpServer({ name: "relay-test", version: "0.0.0" });
    registerTools(server, node as any, 0);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      (await client.callTool({ name, arguments: args })).isError ?? false;

    expect(await call("create_image")).toBe(true);
    expect(recorded.splice(0)).toEqual([["create_image", "validation"]]);
    expect(await call("create_image", { source: "a.png", targetNodeId: "1:2", x: 4 })).toBe(true);
    expect(recorded.splice(0)).toEqual([["create_image", "validation"]]);
    expect(sent).toEqual([]);
    // One that reaches the plugin is left to the bridge's record; one the relay answers alone
    // is not recorded at all.
    expect(await call("get_selection")).toBe(false);
    expect(await call("process_image")).toBe(true);
    expect([sent, recorded]).toEqual([["get_selection"], []]);
    await client.close();
    await server.close();
  });

  test("an SDK without the hooked step is reported once, not silently skipped", () => {
    // If an SDK update renames it, schema refusals would silently stop being recorded.
    expect(typeof (McpServer.prototype as any).validateToolInput).toBe("function");
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const bare = Object.assign(new McpServer({ name: "bare", version: "0" }), {
      validateToolInput: undefined,
    }) as any;
    expect(hookSchemaRefusals(bare, { startCall: () => undefined })).toBe(false);
    expect(hookSchemaRefusals(bare, { startCall: () => undefined })).toBe(false);
    const said = errors.mock.calls.filter(([line]) => String(line).includes("validateToolInput"));
    errors.mockRestore();
    expect(said).toHaveLength(1);
  });
});
