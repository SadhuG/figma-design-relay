import { beforeEach, expect, test } from "bun:test";
import { WebSocket } from "ws";
import { Leader } from "./leader.js";
import { Node } from "./node.js";
import { validateRpc } from "./schema.js";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { screenshotResult } from "./screenshot-result.js";
import { registerTools, writeScreenshotFile } from "./tools.js";

interface Sent {
  type: string;
  nodeIds?: string[];
  params?: Record<string, unknown>;
}
const sent: Sent[] = [];
let nextData: unknown;
let nextError: string | undefined;
const handlers = new Map<string, (...args: any[]) => Promise<any>>();
const png = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 10,
  0, 0, 0, 10, 8, 6, 0, 0, 0,
]).toString("base64");

/** A node that sends every call through validateRpc, as the follower hop does. */
const node = {
  listConnectedFiles: () => [],
  async sendWithParams(type: string, nodeIds?: string[], params?: Record<string, unknown>) {
    const validation = validateRpc(type, nodeIds, params);
    if (validation.error) return { type, requestId: "r", error: validation.error };
    sent.push({ type, nodeIds, params: validation.params ?? params });
    if (nextError) return { type, requestId: "r", error: nextError };
    // Names the answering file, as the bridge does: a tool's follow-up requests go only there.
    return { type, requestId: "r", data: nextData, fileKey: "k1", fileName: "F", session: "s1" };
  },
};

beforeEach(() => {
  sent.length = 0;
  nextError = undefined;
  nextData = { exports: [{ nodeId: "1:1", nodeName: "A", format: "PNG", base64: png }] };
  handlers.clear();
  registerTools(
    { tool: (n: string, ...a: any[]) => handlers.set(n, a.at(-1)) } as any,
    node as any,
    0
  );
});

test("get_screenshot asks the plugin to fit its exports into tiles", async () => {
  const result = await handlers.get("get_screenshot")!({ nodeIds: ["1:1"], format: "PNG" });
  expect(sent[0].params).toEqual({ format: "PNG", fit: "tiles" });
  expect(result.content[1].type).toBe("image");
});

test("raw: true sends no fit param and returns the JSON text", async () => {
  const result = await handlers.get("get_screenshot")!({ nodeIds: ["1:1"], raw: true });
  expect(sent[0].params).toEqual({});
  expect(result.content).toEqual([{ type: "text", text: JSON.stringify(nextData) }]);
});

test("a plugin error renders as it always did", async () => {
  nextError = "No node found";
  const result = await handlers.get("get_screenshot")!({ nodeIds: ["1:1"] });
  expect(result).toEqual({ content: [{ type: "text", text: "No node found" }], isError: true });
});

test("get_design_context asks for a single fitted screenshot", async () => {
  nextData = { context: [{ id: "1:1", name: "A", type: "FRAME", children: [] }] };
  await handlers.get("get_design_context")!({ nodeId: "1:1" });
  const shot = sent.find((s) => s.type === "get_screenshot");
  expect(shot?.params).toEqual({ format: "PNG", scale: 2, clip: true, fit: "single" });
});

test("fit reaches the plugin through a follower", async () => {
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  const plugin = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=real`);
  try {
    // Inside the try, so a failed handshake still stops the leader and the socket.
    await new Promise<void>((resolve, reject) => {
      plugin.once("open", resolve);
      plugin.once("error", reject);
    });
    const received = new Promise<any>((resolve) =>
      plugin.once("message", (raw) => {
        const request = JSON.parse(raw.toString());
        plugin.send(JSON.stringify({ ...request, data: { exports: [] } }));
        resolve(request);
      })
    );
    const follower = new Node(port); // never became leader, so it proxies over /rpc
    await follower.sendWithParams(
      "get_screenshot",
      ["1:1"],
      { format: "PNG", fit: "tiles" },
      "real"
    );
    const request = await received;
    expect(request.params.fit).toBe("tiles");
    expect(request.nodeIds).toEqual(["1:1"]);
  } finally {
    plugin.terminate();
    leader.stop();
  }
});

const bigTiles = [0, 1, 2, 3, 4, 5].map((i) => ({ x: 0, y: i * 50, width: 400, height: 50 }));
const withTempCwd = async (body: (dir: string) => Promise<void>) => {
  const previous = process.cwd();
  const root = await mkdtemp(path.join(tmpdir(), "relay-shots-"));
  process.chdir(root);
  try {
    await body(path.join(process.cwd(), "figma-screenshots"));
  } finally {
    process.chdir(previous);
    await rm(root, { recursive: true, force: true });
  }
};
const cut = async (_png: Uint8Array, tiles: Array<{ width: number; height: number }>) =>
  tiles.map((t) => ({ bytes: Uint8Array.from([1]), width: t.width, height: t.height }));

test("a same-second repeat writes new files instead of failing", async () => {
  await withTempCwd(async (dir) => {
    const data = {
      exports: [
        { nodeId: "1:1", nodeName: "A", format: "PNG" as const, base64: png, tiles: bigTiles },
      ],
    };
    const opts = {
      raw: false,
      dir,
      write: writeScreenshotFile,
      cutTiles: cut,
      now: new Date(2026, 0, 1),
    };
    const first = await screenshotResult(data, opts);
    const second = await screenshotResult(data, opts);
    expect(first.isError).toBeUndefined();
    expect(second.isError).toBeUndefined();
    expect(await readdir(dir)).toHaveLength(12);
    expect((second.content[0] as { text: string }).text).toContain("-2.png");
  });
});

test("duplicate node ids in one call get distinct files", async () => {
  await withTempCwd(async (dir) => {
    const one = { nodeId: "1:1", nodeName: "A", format: "PNG" as const, base64: png };
    const data = { exports: Array.from({ length: 6 }, () => one) };
    const result = await screenshotResult(data, {
      raw: false,
      dir,
      write: writeScreenshotFile,
      cutTiles: cut,
    });
    expect(result.isError).toBeUndefined();
    expect(new Set(await readdir(dir)).size).toBe(6);
  });
});
