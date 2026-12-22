import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { CallHistory } from "./history.js";
import { Leader } from "./leader.js";
import { Node } from "./node.js";
import { registerTools } from "./tools.js";
import { VERSION } from "./version.js";

/**
 * A real leader with a history file, a fake current plugin, and the MCP tools running in the
 * leader's process or in a follower's: one tool call is one outcome, and a keyed retry still
 * gets its stored answer once the plugin has gone.
 */
type Tools = Map<string, (args: any) => Promise<any>>;
type Request = { type: string; requestId: string; params?: any; nodeIds?: string[] };

const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

let dir: string;
let previousCwd: string;
let leaderNode: Node;
let port: number;
let plugin: WebSocket;
let seen: Request[];
let answer: (request: Request) => Record<string, unknown>;

const toolsOn = (node: Node): Tools => {
  const tools: Tools = new Map();
  registerTools(
    { tool: (name: string, ...args: any[]) => tools.set(name, args.at(-1)) } as any,
    node,
    port
  );
  return tools;
};

/** The history's lines, each as its tool and what became of it. */
const outcomes = (): string[] =>
  readFileSync(join(dir, "history.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .map((e) => `${e.tool}${e.duplicate ? " duplicate" : e.errorKind ? ` ${e.errorKind}` : ""}`);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "relay-one-outcome-"));
  previousCwd = process.cwd();
  process.chdir(dir);
  const probe = new Leader(0);
  await probe.start();
  port = probe.address()!.port;
  probe.stop();
  leaderNode = new Node(port, { history: new CallHistory(join(dir, "history.jsonl")) });
  await leaderNode.becomeLeader();
  seen = [];
  answer = (request) => {
    if (request.type === "get_screenshot") {
      const nodeId = request.nodeIds![0];
      return {
        data: { exports: [{ nodeId, nodeName: "N", base64: PIXEL, width: 1, height: 1 }] },
      };
    }
    if (request.type === "get_design_context") {
      return { data: { context: [{ id: "1:2", name: "Card", type: "FRAME" }] } };
    }
    return { data: { ok: true, value: request.requestId } };
  };
  plugin = new WebSocket(
    `ws://127.0.0.1:${port}/ws?fileKey=relay-a&fileName=A&session=s1&pluginVersion=${VERSION}`
  );
  plugin.on("message", (raw) => {
    const request = JSON.parse(raw.toString()) as Request;
    if (!request.requestId || request.type === undefined) return;
    seen.push(request);
    plugin.send(
      JSON.stringify({ type: request.type, requestId: request.requestId, ...answer(request) })
    );
  });
  await new Promise<void>((resolve, reject) => {
    plugin.once("open", resolve);
    plugin.once("error", reject);
  });
});

afterEach(() => {
  plugin.terminate();
  leaderNode.stop();
  process.chdir(previousCwd);
  rmSync(dir, { recursive: true, force: true });
});

describe.each(["leader", "follower"])("tools on the %s", (role) => {
  const tools = () => toolsOn(role === "leader" ? leaderNode : new Node(port));

  test("a design context with its screenshot is one get_design_context", async () => {
    const result = await tools().get("get_design_context")!({ nodeId: "1:2", fileKey: "relay-a" });
    expect(result.isError).toBeUndefined();
    expect(seen.map((r) => r.type)).toContain("get_screenshot");
    expect(outcomes()).toEqual(["get_design_context"]);
  });

  test("a batch of screenshots is one save_screenshots; the activity list keeps every request", async () => {
    const result = await tools().get("save_screenshots")!({
      items: [
        { nodeId: "1:2", outputPath: "a.png" },
        { nodeId: "1:3", outputPath: "b.png" },
      ],
      fileKey: "relay-a",
    });
    expect(result.isError).toBeUndefined();
    expect(outcomes()).toEqual(["save_screenshots"]);
    const recent = (leaderNode as any).leader.getBridge().getActivity().recent();
    expect(recent.map((e: any) => e.tool)).toEqual(["get_screenshot", "get_screenshot"]);
  });

  test("an image hash Figma lost, then its bytes, is one create_image", async () => {
    let known = false;
    answer = (request) => {
      if (request.params.imageHash && !known) {
        return { error: "image-missing: gone", code: "image-missing" };
      }
      known = true;
      return { data: { nodeId: "1:9", nodeType: "RECTANGLE", imageHash: "h1" } };
    };
    writeFileSync(join(dir, "a.png"), Buffer.from(PIXEL, "base64"));
    const create = tools().get("create_image")!;
    await create({ source: "a.png", fileKey: "relay-a" });
    known = false;
    const resent = await create({ source: "a.png", fileKey: "relay-a" });
    expect(JSON.parse(resent.content[0].text).reused).toBe(false);
    expect(seen).toHaveLength(3);
    expect(outcomes()).toEqual(["create_image", "create_image"]);
    await create({ source: "a.png", fileKey: "relay-a" });
    expect(outcomes()).toHaveLength(3);
  });

  test("a keyed script with helpers gets its stored answer after the plugin closed", async () => {
    const run = tools().get("run_script")!;
    const args = { code: "return 1;", use: ["slug"], requestKey: "k", fileKey: "relay-a" };
    const first = await run(args);
    expect(first.isError).toBeUndefined();
    plugin.terminate();
    while (leaderNode.listConnectedFiles()!.length > 0) await Bun.sleep(5);
    const again = await run(args);
    expect(again.isError).toBeUndefined();
    expect(JSON.parse(again.content[0].text)).toMatchObject({
      ...JSON.parse(first.content[0].text),
      duplicate: true,
    });
    expect(seen).toHaveLength(1);
    expect(outcomes()).toEqual(["run_script", "run_script duplicate"]);
    // A key with no stored job is still refused, as a call that cannot be checked.
    const other = await run({ ...args, requestKey: "new" });
    expect(other.isError).toBe(true);
    expect(other.content[0].text).toContain("Nothing was sent");
  });

  test("a keyed script with helpers that failed gets its stored error after the plugin closed", async () => {
    answer = () => ({ error: "Boom. Changes: created 1:9" });
    const run = tools().get("run_script")!;
    const args = { code: "throw 1;", use: ["slug"], requestKey: "k", fileKey: "relay-a" };
    expect((await run(args)).content[0].text).toContain("Changes: created 1:9");
    plugin.terminate();
    while (leaderNode.listConnectedFiles()!.length > 0) await Bun.sleep(5);
    const again = await run(args);
    expect(again.isError).toBe(true);
    expect(again.content[0].text).toContain("Changes: created 1:9");
    // The key used for another script is a conflict, not a disconnected file.
    const other = await run({ ...args, code: "throw 2;" });
    expect(other.isError).toBe(true);
    expect(other.content[0].text).toContain("with different parameters");
    expect(seen).toHaveLength(1);
  });

  test("a stored conflict still names the file that answered, by its own key", async () => {
    const node = role === "leader" ? leaderNode : new Node(port);
    const params = { query: "a", requestKey: "k" };
    await node.sendWithParams("search_design_system", undefined, params, "relay-a");
    const conflict = await node.sendWithParams(
      "search_design_system",
      undefined,
      { ...params, query: "b" },
      " relay-a ",
      { exact: true, storedOnly: true }
    );
    expect(conflict).toMatchObject({ fileKey: "relay-a", fileName: "A", session: "s1" });
    expect(conflict.error).toContain("with different parameters");
  });

  test("a batch refused before every export is one failure on the leader, none on a follower", async () => {
    const result = await tools().get("save_screenshots")!({
      items: [
        { nodeId: "1:2", outputPath: "a.png", format: "JPG" },
        { nodeId: "1:3", outputPath: "b.png", format: "JPG" },
      ],
      fileKey: "relay-a",
    });
    expect(JSON.parse(result.content[0].text)).toMatchObject({ failed: 2, hasErrors: true });
    expect(seen).toHaveLength(0);
    // A follower's local failures are never counted (.claude/rules/server.md).
    if (role === "follower") return expect(existsSync(join(dir, "history.jsonl"))).toBe(false);
    expect(outcomes()).toEqual(["save_screenshots validation"]);
  });

  test("a keyed import with images gets its stored answer after the plugin closed", async () => {
    const page = {
      type: "FRAME",
      children: [
        { type: "FRAME", fills: [{ type: "IMAGE", url: `data:image/png;base64,${PIXEL}` }] },
      ],
    };
    writeFileSync(join(dir, "page.json"), JSON.stringify(page));
    const importIt = tools().get("import_html_layers")!;
    const args = { source: "page.json", requestKey: "k", fileKey: "relay-a" };
    expect((await importIt(args)).isError).toBeUndefined();
    plugin.terminate();
    while (leaderNode.listConnectedFiles()!.length > 0) await Bun.sleep(5);
    const again = await importIt(args);
    expect(again.isError).toBeUndefined();
    expect(JSON.parse(again.content[0].text).duplicate).toBe(true);
    expect(seen).toHaveLength(1);
  });
});

test("a batch sent straight to the leader and refused before every export is one failure", async () => {
  const res = await fetch(`http://127.0.0.1:${port}/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tool: "save_screenshots",
      fileKey: "relay-a",
      params: { items: [{ nodeId: "1:2", outputPath: "a.png", format: "JPG" }] },
    }),
  });
  expect((await res.json()).data).toMatchObject({ failed: 1, hasErrors: true });
  expect(outcomes()).toEqual(["save_screenshots validation"]);
});
