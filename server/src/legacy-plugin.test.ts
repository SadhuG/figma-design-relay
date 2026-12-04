import { afterEach, expect, test } from "bun:test";
import { WebSocket } from "ws";
import { Leader } from "./leader.js";
import { Node } from "./node.js";
import { registerTools, sameFileSender } from "./tools.js";

// A 0.12 plugin sends no session. Every workflow that pins its follow-ups to a plugin session
// (the search fan-out, a screenshot batch, Code Connect writes) needs one, so the leader gives
// such a socket its own connection token, new for each connection.

const closers: Array<() => void> = [];
afterEach(() => {
  closers.splice(0).forEach((close) => close());
});

async function setUp() {
  const leader = new Leader(0);
  await leader.start();
  closers.push(() => leader.stop());
  const port = leader.address()!.port;
  return { leader, port };
}

/** A 0.12-style plugin: fileKey and fileName only, answering every request with `data`. */
async function legacyPlugin(port: number, fileKey: string, seen: string[] = []) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=${fileKey}&fileName=Old`);
  closers.push(() => socket.terminate());
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  socket.on("message", (raw) => {
    const request = JSON.parse(raw.toString());
    if (typeof request.requestId !== "string") return;
    seen.push(request.type);
    socket.send(
      JSON.stringify({
        ...request,
        data:
          request.type === "search_design_system" ? { results: [], searched: [] } : { id: "1:1" },
      })
    );
  });
  return socket;
}

test("a 0.12 plugin's socket is listed with a leader-made session", async () => {
  const { leader, port } = await setUp();
  await legacyPlugin(port, "old-key");
  const [file] = leader.getBridge().listConnectedFiles(true);
  expect(file.fileKey).toBe("old-key");
  expect(typeof file.session).toBe("string");
  expect(file.session!.length).toBeGreaterThan(0);
});

test("a read, then a search fan-out, reach a 0.12 plugin's file through a follower", async () => {
  const { port } = await setUp();
  const seen: string[] = [];
  await legacyPlugin(port, "old-key", seen);
  const handlers = new Map<string, (...args: any[]) => Promise<any>>();
  const node = new Node(port); // never became leader, so it proxies over /rpc
  closers.push(() => node.stop());
  registerTools(
    { tool: (name: string, ...args: any[]) => handlers.set(name, args.at(-1)) } as any,
    node,
    port
  );
  const read = await handlers.get("get_node")!({ nodeId: "1:1", fileKey: "old-key" });
  expect(read.isError).toBeUndefined();
  const search = await handlers.get("search_design_system")!({ query: "button" });
  expect(search.isError).toBeUndefined();
  expect(JSON.stringify(search.content)).not.toContain("Skipped");
  expect(seen).toEqual(["get_node", "search_design_system"]);
});

test("a screenshot batch's follow-ups reach a 0.12 plugin's file", async () => {
  const { port } = await setUp();
  const seen: string[] = [];
  await legacyPlugin(port, "old-key", seen);
  const node = new Node(port);
  closers.push(() => node.stop());
  const batch = sameFileSender(
    (type, nodeIds, params, fileKey, options) =>
      node.sendWithParams(type, nodeIds, params, fileKey, options),
    "old-key"
  );
  await batch.sendWithParams("get_screenshot", ["1:1"], {});
  await batch.sendWithParams("get_screenshot", ["1:2"], {});
  expect(seen).toEqual(["get_screenshot", "get_screenshot"]);
  // The follow-ups are pinned to the token: once another socket takes the key, the next one is
  // refused rather than sent to it.
  const replacement: string[] = [];
  await legacyPlugin(port, "old-key", replacement);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const refused = await batch.sendWithParams("get_screenshot", ["1:3"], {}).catch((e: Error) => e);
  expect((refused as Error).message).toContain("another plugin session");
  expect(replacement).toEqual([]);
});

test("a replaced 0.12 socket gets a new session, so a pin to the old one is refused", async () => {
  const { leader, port } = await setUp();
  await legacyPlugin(port, "old-key");
  const first = leader.getBridge().listConnectedFiles(true)[0].session!;
  const seen: string[] = [];
  await legacyPlugin(port, "old-key", seen);
  // As before 0.13, a second socket with the key replaces the first.
  const giveUp = Date.now() + 2000;
  while (leader.getBridge().listConnectedFiles(true)[0]?.session === first) {
    if (Date.now() > giveUp) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const files = leader.getBridge().listConnectedFiles(true);
  expect(files).toHaveLength(1);
  expect(files[0].session).not.toBe(first);
  const stale = await leader
    .getBridge()
    .sendWithParams("get_node", ["1:1"], undefined, "old-key", undefined, undefined, {
      exact: true,
      session: first,
    })
    .catch((e: Error) => e);
  expect((stale as Error).message).toContain("another plugin session");
  expect(seen).toEqual([]);
});
