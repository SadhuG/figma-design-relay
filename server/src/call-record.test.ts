import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { hookSchemaRefusals } from "./call-record.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerTools } from "./tools.js";

let root: string;
let previousCwd: string;
let client: Client;
let server: McpServer;
/** Outcomes recorded in the leader's history without a send. */
let recorded: Array<{ tool: string; error?: string; how?: any }>;
let sent: string[];

beforeEach(async () => {
  previousCwd = process.cwd();
  root = await mkdtemp(path.join(tmpdir(), "relay-call-record-"));
  process.chdir(root);
  recorded = [];
  sent = [];
  const node = {
    listConnectedFiles: () => [{ fileKey: "relay-a", fileName: "A" }],
    async sendWithParams(type: string) {
      sent.push(type);
      return { type, requestId: "r", data: {} };
    },
    async send(type: string) {
      sent.push(type);
      return { type, requestId: "r", data: {} };
    },
    onFileClosed() {},
    startCall(tool: string) {
      const finish = (error?: string, how?: any) =>
        recorded.push({ tool, ...(error === undefined ? {} : { error }), ...(how ? { how } : {}) });
      return Object.assign(finish, { jobEnded: () => {} });
    },
  };
  server = new McpServer({ name: "relay-test", version: "0.0.0" });
  registerTools(server, node as any, 0);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
});

afterEach(async () => {
  await client.close();
  await server.close();
  process.chdir(previousCwd);
  await rm(root, { recursive: true, force: true });
});

test("the SDK still has the validation step the history hooks into", () => {
  // If an SDK update renames it, schema refusals would silently stop being recorded.
  expect(typeof (McpServer.prototype as any).validateToolInput).toBe("function");
});

test("a real SDK server without the hook is reported once, not silently skipped", () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const bare = new McpServer({ name: "bare", version: "0.0.0" });
    (bare as any).validateToolInput = undefined;
    expect(hookSchemaRefusals(bare, { startCall: () => undefined })).toBe(false);
    expect(hookSchemaRefusals(bare, { startCall: () => undefined })).toBe(false);
    const said = errors.mock.calls.map((args) => String(args[0]));
    expect(said.filter((line) => line.includes("validateToolInput"))).toHaveLength(1);
  } finally {
    errors.mockRestore();
  }
});

test("a call the SDK's schema refuses is recorded once, as a validation failure", async () => {
  const result: any = await client.callTool({ name: "create_image", arguments: {} });
  expect(result.isError).toBe(true);
  expect(sent).toEqual([]);
  expect(recorded).toHaveLength(1);
  expect(recorded[0]).toMatchObject({ tool: "create_image", how: { errorKind: "validation" } });
});

test("a call the handler refuses before dispatch is recorded once too", async () => {
  const result: any = await client.callTool({
    name: "create_image",
    arguments: { source: "a.png", targetNodeId: "1:2", x: 4 },
  });
  expect(result.isError).toBe(true);
  expect(recorded).toHaveLength(1);
  expect(recorded[0]).toMatchObject({ tool: "create_image", how: { errorKind: "validation" } });
});

test("a call that reaches the plugin is left to the bridge's record", async () => {
  const result: any = await client.callTool({ name: "get_selection", arguments: {} });
  expect(result.isError).toBeFalsy();
  expect(sent).toEqual(["get_selection"]);
  expect(recorded).toEqual([]);
});

test("a schema refusal of a tool the relay answers alone is not recorded", async () => {
  await client.callTool({ name: "process_image", arguments: {} });
  expect(recorded).toEqual([]);
});
