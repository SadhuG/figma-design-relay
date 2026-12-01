import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { Leader } from "./leader.js";
import { Node } from "./node.js";
import {
  Bridge,
  CANCEL_BUSY_MESSAGE,
  CANCEL_TIMEOUT_MS,
  LOST_PENDING_RETENTION_MS,
  LOCAL_TOOLS,
  RELAUNCHED_REASON,
  REQUEST_TIMEOUT_MS,
  connectionDecision,
  matchFile,
  timeoutMessage,
} from "./bridge.js";
import {
  ABSOLUTE_CEILING_MS,
  HARD_CEILING_MS,
  JobStore,
  RETENTION_MS,
  STALL_MS,
  WAIT_LIMIT_MS,
} from "./jobs.js";
import { Follower } from "./follower.js";
import net from "node:net";
import { WebSocket } from "ws";
import type { BridgeRequest, BridgeResponse } from "./types.js";

let leader: Leader;
let sockets: WebSocket[];
const silent: net.Socket[] = [];
beforeEach(async () => {
  sockets = [];
  leader = new Leader(0);
  await leader.start();
});
afterEach(() => {
  sockets.forEach((socket) => socket.terminate());
  silent.splice(0).forEach((socket) => socket.destroy());
  leader.stop();
});

async function connect(fileKey: string): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=${fileKey}`);
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  return socket;
}

test("only the addressed socket can resolve a request", async () => {
  const target = await connect("target");
  const other = await connect("other");
  const received = new Promise<string>((resolve) =>
    target.once("message", (data) => resolve(data.toString()))
  );
  const result = leader.getBridge().send("get_node", ["1:1"], "target");
  const request = JSON.parse(await received);
  other.send(JSON.stringify({ ...request, data: "forged" }));
  // A frame on the other socket is ordered after its forged response.
  await new Promise<void>((resolve) => {
    other.once("pong", () => resolve());
    other.ping();
  });
  target.send(JSON.stringify({ ...request, data: "correct" }));
  expect((await result).data).toBe("correct");
});

test("ignores malformed responses without losing the pending request", async () => {
  const target = await connect("target");
  const received = new Promise<string>((resolve) =>
    target.once("message", (data) => resolve(data.toString()))
  );
  const result = leader.getBridge().send("get_node", ["1:1"], "target");
  const request = JSON.parse(await received);
  target.send(JSON.stringify({ requestId: request.requestId, type: 7, error: {} }));
  target.send(JSON.stringify({ ...request, data: "correct" }));
  expect((await result).data).toBe("correct");
});

test("records each call's tool, file, origin and outcome", async () => {
  const target = await connect("target");
  target.on("message", (data) => {
    const request = JSON.parse(data.toString());
    const reply =
      request.type === "get_node"
        ? { ...request, data: "ok" }
        : { ...request, error: "Node not found" };
    target.send(JSON.stringify(reply));
  });
  const bridge = leader.getBridge();
  await bridge.send("get_node", ["1:1"], "target");
  await bridge.sendWithParams("get_screenshot", ["9:9"], undefined, "target", undefined, {
    kind: "follower",
    instance: "4242",
  });
  const [failed, passed] = bridge.getActivity().recent();
  expect(passed).toMatchObject({
    tool: "get_node",
    fileKey: "target",
    fileName: "Unknown",
    origin: { kind: "local" },
    ok: true,
  });
  expect(failed).toMatchObject({
    tool: "get_screenshot",
    origin: { kind: "follower", instance: "4242" },
    ok: false,
    error: "Node not found",
  });
});

test("records a call that could not find its file", async () => {
  const bridge = leader.getBridge();
  await expect(bridge.send("get_node", ["1:1"], "missing")).rejects.toThrow("No plugin connected");
  expect(bridge.getActivity().recent()[0]).toMatchObject({
    tool: "get_node",
    fileKey: null,
    fileName: null,
    ok: false,
  });
});

test("records a call whose plugin disconnected mid-request", async () => {
  const target = await connect("target");
  // Close from a later tick, and let the handshake finish before afterEach:
  // closing a ws client inside its own message handler crashes Bun 1.4.0
  // (segfault) when the next test starts its server.
  target.once("message", () => setTimeout(() => target.close(), 0));
  const closed = new Promise<void>((resolve) => target.once("close", () => resolve()));
  const bridge = leader.getBridge();
  await expect(bridge.send("get_node", ["1:1"], "target")).rejects.toThrow("Plugin disconnected");
  expect(bridge.getActivity().recent()[0]).toMatchObject({ fileKey: "target", ok: false });
  await closed;
});

test("describes each connection with when it connected, list_files unchanged", async () => {
  const before = Date.now();
  await connect("target");
  const bridge = leader.getBridge();
  const [file] = bridge.describeConnections();
  expect(file.fileKey).toBe("target");
  expect(file.connectedAt).toBeGreaterThanOrEqual(before);
  expect(bridge.listConnectedFiles()).toEqual([{ fileKey: "target", fileName: "Unknown" }]);
});

test("each file reports its running job, agent, progress and the queue length", async () => {
  await connect("target");
  await connect("other");
  const bridge = leader.getBridge();
  expect(bridge.describeConnections().find((f) => f.fileKey === "target")!.jobs).toEqual({
    queued: 0,
  });
  const base = { fileKey: "target", fileName: "Unknown", paramsHash: "h", preview: "p" };
  bridge.jobs.create({ ...base, jobId: "j1", tool: "run_script", agent: "claude-code" });
  bridge.jobs.progress("j1", { percent: 45 });
  bridge.jobs.create({ ...base, jobId: "j2", tool: "run_script" });
  bridge.jobs.progress("j2", { queuePosition: 1 });
  bridge.jobs.create({ ...base, jobId: "j3", tool: "run_script" });
  bridge.jobs.progress("j3", { queuePosition: 2 });
  bridge.jobs.create({ ...base, fileKey: "other", jobId: "j4", tool: "render_diagram" });
  const files = bridge.describeConnections();
  expect(files.find((f) => f.fileKey === "target")!.jobs).toEqual({
    running: { jobId: "j1", tool: "run_script", agent: "claude-code", progress: { percent: 45 } },
    queued: 2,
  });
  expect(files.find((f) => f.fileKey === "other")!.jobs).toEqual({
    running: { jobId: "j4", tool: "render_diagram" },
    queued: 0,
  });
});

test("lastCallAt reflects receipt while calls run and cannot regress on completion", async () => {
  const target = await connect("target");
  const bridge = leader.getBridge();
  const firstReceived = new Promise<BridgeRequest>((resolve) =>
    target.once("message", (data) => resolve(JSON.parse(data.toString())))
  );
  const first = bridge.send("get_selection", undefined, "target");
  const a = await firstReceived;
  const firstTime = bridge.describeConnections()[0].lastCallAt;
  await Bun.sleep(2);
  const secondReceived = new Promise<BridgeRequest>((resolve) =>
    target.once("message", (data) => resolve(JSON.parse(data.toString())))
  );
  const second = bridge.send("get_selection", undefined, "target");
  const b = await secondReceived;
  const whileRunning = bridge.describeConnections()[0].lastCallAt;
  target.send(JSON.stringify({ ...b, data: "second" }));
  await second;
  target.send(JSON.stringify({ ...a, data: "first" }));
  await first;
  expect(firstTime).toBeNumber();
  expect(whileRunning).toBeGreaterThan(firstTime!);
  expect(bridge.describeConnections()[0].lastCallAt).toBe(whileRunning);
  expect(bridge.listConnectedFiles()).toEqual([{ fileKey: "target", fileName: "Unknown" }]);
});

test("a file's lastCallAt survives other files evicting its activity entry", async () => {
  const target = await connect("target");
  const other = await connect("other");
  const bridge = leader.getBridge();
  const received = nextRequest(target);
  await bridge.send("get_selection", undefined, "target");
  await received;
  const lastCallAt = bridge
    .describeConnections()
    .find((file) => file.fileKey === "target")!.lastCallAt;
  other.on("message", (data) => {
    const request = JSON.parse(data.toString());
    other.send(JSON.stringify({ ...request, data: "ok" }));
  });
  for (let i = 0; i < 201; i++) await bridge.send("get_selection", undefined, "other");
  expect(
    bridge
      .getActivity()
      .recent()
      .some((entry) => entry.fileKey === "target")
  ).toBe(false);
  expect(lastCallAt).toBeNumber();
  expect(bridge.describeConnections().find((file) => file.fileKey === "target")!.lastCallAt).toBe(
    lastCallAt
  );
});
/** Resolves with the next request the fake plugin socket receives, and answers it. */
function nextRequest(socket: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve) =>
    socket.once("message", (data) => {
      const request = JSON.parse(data.toString());
      socket.send(JSON.stringify({ type: request.type, requestId: request.requestId, data: "ok" }));
      resolve(request);
    })
  );
}

async function rpc(body: unknown): Promise<Response> {
  return fetch(`http://127.0.0.1:${leader.address()!.port}/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("the calling agent's name", () => {
  test("the bridge sends it to the plugin", async () => {
    const plugin = await connect("target");
    const received = nextRequest(plugin);
    await leader
      .getBridge()
      .sendWithParams("get_selection", undefined, undefined, "target", "claude-code");
    expect((await received).agent).toBe("claude-code");
  });

  test("the bridge sends no agent key when it has none", async () => {
    const plugin = await connect("target");
    const received = nextRequest(plugin);
    await leader.getBridge().sendWithParams("get_selection", undefined, undefined, "target");
    expect("agent" in (await received)).toBe(false);
  });

  test("a follower's /rpc agent reaches the plugin", async () => {
    const plugin = await connect("target");
    const received = nextRequest(plugin);
    const res = await rpc({ tool: "get_selection", fileKey: "target", agent: "cursor-vscode" });
    expect(await res.json()).toEqual({ data: "ok" });
    expect((await received).agent).toBe("cursor-vscode");
    expect(leader.getBridge().getActivity().recent()[0]).toMatchObject({
      origin: { kind: "follower", instance: null },
      ok: true,
    });
  });

  test("a malformed /rpc agent is dropped, and the call still runs", async () => {
    const plugin = await connect("target");
    const received = nextRequest(plugin);
    const res = await rpc({ tool: "get_selection", fileKey: "target", agent: { evil: true } });
    expect(await res.json()).toEqual({ data: "ok" });
    expect("agent" in (await received)).toBe(false);
  });

  test("save_screenshots preserves the follower origin and agent on its export request", async () => {
    const plugin = await connect("target");
    const received = new Promise<Record<string, unknown>>((resolve) =>
      plugin.once("message", (data) => {
        const request = JSON.parse(data.toString());
        plugin.send(JSON.stringify({ ...request, error: "Export refused" }));
        resolve(request);
      })
    );
    const res = await rpc({
      tool: "save_screenshots",
      fileKey: "target",
      agent: "claude-code",
      params: { items: [{ nodeId: "1:1", outputPath: "dashboard-test.png" }] },
    });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ failed: 1, hasErrors: true });
    expect(await received).toMatchObject({ agent: "claude-code", nodeIds: ["1:1"] });
    expect(leader.getBridge().getActivity().recent()[0]).toMatchObject({
      origin: { kind: "follower", instance: null },
      ok: false,
      error: "Export refused",
    });
  });

  test("an /rpc call without an agent still runs", async () => {
    const plugin = await connect("target");
    const received = nextRequest(plugin);
    const res = await rpc({ tool: "get_selection", fileKey: "target" });
    expect(await res.json()).toEqual({ data: "ok" });
    expect("agent" in (await received)).toBe(false);
  });

  test("a follower Node posts its agent name to the leader", async () => {
    const plugin = await connect("target");
    const received = nextRequest(plugin);
    const node = new Node(leader.address()!.port);
    node.setAgentName("  claude-code\n");
    await node.sendWithParams("get_selection", undefined, undefined, "target");
    expect((await received).agent).toBe("claude-code");
    expect(leader.getBridge().getActivity().recent()[0]).toMatchObject({
      origin: { kind: "follower", instance: String(process.pid) },
      ok: true,
    });
  });

  test("a leader Node hands its agent name to its own bridge", async () => {
    const node = new Node(0);
    await node.becomeLeader();
    try {
      const port = (node as unknown as { leader: Leader }).leader.address()!.port;
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=own`);
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      const received = nextRequest(socket);
      node.setAgentName("codex-mcp-client");
      await node.sendWithParams("get_selection", undefined, undefined, "own");
      expect((await received).agent).toBe("codex-mcp-client");
      expect(
        (node as unknown as { leader: Leader }).leader.getBridge().getActivity().recent()[0]
      ).toMatchObject({ origin: { kind: "local" }, ok: true });
    } finally {
      node.stop();
    }
  });
});

// The panel's "Leader · 2 followers": the count goes only to plugins that ask for it.
describe("relay-status", () => {
  async function connectWith(query: string): Promise<{ socket: WebSocket; received: unknown[] }> {
    const socket = new WebSocket(`ws://127.0.0.1:${leader.address()!.port}/ws?${query}`);
    sockets.push(socket);
    const received: unknown[] = [];
    socket.on("message", (data) => received.push(JSON.parse(data.toString())));
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    return { socket, received };
  }
  /** Waits until every frame the server sent before now has arrived. */
  const settle = (socket: WebSocket) =>
    new Promise<void>((resolve) => {
      socket.once("pong", () => resolve());
      socket.ping();
    });

  test("an opted-in plugin gets the count on connect and on every change", async () => {
    const { socket, received } = await connectWith("fileKey=a&relayStatus=1");
    leader.getBridge().setFollowerCount(2);
    await settle(socket);
    expect(received).toEqual([
      { type: "relay-status", followers: 0 },
      { type: "relay-status", followers: 2 },
    ]);
  });

  test("a plugin that didn't ask gets nothing", async () => {
    const { socket, received } = await connectWith("fileKey=b");
    leader.getBridge().setFollowerCount(3);
    await settle(socket);
    expect(received).toEqual([]);
  });

  test("an unchanged count is not sent again", async () => {
    const { socket, received } = await connectWith("fileKey=c&relayStatus=1");
    leader.getBridge().setFollowerCount(1);
    leader.getBridge().setFollowerCount(1);
    await settle(socket);
    expect(received).toEqual([
      { type: "relay-status", followers: 0 },
      { type: "relay-status", followers: 1 },
    ]);
  });

  test("a follower's ping raises the count the plugin sees", async () => {
    const { socket, received } = await connectWith("fileKey=d&relayStatus=1");
    await fetch(`http://127.0.0.1:${leader.address()!.port}/ping`, {
      headers: { "x-relay-instance": "4242" },
    });
    await fetch(`http://127.0.0.1:${leader.address()!.port}/ping`);
    await settle(socket);
    expect(received).toEqual([
      { type: "relay-status", followers: 0 },
      { type: "relay-status", followers: 1 },
    ]);
  });
});

/**
 * Run `body` with the request timeout made manual: the bridge's 180 s timer is captured
 * instead of scheduled, so the test fires it by hand and never waits. Other timers pass through.
 */
async function withManualRequestTimeout(body: (fire: () => void) => Promise<void>): Promise<void> {
  const realSetTimeout = globalThis.setTimeout;
  const captured: Array<() => void> = [];
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((
    handler: () => void,
    ms?: number,
    ...rest: unknown[]
  ) => {
    if (ms === REQUEST_TIMEOUT_MS) {
      captured.push(handler);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }
    return (realSetTimeout as any)(handler, ms, ...rest);
  }) as typeof setTimeout);
  try {
    await body(() => {
      expect(captured).toHaveLength(1);
      captured[0]();
    });
  } finally {
    spy.mockRestore();
  }
}

describe("timeout message", () => {
  test("warns the work may continue", () => {
    const script = timeoutMessage("run_script", "req-101010-7");
    expect(script).toContain("may still be running");
    expect(script).toContain("inspect");
    expect(script).toContain("before retrying");
    expect(script).toContain("req-101010-7");
    const other = timeoutMessage("get_node", "req-101010-8");
    expect(other).toContain("may still be running");
    expect(other).toContain("inspect");
    expect(other).toContain("before retrying");
    expect(other).not.toContain("req-101010-8");
  });

  test("says the call may have waited in the plugin's queue behind a running job", () => {
    expect(timeoutMessage("create_frame", "req-1")).toContain(
      "waited in the plugin's queue behind a running job"
    );
  });

  test("each request carries the relay's wait budget", async () => {
    const target = await connect("target");
    const bridge = leader.getBridge();
    const plain = nextRequest(target);
    await bridge.sendWithParams("create_frame", undefined, { name: "a" }, "target");
    expect((await plain).waitBudgetMs).toBe(REQUEST_TIMEOUT_MS);
    const short = nextRequest(target);
    await bridge.sendWithParams(
      "get_node",
      ["1:1"],
      undefined,
      "target",
      undefined,
      { kind: "local" },
      10_000
    );
    expect((await short).waitBudgetMs).toBe(10_000);
    const tracked = nextRequest(target);
    await bridge.sendWithParams("run_script", undefined, { code: "1" }, "target");
    expect((await tracked).waitBudgetMs).toBe(WAIT_LIMIT_MS);
  });

  test("an untracked request carries the absolute time the relay stops waiting; a tracked one none", async () => {
    const target = await connect("target");
    const bridge = leader.getBridge();
    const plain = nextRequest(target);
    const before = Date.now();
    await bridge.sendWithParams("create_frame", undefined, { name: "a" }, "target");
    const after = Date.now();
    const deadlineAt = (await plain).deadlineAt as number;
    expect(deadlineAt).toBeGreaterThanOrEqual(before + REQUEST_TIMEOUT_MS);
    expect(deadlineAt).toBeLessThanOrEqual(after + REQUEST_TIMEOUT_MS);
    const short = nextRequest(target);
    const shortStart = Date.now();
    await bridge.sendWithParams(
      "get_node",
      ["1:1"],
      undefined,
      "target",
      undefined,
      { kind: "local" },
      10_000
    );
    const shortDeadline = (await short).deadlineAt as number;
    expect(shortDeadline - shortStart).toBeGreaterThanOrEqual(10_000);
    expect(shortDeadline - shortStart).toBeLessThan(11_000);
    // A tracked job outlives the wait: it has no wait deadline, only the latest time it may
    // start, the 60-minute cap.
    const tracked = nextRequest(target);
    const trackedStart = Date.now();
    await bridge.sendWithParams("run_script", undefined, { code: "1" }, "target");
    const trackedFrame = await tracked;
    expect(trackedFrame.deadlineAt).toBeUndefined();
    const startBy = trackedFrame.startBy as number;
    expect(startBy - trackedStart).toBeGreaterThanOrEqual(ABSOLUTE_CEILING_MS);
    expect(startBy - trackedStart).toBeLessThan(ABSOLUTE_CEILING_MS + 1000);
    // An untracked call has none: its deadlineAt already bounds its start.
    expect((await plain).startBy).toBeUndefined();
  });

  test("a timed-out call rejects with timeoutMessage", async () => {
    const target = await connect("target");
    const received = new Promise<BridgeRequest>((resolve) =>
      target.once("message", (data) => resolve(JSON.parse(data.toString())))
    );
    await withManualRequestTimeout(async (fire) => {
      const result = leader.getBridge().sendWithParams("get_node", ["1:1"], undefined, "target");
      const caught = result.catch((err: Error) => err);
      const request = await received;
      fire();
      const err = await caught;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(timeoutMessage("get_node", request.requestId));
    });
  });
});

describe("forgiving file lookup", () => {
  async function connectNamed(fileKey: string, fileName: string): Promise<WebSocket> {
    const socket = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=${fileKey}&fileName=${encodeURIComponent(fileName)}`
    );
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    return socket;
  }

  /** Answer the next request on a socket with the given data. */
  function answerOnce(socket: WebSocket, data: unknown): void {
    socket.once("message", (raw) => {
      const request = JSON.parse(raw.toString());
      socket.send(JSON.stringify({ ...request, data }));
    });
  }

  const files = [
    { fileKey: "k1", fileName: "Brand Kit" },
    { fileKey: "k2", fileName: "Website" },
  ];

  test("exact key wins, with no notice", () => {
    expect(matchFile(files, "k2")).toEqual({ file: files[1] });
  });

  test("unknown key with one file uses it and notes it", () => {
    const { file, notice } = matchFile([files[0]], "stale-key");
    expect(file).toEqual(files[0]);
    expect(notice).toContain("Brand Kit");
    expect(notice).toContain("k1");
    expect(notice).toContain("stale-key");
  });

  test("unknown key matching one file name (any case) uses it", () => {
    const { file, notice } = matchFile(files, "WEBSITE");
    expect(file).toEqual(files[1]);
    expect(notice).toContain("Website");
    expect(notice).toContain("k2");
  });

  test("two name matches pick nothing", () => {
    const twins = [
      { fileKey: "a", fileName: "Draft" },
      { fileKey: "b", fileName: "draft" },
    ];
    expect(matchFile(twins, "DRAFT")).toEqual({});
  });

  test("unknown key with two files and no name match picks nothing", () => {
    expect(matchFile(files, "nope")).toEqual({});
  });

  test("an unknown relay- key is refused, naming the connected files", () => {
    const r = matchFile([files[0]], "relay-abc-123");
    expect(r.file).toBeUndefined();
    expect(r.error).toBe(
      "That file is not open in Figma. Connected files: Brand Kit (k1). Open the file and launch the relay plugin, or pass one of these fileKeys."
    );
  });

  test("a known relay- key still routes, and a figma.com-style key keeps the fallback", () => {
    const relay = [{ fileKey: "relay-abc-123", fileName: "Mine" }];
    expect(matchFile(relay, "relay-abc-123")).toEqual({ file: relay[0] });
    expect(matchFile([files[0]], "AbC123xyz").file).toEqual(files[0]);
  });

  test("the bridge sends an unknown key to the only file and returns the notice", async () => {
    const only = await connectNamed("only", "Solo File");
    answerOnce(only, { ok: true });
    const resp = await leader.getBridge().send("get_node", ["1:1"], "stale-key");
    expect(resp.data).toEqual({ ok: true });
    expect(resp.notice).toContain("Solo File");
    expect(resp.notice).toContain("only");
  });

  test("an Unknown request type error from the plugin says to relaunch it", async () => {
    const old = await connectNamed("old", "Old Plugin");
    old.once("message", (raw) => {
      const request = JSON.parse(raw.toString());
      old.send(JSON.stringify({ ...request, error: "Unknown request type: check_layout" }));
    });
    const resp = await leader.getBridge().send("check_layout", [], "old");
    expect(resp.error).toBe(
      "Unknown request type: check_layout This file's relay plugin is older than the relay server. Relaunch it in Figma; list_files shows its version."
    );
  });

  test("a known key gets no notice", async () => {
    const only = await connectNamed("only", "Solo File");
    answerOnce(only, 1);
    const resp = await leader.getBridge().send("get_node", ["1:1"], "only");
    expect(resp.notice).toBeUndefined();
  });

  test("a plugin error on a rerouted call still carries the notice", async () => {
    const only = await connectNamed("only", "Solo File");
    only.once("message", (raw) => {
      const request = JSON.parse(raw.toString());
      only.send(JSON.stringify({ ...request, error: "Node 1:2 not found" }));
    });
    const resp = await leader.getBridge().send("get_node", ["1:2"], "stale-key");
    expect(resp.error).toContain("Node 1:2 not found");
    expect(resp.error).toContain("Solo File");
    expect(resp.error).toContain("stale-key");
  });

  test("a plugin error through a follower still carries the notice", async () => {
    const only = await connectNamed("only", "Solo File");
    only.once("message", (raw) => {
      const request = JSON.parse(raw.toString());
      only.send(JSON.stringify({ ...request, error: "Node 1:2 not found" }));
    });
    const follower = new Follower(`http://127.0.0.1:${leader.address()!.port}`);
    const err = await follower.send("get_node", ["1:2"], "stale-key").catch((e: Error) => e);
    expect((err as Error).message).toContain("Node 1:2 not found");
    expect((err as Error).message).toContain("Solo File");
  });

  test("a follower turns an older leader's unknown get_job into a restart instruction", async () => {
    const old = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        Response.json({
          error: `Unknown request type: get_job ${"This file's relay plugin is older than the relay server. Relaunch it in Figma."}`,
        }),
    });
    try {
      const follower = new Follower(`http://127.0.0.1:${old.port}`);
      const err = (await follower
        .sendWithParams("get_job", undefined, { jobId: "x" })
        .catch((e: Error) => e)) as Error;
      expect(err.message).toContain("leader relay session is older");
      expect(err.message).toContain("doesn't know get_job");
      expect(err.message).not.toContain("plugin is older");
      const other = (await follower.send("get_node", ["1:1"]).catch((e: Error) => e)) as Error;
      expect(other.message).toContain("Unknown request type");
    } finally {
      old.stop(true);
    }
  });

  test("the bridge keeps the listing error for two files and names a next step", async () => {
    await connectNamed("k1", "Brand Kit");
    await connectNamed("k2", "Website");
    const err = await leader
      .getBridge()
      .send("get_node", ["1:1"], "nope")
      .catch((e: Error) => e);
    expect((err as Error).message).toContain('No plugin connected for fileKey "nope"');
    expect((err as Error).message).toContain('"Brand Kit" (fileKey: k1)');
    expect((err as Error).message).toContain("list_files");
  });
});

describe("matchFile guards", () => {
  test("a blank key never matches an empty file name", () => {
    const blank = [
      { fileKey: "a", fileName: "" },
      { fileKey: "b", fileName: "Other" },
    ];
    expect(matchFile(blank, "  ")).toEqual({});
  });

  test("the notice quotes the matched file name safely", () => {
    const { notice } = matchFile(
      [{ fileKey: "k", fileName: 'a"b' + String.fromCharCode(10) + "c" }],
      "x"
    );
    expect(notice).toContain(JSON.stringify('a"b' + String.fromCharCode(10) + "c"));
    expect(notice).not.toContain(String.fromCharCode(10));
  });

  test("the notice quotes the caller's string safely", () => {
    const { notice } = matchFile([{ fileKey: "k", fileName: "F" }], 'we"ird');
    expect(notice).toContain('"we\\"ird"');
  });
});

test("query params land in listConnectedFiles()", async () => {
  const port = leader.address()!.port;
  const socket = new WebSocket(
    `ws://127.0.0.1:${port}/ws?fileKey=target&pluginVersion=0.12.0&build=${encodeURIComponent("dev:quick-wins:1996")}`
  );
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  expect(leader.getBridge().listConnectedFiles()).toEqual([
    {
      fileKey: "target",
      fileName: "Unknown",
      pluginVersion: "0.12.0",
      build: "dev:quick-wins:1996",
    },
  ]);
});

test("drops untrusted version params that are too long or carry odd characters", async () => {
  const port = leader.address()!.port;
  const socket = new WebSocket(
    `ws://127.0.0.1:${port}/ws?fileKey=target&pluginVersion=${"9".repeat(500)}&build=${encodeURIComponent("a" + String.fromCharCode(10) + "b")}`
  );
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  const [file] = leader.getBridge().listConnectedFiles();
  expect(file.pluginVersion).toBeUndefined();
  expect(file.build).toBeUndefined();
});

describe("connectionDecision", () => {
  test("accepts a new key", () => {
    expect(connectionDecision(undefined, "s1")).toBe("accept");
  });
  test("replaces the same session", () => {
    expect(connectionDecision({ session: "s1", isAlive: true }, "s1")).toBe("replace");
  });
  test("rekeys a live duplicate", () => {
    expect(connectionDecision({ session: "s1", isAlive: true }, "s2")).toBe("rekey");
  });
  test("replaces a dead duplicate", () => {
    expect(connectionDecision({ session: "s1", isAlive: false }, "s2")).toBe("replace");
  });
});

async function connectWith(query: string): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${leader.address()!.port}/ws?${query}`);
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  return socket;
}

describe("duplicate file keys", () => {
  test("a live duplicate with another session is told to re-key and never listed", async () => {
    const first = await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    const second = await connectWith("fileKey=dup&fileName=B&session=s2&durable=1");
    const message = await new Promise<string>((resolve) =>
      second.once("message", (data) => resolve(data.toString()))
    );
    expect(JSON.parse(message)).toEqual({ type: "relay-rekey" });
    await new Promise<void>((resolve) => second.once("close", () => resolve()));
    expect(first.readyState).toBe(WebSocket.OPEN);
    expect(leader.getBridge().listConnectedFiles()).toEqual([
      { fileKey: "dup", fileName: "A", durable: true },
    ]);
  });

  test("the same session reconnecting replaces its old socket", async () => {
    const first = await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    const closed = new Promise<void>((resolve) => first.once("close", () => resolve()));
    await connectWith("fileKey=dup&fileName=A2&session=s1&durable=1");
    await closed;
    expect(leader.getBridge().listConnectedFiles()).toEqual([
      { fileKey: "dup", fileName: "A2", durable: true },
    ]);
  });

  test("a missing session keeps the replace behaviour", async () => {
    const first = await connectWith("fileKey=dup&session=s1");
    const closed = new Promise<void>((resolve) => first.once("close", () => resolve()));
    await connectWith("fileKey=dup");
    await closed;
    expect(leader.getBridge().listConnectedFiles()).toHaveLength(1);
  });

  test("keyReason rides along with a non-durable key and is ignored otherwise", async () => {
    await connectWith("fileKey=k&session=s1&durable=0&keyReason=duplicate");
    await connectWith("fileKey=j&session=s2&durable=1&keyReason=duplicate");
    await connectWith("fileKey=h&session=s3&durable=0&keyReason=bogus");
    expect(leader.getBridge().listConnectedFiles()).toEqual([
      { fileKey: "k", fileName: "Unknown", durable: false, keyReason: "duplicate" },
      { fileKey: "j", fileName: "Unknown", durable: true },
      { fileKey: "h", fileName: "Unknown", durable: false },
    ]);
  });

  test("durable=0 is listed as non-durable", async () => {
    await connectWith("fileKey=k&session=s1&durable=0");
    expect(leader.getBridge().listConnectedFiles()).toEqual([
      { fileKey: "k", fileName: "Unknown", durable: false },
    ]);
  });
});

/** A hand-rolled client that completes the handshake, then never answers a ping. */
async function connectSilent(query: string): Promise<net.Socket> {
  const socket = net.connect(leader.address()!.port, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const request = [
    `GET /ws?${query} HTTP/1.1`,
    "Host: 127.0.0.1",
    "Upgrade: websocket",
    "Connection: Upgrade",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    "Sec-WebSocket-Version: 13",
    "",
    "",
  ].join("\r\n");
  socket.write(request);
  await new Promise<void>((resolve) => socket.once("data", () => resolve()));
  // The 101 can arrive a tick before the bridge lists the socket.
  while (leader.getBridge().listConnectedFiles().length === 0) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  // Swallow later frames (the ping) without replying.
  socket.on("data", () => {});
  silent.push(socket);
  return socket;
}

describe("the rekey probe", () => {
  const open = (socket: WebSocket) =>
    new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });

  test("a relaunch whose old socket no longer answers keeps the key", async () => {
    const old = await connectSilent("fileKey=dup&fileName=A&session=s1&durable=1");
    const received: string[] = [];
    const fresh = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=A&session=s2&durable=1`
    );
    sockets.push(fresh);
    fresh.on("message", (data) => received.push(data.toString()));
    await open(fresh);
    // Held while probing: the old entry is still the listed one.
    expect(leader.getBridge().listConnectedFiles()[0]?.fileKey).toBe("dup");
    await new Promise<void>((resolve) => old.once("close", () => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received).toEqual([]);
    expect(fresh.readyState).toBe(WebSocket.OPEN);
    const target = new Promise<string>((resolve) =>
      fresh.once("message", (data) => resolve(data.toString()))
    );
    const result = leader.getBridge().send("get_node", ["1:1"], "dup");
    const request = JSON.parse(await target);
    fresh.send(JSON.stringify({ ...request, data: "ok" }));
    expect((await result).data).toBe("ok");
  }, 10_000);

  test("a live duplicate that answers the probe is re-keyed", async () => {
    const first = await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    const second = await connectWith("fileKey=dup&fileName=B&session=s2&durable=1");
    const message = await new Promise<string>((resolve) =>
      second.once("message", (data) => resolve(data.toString()))
    );
    expect(JSON.parse(message)).toEqual({ type: "relay-rekey" });
    expect(first.readyState).toBe(WebSocket.OPEN);
    expect(
      leader
        .getBridge()
        .listConnectedFiles()
        .map((f) => f.fileName)
    ).toEqual(["A"]);
  });

  test("a newcomer that closes during the probe is dropped quietly", async () => {
    const old = await connectSilent("fileKey=dup&fileName=A&session=s1");
    const fresh = await connectWith("fileKey=dup&fileName=B&session=s2");
    fresh.close();
    await new Promise<void>((resolve) => fresh.once("close", () => resolve()));
    await new Promise<void>((resolve) => old.once("close", () => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The dead old socket went; the departed newcomer was never listed.
    expect(leader.getBridge().listConnectedFiles()).toEqual([]);
  }, 10_000);
});

/**
 * Run `body` with the wait-limit, request-timeout and hard-ceiling timers made manual: each is
 * captured by its delay and fired by hand. Other timers pass through.
 */
async function withManualTimers(
  body: (fire: (ms: number) => void) => Promise<void>,
  extra: number[] = []
): Promise<void> {
  const realSetTimeout = globalThis.setTimeout;
  const manual = new Set<number>([REQUEST_TIMEOUT_MS, WAIT_LIMIT_MS, HARD_CEILING_MS, ...extra]);
  const captured = new Map<number, Array<() => void>>();
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((
    handler: () => void,
    ms?: number,
    ...rest: unknown[]
  ) => {
    if (ms !== undefined && manual.has(ms)) {
      captured.set(ms, [...(captured.get(ms) ?? []), handler]);
      return (1000 + ms) as unknown as ReturnType<typeof setTimeout>;
    }
    return (realSetTimeout as any)(handler, ms, ...rest);
  }) as typeof setTimeout);
  try {
    await body((ms) => {
      const handlers = captured.get(ms) ?? [];
      expect(handlers).toHaveLength(1);
      handlers[0]();
    });
  } finally {
    spy.mockRestore();
  }
}

describe("jobs for tracked tools", () => {
  function nextFrame(socket: WebSocket): Promise<BridgeRequest> {
    return new Promise((resolve) =>
      socket.once("message", (data) => resolve(JSON.parse(data.toString())))
    );
  }

  test("tracked call answers running at the wait limit", async () => {
    const target = await connect("target");
    const received = nextFrame(target);
    await withManualTimers(async (fire) => {
      const result = leader
        .getBridge()
        .sendWithParams("run_script", undefined, { code: "1" }, "target", "claude-code");
      const request = await received;
      fire(WAIT_LIMIT_MS);
      const resp = await result;
      expect(resp.error).toBeUndefined();
      const data = resp.data as { state: string; jobId: string; elapsedMs: number };
      expect(data.state).toBe("running");
      expect(data.jobId).toBe(request.requestId);
      expect(typeof data.elapsedMs).toBe("number");
      const job = leader.getBridge().jobs.get(request.requestId)!;
      expect(job.state).toBe("running");
      expect(job.agent).toBe("claude-code");
      expect(job.fileKey).toBe("target");
      expect(job.tool).toBe("run_script");
    });
  });

  test("running answer names get_job and the job id", async () => {
    const target = await connect("target");
    const received = nextFrame(target);
    await withManualTimers(async (fire) => {
      const result = leader
        .getBridge()
        .sendWithParams("run_script", undefined, { code: "1" }, "target");
      const request = await received;
      fire(WAIT_LIMIT_MS);
      const data = (await result).data as { message: string };
      expect(data.message).toBe(
        `Still running in Figma as job ${request.requestId}. Call get_job with this jobId before changing these layers or re-running.`
      );
    });
  });

  test("late answer settles the job", async () => {
    const target = await connect("target");
    const received = nextFrame(target);
    await withManualTimers(async (fire) => {
      const result = leader
        .getBridge()
        .sendWithParams("run_script", undefined, { code: "1" }, "target");
      const request = await received;
      fire(WAIT_LIMIT_MS);
      await result;
      target.send(
        JSON.stringify({ type: "run_script", requestId: request.requestId, data: "late" })
      );
      const job = await leader.getBridge().jobs.waitFor(request.requestId, 2000);
      expect(job.state).toBe("done");
      expect(job.response?.data).toBe("late");
    });
  });

  test("quick tracked call returns its normal result unchanged", async () => {
    const target = await connect("target");
    const received = nextFrame(target);
    const result = leader
      .getBridge()
      .sendWithParams("run_script", undefined, { code: "1" }, "target");
    const request = await received;
    target.send(
      JSON.stringify({ type: "run_script", requestId: request.requestId, data: "quick" })
    );
    expect(await result).toEqual({
      type: "run_script",
      requestId: request.requestId,
      data: "quick",
    });
  });

  test("untracked call still times out at 180 s", async () => {
    const target = await connect("target");
    const received = nextFrame(target);
    await withManualTimers(async (fire) => {
      const caught = leader
        .getBridge()
        .sendWithParams("get_node", ["1:1"], undefined, "target")
        .catch((err: Error) => err);
      const request = await received;
      fire(REQUEST_TIMEOUT_MS);
      expect(((await caught) as Error).message).toBe(timeoutMessage("get_node", request.requestId));
      expect(leader.getBridge().jobs.get(request.requestId)).toBeUndefined();
    });
  });

  test("ids are unique across two bridges", () => {
    const a = new Bridge() as any;
    const b = new Bridge() as any;
    const idA: string = a.nextId();
    const idB: string = b.nextId();
    expect(idA).toMatch(/^req-\d{6}-1-[0-9a-f]{4}$/);
    expect(idB).toMatch(/^req-\d{6}-1-[0-9a-f]{4}$/);
    expect(idA).not.toBe(idB);
    a.close();
    b.close();
  });

  test("job failed at the hard ceiling", async () => {
    const target = await connect("target");
    const received = nextFrame(target);
    await withManualTimers(async (fire) => {
      const result = leader
        .getBridge()
        .sendWithParams("run_script", undefined, { code: "1" }, "target");
      const request = await received;
      fire(WAIT_LIMIT_MS);
      await result;
      fire(HARD_CEILING_MS);
      const job = leader.getBridge().jobs.get(request.requestId)!;
      expect(job.state).toBe("failed");
      expect(job.reason).toContain("exceeded 15 minutes");
      expect(job.reason).toContain("Figma may still be running it");
    });
  });

  const pendingOf = (): Map<string, unknown> => (leader.getBridge() as any).pending;

  async function runningJob(
    fire: (ms: number) => void
  ): Promise<{ target: WebSocket; id: string }> {
    const target = await connect("target");
    const received = nextFrame(target);
    const result = leader
      .getBridge()
      .sendWithParams("run_script", undefined, { code: "1" }, "target");
    const request = await received;
    fire(WAIT_LIMIT_MS);
    await result;
    return { target, id: request.requestId };
  }

  test("a socket closing after the running answer marks the job lost and clears the pending entry", async () => {
    await withManualTimers(async (fire) => {
      const { target, id } = await runningJob(fire);
      expect(pendingOf().has(id)).toBe(true);
      target.close();
      const job = await leader.getBridge().jobs.waitFor(id, 2000);
      expect(job.state).toBe("lost");
      expect(job.reason).toContain("Plugin disconnected");
      expect(pendingOf().has(id)).toBe(false);
    });
  });

  test("Bridge.close() with a running job fails it and clears its timers", async () => {
    await withManualTimers(async (fire) => {
      const { id } = await runningJob(fire);
      const cleared: unknown[] = [];
      const spy = spyOn(globalThis, "clearTimeout").mockImplementation(((handle: unknown) => {
        cleared.push(handle);
      }) as typeof clearTimeout);
      try {
        leader.getBridge().close();
      } finally {
        spy.mockRestore();
      }
      const job = leader.getBridge().jobs.get(id)!;
      expect(job.state).toBe("lost");
      expect(job.reason).toBe("Bridge closed");
      expect(pendingOf().size).toBe(0);
      expect(cleared).toContain(1000 + WAIT_LIMIT_MS);
      expect(cleared).toContain(1000 + HARD_CEILING_MS);
    });
  });

  test("the hard ceiling clears the pending entry, and a plugin answer after it is ignored", async () => {
    await withManualTimers(async (fire) => {
      const { target, id } = await runningJob(fire);
      fire(HARD_CEILING_MS);
      expect(pendingOf().has(id)).toBe(false);
      target.send(JSON.stringify({ type: "run_script", requestId: id, data: "too late" }));
      await new Promise<void>((resolve) => {
        target.once("pong", () => resolve());
        target.ping();
      });
      const job = leader.getBridge().jobs.get(id)!;
      expect(job.state).toBe("failed");
      expect(job.response).toBeUndefined();
    });
  });

  test("a heartbeat tick turns a finished job older than the retention window into expired", () => {
    let t = 1_000;
    const jobs = new JobStore({ now: () => t });
    const realSetInterval = globalThis.setInterval;
    let tick: (() => void) | undefined;
    const spy = spyOn(globalThis, "setInterval").mockImplementation(((
      handler: () => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      if (ms === 30_000) {
        tick = handler;
        return 0 as unknown as ReturnType<typeof setInterval>;
      }
      return (realSetInterval as any)(handler, ms, ...rest);
    }) as typeof setInterval);
    let bridge: Bridge;
    try {
      bridge = new Bridge(undefined, jobs);
    } finally {
      spy.mockRestore();
    }
    jobs.create({
      jobId: "req-1",
      tool: "run_script",
      fileKey: "k",
      fileName: "F",
      paramsHash: "",
      preview: "run_script",
    });
    jobs.settle("req-1", { type: "run_script", requestId: "req-1", data: "x" });
    t += RETENTION_MS + 1;
    expect(jobs.get("req-1")!.state).toBe("done");
    tick!();
    expect(jobs.get("req-1")!.state).toBe("expired");
    bridge.close();
  });
});

describe("job progress", () => {
  const pendingOf = (): Map<string, unknown> => (leader.getBridge() as any).pending;

  /** One round trip, so the leader has read every frame sent before it. */
  const settled = (socket: WebSocket) =>
    new Promise<void>((resolve) => {
      socket.once("pong", () => resolve());
      socket.ping();
    });

  /**
   * Runs `body` on a fake clock, with every timer of a second or more captured so the test
   * fires them by hand, whatever delay the relay chose.
   */
  async function withClock(
    body: (c: {
      advance: (ms: number) => void;
      fire: (ms: number) => void;
      timers: () => number[];
    }) => Promise<void>
  ): Promise<void> {
    const realSetTimeout = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    let nextHandle = 1;
    const live = new Map<number, { ms: number; fn: () => void }>();
    const set = spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: () => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      if (ms !== undefined && ms >= 1000) {
        const handle = nextHandle++;
        live.set(handle, { ms, fn });
        return handle as unknown as ReturnType<typeof setTimeout>;
      }
      return (realSetTimeout as any)(fn, ms, ...rest);
    }) as typeof setTimeout);
    const clear = spyOn(globalThis, "clearTimeout").mockImplementation(((handle: unknown) => {
      if (typeof handle === "number" && live.delete(handle)) return;
      realClear(handle as any);
    }) as typeof clearTimeout);
    const start = Date.now();
    let offset = 0;
    try {
      await body({
        advance: (ms) => {
          offset += ms;
          setSystemTime(start + offset);
        },
        fire: (ms) => {
          const hit = [...live.entries()].find(([, t]) => Math.abs(t.ms - ms) <= 50);
          expect(hit).toBeDefined();
          live.delete(hit![0]);
          hit![1].fn();
        },
        timers: () => [...live.values()].map((t) => t.ms),
      });
    } finally {
      set.mockRestore();
      clear.mockRestore();
      setSystemTime();
    }
  }

  async function started(): Promise<{
    target: WebSocket;
    id: string;
    frames: BridgeRequest[];
    call: Promise<BridgeResponse>;
  }> {
    const target = await connect("target");
    const frames: BridgeRequest[] = [];
    target.on("message", (d) => frames.push(JSON.parse(d.toString())));
    const call = leader
      .getBridge()
      .sendWithParams("run_script", undefined, { code: "1" }, "target");
    await new Promise((r) => setTimeout(r, 30));
    return { target, id: frames.find((f) => f.type === "run_script")!.requestId, frames, call };
  }

  const frame = (id: string, progress: unknown) =>
    JSON.stringify({ type: "relay-progress", jobId: id, progress });

  test("relay-progress frame updates the job and is not treated as a response", async () => {
    await withClock(async ({ fire }) => {
      const { target, id, call } = await started();
      target.send(frame(id, { done: 3, total: 10, percent: 30, note: "x" }));
      await settled(target);
      const job = leader.getBridge().jobs.get(id)!;
      expect(job.progress).toMatchObject({ done: 3, total: 10, percent: 30, note: "x" });
      expect(job.state).toBe("running");
      expect(pendingOf().has(id)).toBe(true);
      fire(WAIT_LIMIT_MS);
      expect((await call).data).toMatchObject({ state: "running", jobId: id });
    });
  });

  test("progress past 170 s keeps the job running and the running answer on time", async () => {
    await withClock(async ({ fire, advance }) => {
      const { target, id, call } = await started();
      advance(WAIT_LIMIT_MS - 1000);
      target.send(frame(id, { done: 1 }));
      await settled(target);
      fire(WAIT_LIMIT_MS);
      expect((await call).data).toMatchObject({ state: "running", jobId: id });
      const got = await leader.getBridge().handleLocal("get_job", { jobId: id });
      expect((got.data as { progress?: unknown }).progress).toMatchObject({ done: 1 });
    });
  });

  test("stalled after 120 s of silence", async () => {
    await withClock(async ({ fire, advance }) => {
      const { target, id, call } = await started();
      target.send(frame(id, { done: 1 }));
      await settled(target);
      fire(WAIT_LIMIT_MS);
      await call;
      advance(STALL_MS - 2000);
      expect(leader.getBridge().jobs.get(id)!.state).toBe("running");
      advance(3000);
      expect(leader.getBridge().jobs.get(id)!.state).toBe("stalled");
      target.send(frame(id, { done: 2 }));
      await settled(target);
      expect(leader.getBridge().jobs.get(id)!.state).toBe("running");
    });
  });

  test("a queuePosition frame makes the job queued; position 0 runs it again", async () => {
    await withClock(async ({ fire, advance }) => {
      const { target, id, call } = await started();
      target.send(frame(id, { queuePosition: 2 }));
      await settled(target);
      expect(leader.getBridge().jobs.get(id)!.state).toBe("queued");
      fire(WAIT_LIMIT_MS);
      expect((await call).data).toMatchObject({ state: "queued", jobId: id, queuePosition: 2 });
      advance(STALL_MS + 1000);
      const got = await leader.getBridge().handleLocal("get_job", { jobId: id });
      expect(got.data).toMatchObject({ state: "queued", progress: { queuePosition: 2 } });
      target.send(frame(id, { queuePosition: 0 }));
      await settled(target);
      expect(leader.getBridge().jobs.get(id)!.state).toBe("running");
    });
  });

  test("a queued job's answers and progress note name the job it waits behind", async () => {
    await withClock(async ({ fire }) => {
      const { target, id, call } = await started();
      target.send(
        frame(id, {
          queuePosition: 1,
          waitingBehind: { jobId: "req-090000-1-abcd", tool: "run_script" },
        })
      );
      await settled(target);
      fire(WAIT_LIMIT_MS);
      const data = (await call).data as { state: string; message: string };
      expect(data.state).toBe("queued");
      expect(data.message).toContain("behind job req-090000-1-abcd (run_script), position 1");
      const got = (await leader.getBridge().handleLocal("get_job", { jobId: id })).data as {
        message: string;
        progress: { note?: string; waitingBehind?: unknown };
      };
      expect(got.message).toContain(
        "Waiting in Figma behind job req-090000-1-abcd (run_script), position 1"
      );
      expect(got.progress.note).toBe("Waiting behind job req-090000-1-abcd (run_script).");
      // Once it starts, the queue fields and the queue note go.
      target.send(frame(id, { queuePosition: 0 }));
      await settled(target);
      const job = leader.getBridge().jobs.get(id)!;
      expect(job.state).toBe("running");
      expect(job.progress?.note).toBeUndefined();
      expect(job.progress?.waitingBehind).toBeUndefined();
    });
  });

  test("a malformed waitingBehind is dropped", async () => {
    await withClock(async () => {
      const { target, id, call } = await started();
      // The call outlives the test; the bridge's close rejects it.
      call.catch(() => {});
      target.send(frame(id, { queuePosition: 1, waitingBehind: { jobId: 7, tool: "x" } }));
      await settled(target);
      const job = leader.getBridge().jobs.get(id)!;
      expect(job.state).toBe("queued");
      expect(job.progress?.waitingBehind).toBeUndefined();
    });
  });

  test("a removed queued job's Cancelled before it started answer settles it cancelled", async () => {
    await withClock(async ({ fire }) => {
      const { target, id, call } = await started();
      target.send(frame(id, { queuePosition: 1 }));
      await settled(target);
      fire(WAIT_LIMIT_MS);
      await call;
      target.on("message", (d) => {
        const f = JSON.parse(d.toString()) as BridgeRequest;
        if (f.type === "cancel_job") {
          target.send(
            JSON.stringify({
              type: "cancel_job",
              requestId: f.requestId,
              data: { jobId: id, outcome: "cancelled" },
            })
          );
        }
      });
      const reply = await leader.getBridge().handleLocal("cancel_job", { jobId: id });
      expect(reply.data).toMatchObject({ state: "queued" });
      expect((reply.data as { message: string }).message).toContain("Nothing was changed");
      expect((reply.data as { message: string }).message).not.toContain("remain");
      target.send(
        JSON.stringify({
          type: "run_script",
          requestId: id,
          error: "Cancelled before it started. Nothing was changed.",
        })
      );
      const job = await leader.getBridge().jobs.waitFor(id, 2000);
      expect(job.state).toBe("cancelled");
      expect(job.reason).toBe("Cancelled before it started. Nothing was changed.");
      expect(job.reason).not.toContain("remain");
    });
  });

  test("a job queued for 20 minutes is not failed at 15 minutes of total time once it starts", async () => {
    await withClock(async ({ fire, advance }) => {
      const { target, id, call } = await started();
      fire(WAIT_LIMIT_MS);
      await call;
      target.send(frame(id, { queuePosition: 1 }));
      await settled(target);
      advance(20 * 60_000);
      fire(HARD_CEILING_MS);
      expect(leader.getBridge().jobs.get(id)!.state).toBe("queued");
      target.send(frame(id, { queuePosition: 0 }));
      await settled(target);
      advance(60_000);
      fire(HARD_CEILING_MS); // moved to 15 minutes after the start, so not due yet
      const job = leader.getBridge().jobs.get(id)!;
      expect(job.state).toBe("running");
      expect(pendingOf().has(id)).toBe(true);
    });
  });

  test("a queued job that starts at minute 20 with no progress fails at minute 35, not 60", async () => {
    await withClock(async ({ fire, advance }) => {
      const { target, id, call } = await started();
      fire(WAIT_LIMIT_MS);
      await call;
      target.send(frame(id, { queuePosition: 1 }));
      await settled(target);
      advance(HARD_CEILING_MS);
      fire(HARD_CEILING_MS); // first check, still queued: parked on the 60-minute cap
      expect(leader.getBridge().jobs.get(id)!.state).toBe("queued");
      advance(5 * 60_000);
      target.send(frame(id, { queuePosition: 0 }));
      await settled(target);
      advance(HARD_CEILING_MS + 1000);
      fire(HARD_CEILING_MS); // rescheduled when it started
      const job = leader.getBridge().jobs.get(id)!;
      expect(job.state).toBe("failed");
      expect(job.reason).toContain("hit the 15-minute limit");
    });
  });

  test("a job that starts at minute 55 still ends at the 60-minute cap, with that reason", async () => {
    await withClock(async ({ fire, advance, timers }) => {
      const { target, id, call } = await started();
      fire(WAIT_LIMIT_MS);
      await call;
      target.send(frame(id, { queuePosition: 1 }));
      await settled(target);
      advance(55 * 60_000);
      target.send(frame(id, { queuePosition: 0 }));
      await settled(target);
      // The start moves the check to the absolute cap, 5 minutes on. The job then reports
      // nothing: past the cap it ends, rather than waiting for 15 minutes after its start.
      advance(5 * 60_000 + 1000);
      fire(5 * 60_000);
      const job = leader.getBridge().jobs.get(id)!;
      expect(timers().filter((ms) => ms > 60_000)).toEqual([]);
      expect(job.state).toBe("failed");
      expect(job.reason).toContain("60-minute limit");
      expect(job.reason).toContain("counted from when the call was sent");
      expect(pendingOf().has(id)).toBe(false);
    });
  });

  test("a job still queued at 60 minutes fails without claiming nothing changed", async () => {
    await withClock(async ({ fire, advance }) => {
      const { target, id, call } = await started();
      fire(WAIT_LIMIT_MS);
      await call;
      target.send(frame(id, { queuePosition: 1 }));
      await settled(target);
      advance(ABSOLUTE_CEILING_MS + 1000);
      fire(HARD_CEILING_MS);
      const job = leader.getBridge().jobs.get(id)!;
      expect(job.state).toBe("failed");
      // The plugin never confirmed it stayed unstarted: the outcome is unknown.
      expect(job.reason).toContain("60 minutes");
      expect(job.reason).not.toContain("Nothing was changed");
      expect(job.reason).toContain("not confirmed");
      expect(job.reason).toContain("inspect the file before re-running");
    });
  });

  test("the plugin's own refusal at the start deadline settles a queued job, confirmed", async () => {
    await withClock(async ({ fire }) => {
      const { target, id, call } = await started();
      fire(WAIT_LIMIT_MS);
      await call;
      target.send(frame(id, { queuePosition: 1 }));
      await settled(target);
      target.send(
        JSON.stringify({
          type: "run_script",
          requestId: id,
          error:
            "Not run: it waited behind job req-x (run_script) for 3590 s and never started. Nothing was changed. Retry once that job finishes (get_job).",
        })
      );
      const job = await leader.getBridge().jobs.waitFor(id, 2000);
      expect(job.state).toBe("failed");
      expect(job.response?.error).toContain("Nothing was changed");
    });
  });

  test("progress for an unknown or finished job is ignored", async () => {
    await withClock(async ({ fire }) => {
      const { target, id, call } = await started();
      target.send(frame("req-nope", { done: 1 }));
      target.send(JSON.stringify({ type: "relay-progress", jobId: id }));
      target.send(JSON.stringify({ type: "relay-progress", progress: { done: 1 } }));
      await settled(target);
      expect(leader.getBridge().jobs.get(id)!.progress).toBeUndefined();
      expect(pendingOf().has(id)).toBe(true);
      target.send(JSON.stringify({ type: "run_script", requestId: id, data: { ok: 1 } }));
      await settled(target);
      expect((await call).data).toEqual({ ok: 1 });
      target.send(frame(id, { done: 9 }));
      await settled(target);
      const job = leader.getBridge().jobs.get(id)!;
      expect(job.state).toBe("done");
      expect(job.progress).toBeUndefined();
      void fire;
    });
  });

  test("a frame carrying the id as requestId is ignored", async () => {
    await withClock(async ({ fire }) => {
      const { target, id, call } = await started();
      target.send(JSON.stringify({ type: "relay-progress", requestId: id, progress: { done: 1 } }));
      await settled(target);
      expect(leader.getBridge().jobs.get(id)!.progress).toBeUndefined();
      expect(pendingOf().has(id)).toBe(true);
      fire(WAIT_LIMIT_MS);
      await call;
    });
  });

  test("an empty progress frame does not extend the job", async () => {
    await withClock(async ({ fire }) => {
      const { target, id, call } = await started();
      target.send(frame(id, {}));
      target.send(frame(id, { done: "3", total: Infinity, note: 4 }));
      await settled(target);
      const job = leader.getBridge().jobs.get(id)!;
      expect(job.lastProgressAt).toBeUndefined();
      expect(job.progress).toBeUndefined();
      target.send(frame(id, { note: "only a note" }));
      await settled(target);
      expect(leader.getBridge().jobs.get(id)!.lastProgressAt).toBeDefined();
      fire(WAIT_LIMIT_MS);
      await call;
    });
  });

  test("a progress frame from another socket is ignored on a live job", async () => {
    await withClock(async ({ fire }) => {
      const { id, call } = await started();
      const other = await connect("other");
      other.send(frame(id, { done: 4, total: 10 }));
      await settled(other);
      const job = leader.getBridge().jobs.get(id)!;
      expect(job.state).toBe("running");
      expect(job.progress).toBeUndefined();
      expect(job.lastProgressAt).toBeUndefined();
      fire(WAIT_LIMIT_MS);
      await call;
    });
  });

  test("without progress the job fails at 15 minutes", async () => {
    await withClock(async ({ fire, advance }) => {
      const { id, call } = await started();
      fire(WAIT_LIMIT_MS);
      await call;
      advance(HARD_CEILING_MS);
      fire(HARD_CEILING_MS);
      expect(leader.getBridge().jobs.get(id)!.state).toBe("failed");
    });
  });

  test("progress at minute 5, then silence: the job ends at the 15-minute limit", async () => {
    await withClock(async ({ fire, advance }) => {
      const { target, id, call } = await started();
      fire(WAIT_LIMIT_MS);
      await call;
      advance(5 * 60_000);
      target.send(frame(id, { done: 1 }));
      await settled(target);
      advance(10 * 60_000);
      fire(HARD_CEILING_MS);
      const job = leader.getBridge().jobs.get(id)!;
      expect(job.state).toBe("failed");
      expect(job.reason).toContain("hit the 15-minute limit; no progress for 10 minutes");
      expect(job.reason).not.toContain("stopped reporting progress");
      expect(job.reason).toContain("inspect the file before re-running");
    });
  });

  test("progress near 15 minutes extends the ceiling; silence then ends it", async () => {
    await withClock(async ({ fire, advance, timers }) => {
      const { target, id, call } = await started();
      fire(WAIT_LIMIT_MS);
      await call;
      advance(HARD_CEILING_MS - 1000);
      target.send(frame(id, { done: 5 }));
      await settled(target);
      advance(1000);
      fire(HARD_CEILING_MS);
      expect(leader.getBridge().jobs.get(id)!.state).toBe("running");
      expect(pendingOf().has(id)).toBe(true);
      // Checked again when the stall window from that last progress ends.
      expect(timers().some((ms) => Math.abs(ms - (STALL_MS - 1000)) <= 50)).toBe(true);
      advance(STALL_MS - 1000);
      fire(STALL_MS - 1000);
      const job = leader.getBridge().jobs.get(id)!;
      expect(job.state).toBe("failed");
      expect(job.reason).toContain("ran for 17 minutes");
      expect(job.reason).toContain("stopped reporting progress");
      expect(job.reason).toContain("inspect the file before re-running");
      expect(pendingOf().has(id)).toBe(false);
    });
  });

  test("nothing runs past 60 minutes, whatever the progress", async () => {
    await withClock(async ({ fire, advance, timers }) => {
      const { target, id, call } = await started();
      fire(WAIT_LIMIT_MS);
      await call;
      advance(ABSOLUTE_CEILING_MS - 60_000);
      target.send(frame(id, { done: 1 }));
      await settled(target);
      fire(HARD_CEILING_MS);
      // Progress is fresh, but the cap is a minute away: the next check lands on it.
      expect(leader.getBridge().jobs.get(id)!.state).toBe("running");
      expect(timers().some((ms) => Math.abs(ms - 60_000) <= 50)).toBe(true);
      advance(61_000);
      target.send(frame(id, { done: 2 }));
      await settled(target);
      fire(60_000);
      const job = leader.getBridge().jobs.get(id)!;
      expect(job.state).toBe("failed");
      expect(job.reason).toContain("ran for 60 minutes");
      expect(job.reason).toContain("60-minute limit");
      expect(job.reason).not.toContain("15 minutes");
      expect(job.reason).toContain("inspect the file before re-running");
      expect(pendingOf().has(id)).toBe(false);
    });
  });

  test("the ceiling still sends cancel_job after an extension", async () => {
    await withClock(async ({ fire, advance }) => {
      const { target, id, call, frames } = await started();
      fire(WAIT_LIMIT_MS);
      await call;
      advance(HARD_CEILING_MS - 1000);
      target.send(frame(id, { done: 1 }));
      await settled(target);
      advance(1000);
      fire(HARD_CEILING_MS);
      advance(STALL_MS - 1000);
      fire(STALL_MS - 1000);
      await new Promise((r) => setTimeout(r, 30));
      expect(frames.find((f) => f.type === "cancel_job")?.params).toEqual({ jobId: id });
    });
  });
});

describe("get_job", () => {
  const jobInput = (jobId: string, fileKey = "target") => ({
    jobId,
    tool: "run_script",
    fileKey,
    fileName: "Target",
    paramsHash: "",
    preview: "run_script",
  });

  test("get_job returns a finished result exactly as the call would", async () => {
    const bridge = leader.getBridge();
    bridge.jobs.create(jobInput("req-1"));
    bridge.jobs.settle("req-1", { type: "run_script", requestId: "req-1", data: { ok: [1, 2] } });
    const resp = await bridge.handleLocal("get_job", { jobId: "req-1" });
    expect(resp.error).toBeUndefined();
    expect(resp.data).toMatchObject({ jobId: "req-1", state: "done", data: { ok: [1, 2] } });
    expect(resp.data).not.toHaveProperty("response");
  });

  test("a failed job carries the call's error inline, as data", async () => {
    const bridge = leader.getBridge();
    bridge.jobs.create(jobInput("req-2"));
    bridge.jobs.settle("req-2", { type: "run_script", requestId: "req-2", error: "boom" });
    const resp = await bridge.handleLocal("get_job", { jobId: "req-2" });
    expect(resp.error).toBeUndefined();
    expect(resp.data).toMatchObject({ state: "failed", error: "boom" });
  });

  test("waitMs waits for completion", async () => {
    const bridge = leader.getBridge();
    bridge.jobs.create(jobInput("req-3"));
    const waiting = bridge.handleLocal("get_job", { jobId: "req-3", waitMs: 5000 });
    setTimeout(
      () =>
        bridge.jobs.settle("req-3", { type: "run_script", requestId: "req-3", data: "finished" }),
      20
    );
    expect((await waiting).data).toMatchObject({ state: "done", data: "finished" });
  });

  test("lists a file's recent jobs", async () => {
    const bridge = leader.getBridge();
    bridge.jobs.create(jobInput("req-4", "target"));
    bridge.jobs.create(jobInput("req-5", "other"));
    const resp = await bridge.handleLocal("get_job", {}, "target");
    expect((resp.data as { jobs: Array<{ jobId: string }> }).jobs.map((j) => j.jobId)).toEqual([
      "req-4",
    ]);
    expect((resp.data as { total: number }).total).toBe(1);
  });

  test("lists the jobs of a file that is no longer connected", async () => {
    const bridge = leader.getBridge();
    bridge.jobs.create(jobInput("req-6", "gone"));
    await connect("a");
    await connect("b");
    const resp = await bridge.handleLocal("get_job", undefined, "gone");
    expect((resp.data as { jobs: Array<{ jobId: string }> }).jobs.map((j) => j.jobId)).toEqual([
      "req-6",
    ]);
  });

  test("a connected file's name resolves to its key, with the notice", async () => {
    const bridge = leader.getBridge();
    await connect("only");
    bridge.jobs.create(jobInput("req-7", "only"));
    const resp = await bridge.handleLocal("get_job", {}, "Not A Key");
    expect((resp.data as { jobs: Array<{ jobId: string }> }).jobs.map((j) => j.jobId)).toEqual([
      "req-7",
    ]);
    expect(resp.notice).toContain("only");
  });

  test("the list is newest first, capped at 20, with a total", async () => {
    const bridge = leader.getBridge();
    for (let i = 0; i < 25; i++) bridge.jobs.create(jobInput(`l-${i}`, "many"));
    const resp = await bridge.handleLocal("get_job", {}, "many");
    const data = resp.data as { total: number; jobs: Array<{ jobId: string }> };
    expect(data.total).toBe(25);
    expect(data.jobs).toHaveLength(20);
    expect(data.jobs[0].jobId).toBe("l-24");
    expect(data.jobs[19].jobId).toBe("l-5");
  });

  test("a running job's answer carries elapsedMs and a do-not-re-run message, without paramsHash", async () => {
    const bridge = leader.getBridge();
    bridge.jobs.create(jobInput("req-run"));
    const resp = await bridge.handleLocal("get_job", { jobId: "req-run" });
    const data = resp.data as Record<string, unknown>;
    expect(data.state).toBe("running");
    expect(typeof data.elapsedMs).toBe("number");
    expect(data.message).toContain("Do not re-run");
    expect(data).not.toHaveProperty("paramsHash");
    expect(data.requestKey).toBeUndefined();
  });

  test("a stalled job's answer says it is not a failure", async () => {
    let t = 1_000_000;
    const store = new JobStore({ now: () => t });
    const b = new Bridge(undefined, store);
    store.create(jobInput("req-stall"));
    t += 130_000;
    const data = (await b.handleLocal("get_job", { jobId: "req-stall" })).data as Record<
      string,
      unknown
    >;
    expect(data.state).toBe("stalled");
    expect(data.message).toContain("not a failure");
    b.close();
  });

  test("get_job's waitMs is capped five seconds under the wait limit", async () => {
    const b = new Bridge(undefined, undefined, 20_000);
    b.jobs.create(jobInput("req-cap"));
    const cleared: number[] = [];
    const realSet = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      if (ms === 15_000) {
        cleared.push(ms);
        return realSet(fn, 0);
      }
      return realSet(fn, ms);
    }) as typeof setTimeout;
    try {
      await b.handleLocal("get_job", { jobId: "req-cap", waitMs: 60_000 });
    } finally {
      globalThis.setTimeout = realSet;
      b.close();
    }
    expect(cleared).toEqual([15_000]);
  });

  test("unknown id reads lost, with the next step", async () => {
    const resp = await leader.getBridge().handleLocal("get_job", { jobId: "req-nope" });
    expect(resp.error).toBeUndefined();
    const data = resp.data as { state: string; reason: string };
    expect(data.state).toBe("lost");
    expect(data.reason).toContain("another relay session took over");
    expect(data.reason).toContain("inspect the file");
  });

  test("an unknown id with waitMs reads lost at once", async () => {
    const resp = await leader.getBridge().handleLocal("get_job", { jobId: "x", waitMs: 5000 });
    expect(resp.data).toMatchObject({ state: "lost" });
  });

  test("cancel_job on a finished job returns its state", async () => {
    const bridge = leader.getBridge();
    bridge.jobs.create(jobInput("req-fin"));
    bridge.jobs.settle("req-fin", { type: "run_script", requestId: "req-fin", data: "ok" });
    const resp = await bridge.handleLocal("cancel_job", { jobId: "req-fin" });
    expect(resp.error).toBeUndefined();
    expect(resp.data).toMatchObject({ jobId: "req-fin", state: "done" });
    expect((resp.data as { message: string }).message).toContain("already");
    expect(bridge.jobs.get("req-fin")!.state).toBe("done");
  });

  test("cancel_job on an unknown job reads lost", async () => {
    const resp = await leader.getBridge().handleLocal("cancel_job", { jobId: "req-nope" });
    expect(resp.data).toMatchObject({ jobId: "req-nope", state: "lost" });
  });

  test("cancel_job without a jobId is an error", async () => {
    const resp = await leader.getBridge().handleLocal("cancel_job", {});
    expect(resp.error).toContain("jobId");
  });

  describe("against a connected plugin", () => {
    const CANCELLED =
      "Cancelled by request. Changes made before the cancel remain; one undo removes them.";

    /** A plugin that records every frame and answers cancel_job with `answer`. */
    async function plugin(answer?: (jobId: string) => Record<string, unknown>) {
      const target = await connect("target");
      const frames: BridgeRequest[] = [];
      target.on("message", (data) => {
        const frame = JSON.parse(data.toString()) as BridgeRequest;
        frames.push(frame);
        if (frame.type === "cancel_job" && answer) {
          const jobId = (frame.params as { jobId: string }).jobId;
          target.send(
            JSON.stringify({ type: "cancel_job", requestId: frame.requestId, data: answer(jobId) })
          );
        }
      });
      return { target, frames };
    }

    /** Starts a run_script and answers its wait limit, so the job is running. */
    async function startScript(
      frames: BridgeRequest[],
      fire: (ms: number) => void
    ): Promise<{ call: Promise<BridgeResponse>; id: string }> {
      const call = leader
        .getBridge()
        .sendWithParams("run_script", undefined, { code: "1" }, "target");
      await new Promise((r) => setTimeout(r, 30));
      const id = frames.find((f) => f.type === "run_script")!.requestId;
      fire(WAIT_LIMIT_MS);
      await call;
      return { call, id };
    }

    test("cancel_job forwards to the job's file and marks the cancel requested, still running", async () => {
      await withManualTimers(async (fire) => {
        const { frames } = await plugin((jobId) => ({ jobId, outcome: "cancelled" }));
        const { id } = await startScript(frames, fire);
        const resp = await leader.getBridge().handleLocal("cancel_job", { jobId: id });
        expect(resp.error).toBeUndefined();
        expect(resp.data).toMatchObject({ jobId: id, state: "running", cancelRequested: true });
        const message = (resp.data as { message: string }).message;
        expect(message).toContain(
          "The script stops at its next call into figma; property writes on layers it already holds continue until then."
        );
        expect(message).not.toContain("await");
        expect(frames.find((f) => f.type === "cancel_job")!.params).toEqual({ jobId: id });
        const job = leader.getBridge().jobs.get(id)!;
        expect(job.state).toBe("running");
        expect(job.cancelRequested).toBe(true);
        expect(typeof job.cancelRequestedAt).toBe("number");
      });
    });

    test("confirmed, then the script's Cancelled by request answer: the job is cancelled", async () => {
      await withManualTimers(async (fire) => {
        const { target, frames } = await plugin((jobId) => ({ jobId, outcome: "cancelled" }));
        const { id } = await startScript(frames, fire);
        await leader.getBridge().handleLocal("cancel_job", { jobId: id });
        target.send(
          JSON.stringify({
            type: "run_script",
            requestId: id,
            error: "Error: Cancelled by request",
          })
        );
        const job = await leader.getBridge().jobs.waitFor(id, 2000);
        expect(job.state).toBe("cancelled");
        expect(job.reason).toBe(CANCELLED);
        const got = await leader.getBridge().handleLocal("get_job", { jobId: id });
        expect(got.data).toMatchObject({ state: "cancelled", cancelRequested: true });
      });
    });

    test("confirmed, then a success: the job is done, with a note", async () => {
      await withManualTimers(async (fire) => {
        const { target, frames } = await plugin((jobId) => ({ jobId, outcome: "cancelled" }));
        const { id } = await startScript(frames, fire);
        await leader.getBridge().handleLocal("cancel_job", { jobId: id });
        target.send(JSON.stringify({ type: "run_script", requestId: id, data: { ok: true } }));
        const job = await leader.getBridge().jobs.waitFor(id, 2000);
        expect(job.state).toBe("done");
        expect(job.note).toBe("A cancel was requested, but the script finished first.");
        const got = await leader.getBridge().handleLocal("get_job", { jobId: id });
        expect(got.data).toMatchObject({
          state: "done",
          data: { ok: true },
          note: "A cancel was requested, but the script finished first.",
        });
      });
    });

    test("confirmed, then a different error: the job failed, with the note", async () => {
      await withManualTimers(async (fire) => {
        const { target, frames } = await plugin((jobId) => ({ jobId, outcome: "cancelled" }));
        const { id } = await startScript(frames, fire);
        await leader.getBridge().handleLocal("cancel_job", { jobId: id });
        target.send(JSON.stringify({ type: "run_script", requestId: id, error: "TypeError: x" }));
        const job = await leader.getBridge().jobs.waitFor(id, 2000);
        expect(job.state).toBe("failed");
        expect(job.response?.error).toBe("TypeError: x");
        expect(job.note).toBe("A cancel was requested, but the script finished first.");
      });
    });

    test("get_job shows cancelRequested on a running job", async () => {
      await withManualTimers(async (fire) => {
        const { frames } = await plugin((jobId) => ({ jobId, outcome: "cancelled" }));
        const { id } = await startScript(frames, fire);
        await leader.getBridge().handleLocal("cancel_job", { jobId: id });
        const got = await leader.getBridge().handleLocal("get_job", { jobId: id });
        expect(got.data).toMatchObject({ state: "running", cancelRequested: true });
        expect((got.data as { message: string }).message).toContain(
          "A cancel was requested: it takes effect at the script's next call into figma, once Figma gets a moment to receive it."
        );
      });
    });

    test("confirmed while the call still waits, then a success: the caller gets a notice", async () => {
      await withManualTimers(async () => {
        const { target, frames } = await plugin((jobId) => ({ jobId, outcome: "cancelled" }));
        const call = leader
          .getBridge()
          .sendWithParams("run_script", undefined, { code: "1" }, "target");
        await new Promise((r) => setTimeout(r, 30));
        const id = frames.find((f) => f.type === "run_script")!.requestId;
        await leader.getBridge().handleLocal("cancel_job", { jobId: id });
        target.send(JSON.stringify({ type: "run_script", requestId: id, data: { ok: true } }));
        const resp = await call;
        expect(resp.data).toEqual({ ok: true });
        expect(resp.notice).toBe("A cancel was requested, but the script finished first.");
      });
    });

    test("the 170 s running answer shows cancelRequested", async () => {
      await withManualTimers(async (fire) => {
        const { frames } = await plugin((jobId) => ({ jobId, outcome: "cancelled" }));
        const call = leader
          .getBridge()
          .sendWithParams("run_script", undefined, { code: "1" }, "target");
        await new Promise((r) => setTimeout(r, 30));
        const id = frames.find((f) => f.type === "run_script")!.requestId;
        await leader.getBridge().handleLocal("cancel_job", { jobId: id });
        fire(WAIT_LIMIT_MS);
        expect((await call).data).toMatchObject({
          state: "running",
          jobId: id,
          cancelRequested: true,
        });
      });
    });

    test("a duplicate of a job with a cancel requested shows cancelRequested", async () => {
      await withManualTimers(async (fire) => {
        const { frames } = await plugin((jobId) => ({ jobId, outcome: "cancelled" }));
        const call = leader
          .getBridge()
          .sendWithParams("run_script", undefined, { code: "1", requestKey: "rk" }, "target");
        await new Promise((r) => setTimeout(r, 30));
        const id = frames.find((f) => f.type === "run_script")!.requestId;
        fire(WAIT_LIMIT_MS);
        await call;
        await leader.getBridge().handleLocal("cancel_job", { jobId: id });
        const dup = await leader
          .getBridge()
          .sendWithParams("run_script", undefined, { code: "1", requestKey: "rk" }, "target");
        expect(dup.data).toMatchObject({
          state: "running",
          jobId: id,
          duplicate: true,
          cancelRequested: true,
        });
      });
    });

    test("a cancel the plugin is too busy to confirm says so, without the 3-minute text", async () => {
      await withManualTimers(
        async (fire) => {
          const { target, frames } = await plugin();
          const { id } = await startScript(frames, fire);
          const pendingCancel = leader.getBridge().handleLocal("cancel_job", { jobId: id });
          await new Promise((r) => setTimeout(r, 30));
          fire(CANCEL_TIMEOUT_MS);
          const resp = await pendingCancel;
          expect(resp.error).toBeUndefined();
          expect(resp.data).toMatchObject({ jobId: id, state: "running", cancelRequested: true });
          expect((resp.data as { message: string }).message).toBe(CANCEL_BUSY_MESSAGE);
          // The busy cancel is recorded on the job, so get_job shows it too.
          expect(leader.getBridge().jobs.get(id)!.cancelRequested).toBe(true);
          const got = await leader.getBridge().handleLocal("get_job", { jobId: id });
          expect(got.data).toMatchObject({ state: "running", cancelRequested: true });
          expect(CANCEL_BUSY_MESSAGE).toBe(
            "Figma is busy running the script, so the cancel couldn't be confirmed. It is queued and takes effect only if the script pauses (about 20 ms) between batches and then calls figma; a script without such pauses runs to the end. The job keeps running; call get_job."
          );
          expect(CANCEL_BUSY_MESSAGE).not.toContain("3 minutes");
          // The queued cancel later stops the script: the job still ends as cancelled.
          target.send(
            JSON.stringify({ type: "run_script", requestId: id, error: "Cancelled by request" })
          );
          const job = await leader.getBridge().jobs.waitFor(id, 2000);
          expect(job.state).toBe("cancelled");
        },
        [CANCEL_TIMEOUT_MS]
      );
    });

    test("the cancelled job's late answer arrives as the cancelled error", async () => {
      await withManualTimers(async (fire) => {
        const { target, frames } = await plugin((jobId) => ({ jobId, outcome: "cancelled" }));
        // Cancel before the wait limit, so the original call is still waiting for its answer.
        const call = leader
          .getBridge()
          .sendWithParams("run_script", undefined, { code: "1" }, "target");
        await new Promise((r) => setTimeout(r, 30));
        const id = frames.find((f) => f.type === "run_script")!.requestId;
        await leader.getBridge().handleLocal("cancel_job", { jobId: id });
        target.send(
          JSON.stringify({ type: "run_script", requestId: id, error: "Cancelled by request" })
        );
        const resp = await call;
        expect(resp.error).toBe(CANCELLED);
        expect(leader.getBridge().jobs.get(id)!.state).toBe("cancelled");
      });
    });

    const CHANGES = {
      created: ["9:1", "9:2"],
      changed: [],
      removed: ["3:3"],
      counts: { created: 2, changed: null, removed: 1 },
      truncated: false,
    };
    const CHANGES_LINE =
      "\nChanges: created 2, removed 1 (ids: 9:1, 9:2, 3:3) (full list: get_job)";

    test("a cancelled job keeps its change record, in its answer and in get_job", async () => {
      await withManualTimers(async (fire) => {
        const { target, frames } = await plugin((jobId) => ({ jobId, outcome: "cancelled" }));
        const call = leader
          .getBridge()
          .sendWithParams("run_script", undefined, { code: "1" }, "target");
        await new Promise((r) => setTimeout(r, 30));
        const id = frames.find((f) => f.type === "run_script")!.requestId;
        await leader.getBridge().handleLocal("cancel_job", { jobId: id });
        target.send(
          JSON.stringify({
            type: "run_script",
            requestId: id,
            error: `Cancelled by request${CHANGES_LINE}`,
            changes: CHANGES,
          })
        );
        const resp = await call;
        expect(resp.error).toBe(`${CANCELLED}${CHANGES_LINE}`);
        expect(leader.getBridge().jobs.get(id)!.state).toBe("cancelled");
        const got = await leader.getBridge().handleLocal("get_job", { jobId: id });
        expect(got.data).toMatchObject({
          state: "cancelled",
          error: `${CANCELLED}${CHANGES_LINE}`,
          changes: CHANGES,
        });
      });
    });

    test("a failed job keeps its change record, in its answer and in get_job", async () => {
      const { target, frames } = await plugin();
      const call = leader
        .getBridge()
        .sendWithParams("run_script", undefined, { code: "1" }, "target");
      await new Promise((r) => setTimeout(r, 30));
      const id = frames.find((f) => f.type === "run_script")!.requestId;
      target.send(
        JSON.stringify({
          type: "run_script",
          requestId: id,
          error: `boom${CHANGES_LINE}`,
          changes: CHANGES,
        })
      );
      const resp = await call;
      expect(resp.error).toBe(`boom${CHANGES_LINE}`);
      expect(resp.changes).toEqual(CHANGES);
      const got = await leader.getBridge().handleLocal("get_job", { jobId: id });
      expect(got.data).toMatchObject({ state: "failed", changes: CHANGES });
    });

    test("a tool the plugin cannot stop keeps running and says so", async () => {
      await withManualTimers(async (fire) => {
        const { frames } = await plugin((jobId) => ({
          jobId,
          outcome: "cannot-stop",
          message: "This tool can't stop mid-way; it will finish.",
        }));
        const { id } = await startScript(frames, fire);
        const resp = await leader.getBridge().handleLocal("cancel_job", { jobId: id });
        expect(resp.data).toMatchObject({
          state: "running",
          message: "This tool can't stop mid-way; it will finish.",
        });
        expect(leader.getBridge().jobs.get(id)!.state).toBe("running");
      });
    });

    test("a plugin that no longer has the job leaves the job's state as it is", async () => {
      await withManualTimers(async (fire) => {
        const { frames } = await plugin((jobId) => ({ jobId, outcome: "not-running" }));
        const { id } = await startScript(frames, fire);
        const resp = await leader.getBridge().handleLocal("cancel_job", { jobId: id });
        expect(resp.error).toBeUndefined();
        expect(resp.data).toMatchObject({ state: "running" });
        expect(leader.getBridge().jobs.get(id)!.state).toBe("running");
      });
    });

    test("a job whose file is gone reads lost", async () => {
      await withManualTimers(async (fire) => {
        const { target, frames } = await plugin();
        const { id } = await startScript(frames, fire);
        target.close();
        await leader.getBridge().jobs.waitFor(id, 2000);
        const resp = await leader.getBridge().handleLocal("cancel_job", { jobId: id });
        expect(resp.data).toMatchObject({ state: "lost" });
      });
    });

    test("hard ceiling sends cancel_job to the plugin", async () => {
      await withManualTimers(async (fire) => {
        const { frames } = await plugin();
        const { id } = await startScript(frames, fire);
        fire(HARD_CEILING_MS);
        await new Promise((r) => setTimeout(r, 30));
        expect(frames.find((f) => f.type === "cancel_job")?.params).toEqual({ jobId: id });
        expect(leader.getBridge().jobs.get(id)!.state).toBe("failed");
      });
    });
  });

  test("LOCAL_TOOLS names the leader-answered tools", () => {
    expect([...LOCAL_TOOLS].sort()).toEqual(["cancel_job", "get_job", "list_files"]);
  });
});

describe("requestKey", () => {
  function nextFrame(socket: WebSocket): Promise<BridgeRequest> {
    return new Promise((resolve) =>
      socket.once("message", (data) => resolve(JSON.parse(data.toString())))
    );
  }

  /** Collects every frame the socket receives from now on. */
  function countFrames(socket: WebSocket): { frames: BridgeRequest[] } {
    const seen = { frames: [] as BridgeRequest[] };
    socket.on("message", (data) => seen.frames.push(JSON.parse(data.toString())));
    return seen;
  }

  const settleLater = () => new Promise<void>((resolve) => setTimeout(resolve, 30));
  const run = (code: string, key: string | undefined, fileKey = "target") =>
    leader
      .getBridge()
      .sendWithParams(
        "run_script",
        undefined,
        key === undefined ? { code } : { code, requestKey: key },
        fileKey
      );

  test("same key and params returns the existing job with duplicate: true and sends nothing to the plugin", async () => {
    const target = await connect("target");
    const first = nextFrame(target);
    const p1 = run("1", "k");
    const request = await first;
    // The plugin never sees the relay's own key.
    expect(request.params).toEqual({ code: "1" });
    target.send(
      JSON.stringify({ type: "run_script", requestId: request.requestId, data: { ok: true } })
    );
    await p1;
    const seen = countFrames(target);
    const dup = await leader
      .getBridge()
      .sendWithParams("run_script", undefined, { requestKey: "k", code: "1" }, "target");
    await settleLater();
    expect(seen.frames).toHaveLength(0);
    expect(dup.error).toBeUndefined();
    expect(dup.data).toEqual({ ok: true, duplicate: true });
    expect(leader.getBridge().jobs.list("target")).toHaveLength(1);
  });

  test("a duplicate of a running job answers the running shape with duplicate: true", async () => {
    const target = await connect("target");
    const first = nextFrame(target);
    await withManualTimers(async (fire) => {
      const p1 = run("1", "k");
      const request = await first;
      fire(WAIT_LIMIT_MS);
      await p1;
      const dup = await run("1", "k");
      expect(dup.data).toMatchObject({
        state: "running",
        jobId: request.requestId,
        duplicate: true,
      });
      expect((dup.data as { message: string }).message).toContain(request.requestId);
      expect(leader.getBridge().jobs.list("target")).toHaveLength(1);
    });
  });

  test("a duplicate of a failed job still reads as an error", async () => {
    const target = await connect("target");
    const first = nextFrame(target);
    const p1 = run("1", "k");
    const request = await first;
    target.send(
      JSON.stringify({ type: "run_script", requestId: request.requestId, error: "boom" })
    );
    await p1;
    const dup = await run("1", "k");
    expect(dup.error).toContain("boom");
    expect(dup.error).toContain("duplicate");
    expect(dup.error).toContain(request.requestId);
  });

  test("a duplicate of a lost job says to check get_job and the file before a new key", async () => {
    const target = await connect("target");
    const first = nextFrame(target);
    const p1 = run("1", "k").catch((e: Error) => e);
    const request = await first;
    target.close();
    await p1;
    expect(leader.getBridge().jobs.get(request.requestId)!.state).toBe("lost");
    await connect("target");
    const dup = await run("1", "k");
    expect(dup.error).toContain("duplicate");
    expect(dup.error).toContain(`get_job with jobId ${request.requestId}`);
    expect(dup.error).toContain("inspect the file");
    expect(dup.error).toContain("may still finish");
    // The new key comes only after the checks.
    const error = dup.error!;
    expect(error.indexOf("new requestKey")).toBeGreaterThan(error.indexOf("inspect the file"));
  });

  test("a keyed retry to a disconnected file finds its done job", async () => {
    const target = await connect("target");
    const first = nextFrame(target);
    const p1 = run("1", "k");
    const request = await first;
    target.send(JSON.stringify({ type: "run_script", requestId: request.requestId, data: "ok" }));
    await p1;
    target.close();
    while (leader.getBridge().listConnectedFiles().length > 0) await settleLater();
    const dup = await run("1", "k");
    expect(dup.error).toBeUndefined();
    expect(dup.data).toEqual({ duplicate: true, data: "ok" });
    // A different call with the same key is still refused, from the record alone.
    const other = await run("2", "k");
    expect(other.error).toContain("different parameters");
    // A call without a key still needs the file.
    await expect(run("1", undefined)).rejects.toThrow("No plugin connected");
  });

  test("a keyed retry to a disconnected file finds its lost job", async () => {
    const target = await connect("target");
    const first = nextFrame(target);
    const p1 = run("1", "k").catch((e: Error) => e);
    const request = await first;
    target.close();
    await p1;
    while (leader.getBridge().listConnectedFiles().length > 0) await settleLater();
    const dup = await run("1", "k");
    expect(dup.error).toContain("duplicate");
    expect(dup.error).toContain(`get_job with jobId ${request.requestId}`);
  });

  test("get_job finds a file's job by requestKey, also while the file is disconnected", async () => {
    const target = await connect("target");
    const first = nextFrame(target);
    const p1 = run("1", "k");
    const request = await first;
    target.send(JSON.stringify({ type: "run_script", requestId: request.requestId, data: "ok" }));
    await p1;
    target.close();
    while (leader.getBridge().listConnectedFiles().length > 0) await settleLater();
    const bridge = leader.getBridge();
    const found = await bridge.handleLocal("get_job", { requestKey: "k" }, "target");
    expect(found.data).toMatchObject({ jobId: request.requestId, state: "done", data: "ok" });
    const none = await bridge.handleLocal("get_job", { requestKey: "nope" }, "target");
    expect(none.data).toMatchObject({ state: "none", requestKey: "nope" });
    const noFile = await bridge.handleLocal("get_job", { requestKey: "k" });
    expect(noFile.error).toContain("fileKey");
  });

  test("get_job by requestKey for an exact relay- key with no record answers none", async () => {
    // Not connected and nothing on record: it names one document, so no other file is tried.
    await connect("other");
    const got = await leader
      .getBridge()
      .handleLocal("get_job", { requestKey: "k" }, "relay-abc123");
    expect(got.error).toBeUndefined();
    expect(got.data).toMatchObject({ state: "none", requestKey: "k" });
  });

  test("get_job by requestKey with a stale key says which file it used", async () => {
    const target = await connect("target");
    const first = nextFrame(target);
    const p1 = run("1", "k");
    const request = await first;
    target.send(JSON.stringify({ type: "run_script", requestId: request.requestId, data: "ok" }));
    await p1;
    // "stale" isn't a key; the only connected file is used, and the answer says so.
    const got = await leader.getBridge().handleLocal("get_job", { requestKey: "k" }, "stale");
    expect(got.data).toMatchObject({ jobId: request.requestId, fileKey: "target" });
    expect(got.notice).toContain('"stale" is not a connected fileKey');
  });

  test("get_job refuses jobId and requestKey together", async () => {
    const got = await leader
      .getBridge()
      .handleLocal("get_job", { jobId: "j", requestKey: "k" }, "target");
    expect(got.error).toContain("jobId or requestKey, not both");
  });

  test("same key with different code is refused", async () => {
    const target = await connect("target");
    const first = nextFrame(target);
    void run("1", "k").catch(() => {});
    const request = await first;
    const seen = countFrames(target);
    const refused = await run("2", "k");
    await settleLater();
    expect(seen.frames).toHaveLength(0);
    expect(refused.error).toBe(
      `requestKey "k" was already used for job ${request.requestId} with different parameters. Use a new requestKey for a different call, or call get_job with jobId ${request.requestId}.`
    );
  });

  test("a key used by another tool's job is refused, naming that tool", async () => {
    const target = await connect("target");
    const first = nextFrame(target);
    void run("1", "k").catch(() => {});
    const request = await first;
    const seen = countFrames(target);
    const refused = await leader
      .getBridge()
      .sendWithParams("search_design_system", undefined, { query: "1", requestKey: "k" }, "target");
    await settleLater();
    expect(seen.frames).toHaveLength(0);
    expect(refused.error).toContain(`requestKey "k" was already used for job ${request.requestId}`);
    expect(refused.error).toContain("run_script");
    expect(refused.data).toBeUndefined();
  });

  test("expired key runs again", async () => {
    const target = await connect("target");
    const bridge = leader.getBridge();
    const first = nextFrame(target);
    const p1 = run("1", "k");
    const r1 = await first;
    target.send(JSON.stringify({ type: "run_script", requestId: r1.requestId, data: "one" }));
    await p1;
    // Turn the finished job into a tombstone, as the sweep does.
    const record = (bridge.jobs as any).jobs.get(r1.requestId);
    record.state = "expired";
    delete record.response;
    const second = nextFrame(target);
    const p2 = run("1", "k");
    const r2 = await second;
    expect(r2.requestId).not.toBe(r1.requestId);
    target.send(JSON.stringify({ type: "run_script", requestId: r2.requestId, data: "two" }));
    expect((await p2).data).toBe("two");
    // The new job now owns the key.
    const seen = countFrames(target);
    const dup = await run("1", "k");
    expect(dup.data).toEqual({ duplicate: true, data: "two" });
    expect(seen.frames).toHaveLength(0);
  });

  test("keys are per file", async () => {
    const a = await connect("file-a");
    const b = await connect("file-b");
    const fa = nextFrame(a);
    const fb = nextFrame(b);
    void run("1", "k", "file-a").catch(() => {});
    void run("1", "k", "file-b").catch(() => {});
    const ra = await fa;
    const rb = await fb;
    expect(ra.requestId).not.toBe(rb.requestId);
  });

  test("a call without a key never matches another", async () => {
    const target = await connect("target");
    const first = nextFrame(target);
    void run("1", undefined).catch(() => {});
    await first;
    const second = nextFrame(target);
    void run("1", undefined).catch(() => {});
    await second;
    expect(leader.getBridge().jobs.list("target")).toHaveLength(2);
  });
});

describe("lost and re-attached jobs", () => {
  const frameOf = (socket: WebSocket): Promise<BridgeRequest> =>
    new Promise((resolve) =>
      socket.once("message", (data) => resolve(JSON.parse(data.toString())))
    );
  const lostOf = (): Map<string, unknown> => (leader.getBridge() as any).lostPending;
  const settled = () => new Promise((resolve) => setTimeout(resolve, 50));
  const until = async (done: () => boolean) => {
    while (!done()) await new Promise((resolve) => setTimeout(resolve, 5));
  };

  /** A run_script job on `fileKey`; its caller's rejection on a disconnect is swallowed. */
  async function startJob(fileKey = "target"): Promise<{ target: WebSocket; id: string }> {
    const target = await connect(fileKey);
    const received = frameOf(target);
    leader
      .getBridge()
      .sendWithParams("run_script", undefined, { code: "1" }, fileKey)
      .catch(() => {});
    const request = await received;
    return { target, id: request.requestId };
  }

  async function closeAndWaitLost(target: WebSocket, id: string): Promise<void> {
    target.close();
    const job = await leader.getBridge().jobs.waitFor(id, 2000);
    expect(job.state).toBe("lost");
  }

  const hello = (id: string) =>
    JSON.stringify({
      type: "relay-hello",
      running: [{ requestId: id, type: "run_script", startedAt: Date.now() }],
    });

  const answer = (id: string, extra: Record<string, unknown>) =>
    JSON.stringify({ type: "run_script", requestId: id, ...extra });

  test("closing the socket marks its running jobs lost within one tick", async () => {
    const { target, id } = await startJob();
    target.close();
    // Before the wait limit: the outcome is unknown, so it reads lost, never failed.
    const job = await leader.getBridge().jobs.waitFor(id, 2000);
    expect(job.state).toBe("lost");
    expect(job.reason).toContain("Plugin disconnected");
    expect(lostOf().has(id)).toBe(true);
  });

  test("a relay-hello sent during the rekey probe is not lost", async () => {
    const bridge = leader.getBridge();
    // Run s2 had a job when its socket dropped: lost, waiting for s2 to come back.
    const first = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=A&session=s2&durable=1`
    );
    sockets.push(first);
    await new Promise<void>((resolve, reject) => {
      first.once("open", resolve);
      first.once("error", reject);
    });
    const received = frameOf(first);
    const result = bridge
      .sendWithParams("run_script", undefined, { code: "1" }, "dup")
      .catch(() => {});
    const { requestId: id } = await received;
    await closeAndWaitLost(first, id);
    // Meanwhile a run that never answers pings took the key, so s2's return is probed for 2 s.
    const old = await connectSilent("fileKey=dup&fileName=A&session=s1&durable=1");
    const fresh = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=A&session=s2&durable=1`
    );
    sockets.push(fresh);
    await new Promise<void>((resolve, reject) => {
      fresh.once("open", resolve);
      fresh.once("error", reject);
    });
    fresh.send(hello(id));
    await new Promise<void>((resolve) => old.once("close", () => resolve()));
    await settled();
    // The hello, held through the probe, still re-attached s2's own job.
    expect(bridge.jobs.get(id)!.state).toBe("running");
    fresh.send(answer(id, { data: "after reconnect" }));
    const job = await bridge.jobs.waitFor(id, 2000);
    expect(job.state).toBe("done");
    expect(job.response?.data).toBe("after reconnect");
    await result;
  }, 10_000);

  test("a relaunch accepted after the rekey probe ends the old run's pending job", async () => {
    // The old run never answers pings: the probe finds it dead while its job is still pending.
    await connectSilent("fileKey=dup&fileName=A&session=s1&durable=1");
    const bridge = leader.getBridge();
    bridge.sendWithParams("run_script", undefined, { code: "1" }, "dup").catch(() => {});
    await until(() => (bridge as any).pending.size > 0);
    const id = [...(bridge as any).pending.keys()][0] as string;
    const fresh = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=A&session=s2&durable=1`
    );
    sockets.push(fresh);
    await new Promise<void>((resolve, reject) => {
      fresh.once("open", resolve);
      fresh.once("error", reject);
    });
    // A new run can't be running the old run's job: its claim changes nothing.
    fresh.send(hello(id));
    await until(() => bridge.jobs.get(id)!.state === "lost");
    await settled();
    expect(bridge.jobs.get(id)!.reason).toBe(RELAUNCHED_REASON);
    expect(lostOf().has(id)).toBe(false);
  }, 10_000);

  test("a duplicate probing a run that reconnects meanwhile never ends that run's jobs", async () => {
    // Run s1's first socket never answers pings, and its job is pending on it.
    const original = await connectSilent("fileKey=dup&fileName=A&session=s1&durable=1");
    const bridge = leader.getBridge();
    bridge.sendWithParams("run_script", undefined, { code: "1" }, "dup").catch(() => {});
    await until(() => (bridge as any).pending.size > 0);
    const id = [...(bridge as any).pending.keys()][0] as string;
    // A second window (s2) dials the same key: the bridge probes the original socket.
    const duplicate = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=A&session=s2&durable=1`
    );
    sockets.push(duplicate);
    const toDuplicate: Array<{ type?: string }> = [];
    duplicate.on("message", (d) => toDuplicate.push(JSON.parse(d.toString())));
    await new Promise<void>((resolve, reject) => {
      duplicate.once("open", resolve);
      duplicate.once("error", reject);
    });
    // Meanwhile run s1 reconnects on a new socket and takes its job back.
    const back = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=A&session=s1&durable=1`
    );
    sockets.push(back);
    await new Promise<void>((resolve, reject) => {
      back.once("open", resolve);
      back.once("error", reject);
    });
    back.send(hello(id));
    await settled();
    // Only now does the original socket go: the probe ends with the key held by s1 again.
    original.destroy();
    await until(() => toDuplicate.some((m) => m.type === "relay-rekey"));
    await settled();
    const job = bridge.jobs.get(id)!;
    expect(job.state).toBe("running");
    expect((bridge as any).pending.has(id)).toBe(true);
    // The reconnected run still owns the file and answers its job.
    back.send(answer(id, { data: "kept" }));
    expect((await bridge.jobs.waitFor(id, 2000)).response?.data).toBe("kept");
  }, 10_000);

  test("relay-hello re-attaches a lost job and its late answer settles it", async () => {
    const { target, id } = await startJob();
    await closeAndWaitLost(target, id);
    const next = await connect("target");
    next.send(hello(id));
    const bridge = leader.getBridge();
    await until(() => bridge.jobs.get(id)!.state !== "lost");
    const back = bridge.jobs.get(id)!;
    expect(back.state).toBe("running");
    expect(back.reason).toBeUndefined();
    next.send(answer(id, { data: "late" }));
    const job = await bridge.jobs.waitFor(id, 2000);
    expect(job.state).toBe("done");
    expect(job.response?.data).toBe("late");
    expect(lostOf().has(id)).toBe(false);
  });

  test("a re-attached job's progress frames are recorded again", async () => {
    const { target, id } = await startJob();
    await closeAndWaitLost(target, id);
    const next = await connect("target");
    next.send(hello(id));
    const bridge = leader.getBridge();
    await until(() => bridge.jobs.get(id)!.state !== "lost");
    next.send(JSON.stringify({ type: "relay-progress", jobId: id, progress: { done: 3 } }));
    await until(() => bridge.jobs.get(id)!.progress !== undefined);
    expect(bridge.jobs.get(id)!.progress).toEqual({ done: 3 });
  });

  test("re-attaching puts the hard ceiling back, and the hello keeps the job alive past it", async () => {
    const { target, id } = await startJob();
    await closeAndWaitLost(target, id);
    const next = await connect("target");
    const realSetTimeout = globalThis.setTimeout;
    const handlers: Array<() => void> = [];
    const spy = spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: () => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      if (ms !== undefined && ms > HARD_CEILING_MS - 60_000 && ms <= HARD_CEILING_MS) {
        handlers.push(handler);
        return 7 as unknown as ReturnType<typeof setTimeout>;
      }
      return (realSetTimeout as any)(handler, ms, ...rest);
    }) as typeof setTimeout);
    try {
      next.send(hello(id));
      const bridge = leader.getBridge();
      await until(() => bridge.jobs.get(id)!.state !== "lost");
      expect(handlers).toHaveLength(1);
      handlers[0]();
      // The hello counted as a heartbeat, so the check at 15 minutes finds fresh progress.
      expect(bridge.jobs.get(id)!.state).toBe("running");
    } finally {
      spy.mockRestore();
    }
  });

  test("a re-attached job that goes quiet still hits the ceiling", async () => {
    const { target, id } = await startJob();
    await closeAndWaitLost(target, id);
    const next = await connect("target");
    const realSetTimeout = globalThis.setTimeout;
    const ceiling: Array<() => void> = [];
    const stall: Array<() => void> = [];
    const spy = spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: () => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      const bucket =
        ms === undefined
          ? undefined
          : ms > HARD_CEILING_MS - 60_000 && ms <= HARD_CEILING_MS
            ? ceiling
            : ms > STALL_MS - 5_000 && ms <= STALL_MS
              ? stall
              : undefined;
      if (bucket) {
        bucket.push(handler);
        return 7 as unknown as ReturnType<typeof setTimeout>;
      }
      return (realSetTimeout as any)(handler, ms, ...rest);
    }) as typeof setTimeout);
    try {
      next.send(hello(id));
      const bridge = leader.getBridge();
      await until(() => bridge.jobs.get(id)!.state !== "lost");
      ceiling[0]();
      // Fresh from the hello: kept alive, with a stall check set for two minutes on.
      expect(bridge.jobs.get(id)!.state).toBe("running");
      expect(stall).toHaveLength(1);
      // The script then reports nothing for longer than the stall window.
      setSystemTime(Date.now() + STALL_MS + 1_000);
      stall[0]();
      const job = bridge.jobs.get(id)!;
      expect(job.state).toBe("failed");
      expect(job.reason).toMatch(/15-minute limit|stopped reporting progress/);
    } finally {
      setSystemTime();
      spy.mockRestore();
    }
  });

  test("a flushed late response settles a lost job, with or without a hello", async () => {
    const { target, id } = await startJob();
    await closeAndWaitLost(target, id);
    const next = await connect("target");
    next.send(answer(id, { data: "flushed" }));
    await until(() => leader.getBridge().jobs.get(id)!.state !== "lost");
    const now = leader.getBridge().jobs.get(id)!;
    expect(now.state).toBe("done");
    expect(now.response?.data).toBe("flushed");
  });

  test("a panel that asks for acks hears relay-settled for each tracked answer, resent ones too", async () => {
    const target = await connectWith("fileKey=target&settledAcks=1");
    const acks: string[] = [];
    const frames: BridgeRequest[] = [];
    target.on("message", (d) => {
      const f = JSON.parse(d.toString());
      if (f.type === "relay-settled") acks.push(f.jobId);
      else frames.push(f);
    });
    const bridge = leader.getBridge();
    const call = bridge.sendWithParams("run_script", undefined, { code: "1" }, "target");
    await until(() => frames.length > 0);
    const id = frames[0].requestId;
    target.send(answer(id, { data: "ok" }));
    await call;
    await until(() => acks.length === 1);
    expect(acks).toEqual([id]);
    // A copy the panel kept and resends after a reconnect is acknowledged as well.
    target.send(answer(id, { data: "ok" }));
    await until(() => acks.length === 2);
    expect(acks).toEqual([id, id]);
    // An untracked answer has nothing to acknowledge.
    const plain = bridge.sendWithParams("get_node", ["1:1"], undefined, "target");
    await until(() => frames.length > 1);
    target.send(JSON.stringify({ type: "get_node", requestId: frames[1].requestId, data: 1 }));
    await plain;
    await settled();
    expect(acks).toHaveLength(2);
  });

  test("a panel that did not ask for acks never gets relay-settled", async () => {
    const target = await connectWith("fileKey=target");
    const seen: string[] = [];
    const frames: BridgeRequest[] = [];
    target.on("message", (d) => {
      const f = JSON.parse(d.toString());
      seen.push(f.type);
      if (f.type === "run_script") frames.push(f);
    });
    const call = leader
      .getBridge()
      .sendWithParams("run_script", undefined, { code: "1" }, "target");
    await until(() => frames.length > 0);
    target.send(answer(frames[0].requestId, { data: "ok" }));
    await call;
    await settled();
    expect(seen).not.toContain("relay-settled");
  });

  test("an answer the panel resends after the job settled changes nothing", async () => {
    const { target, id } = await startJob();
    await closeAndWaitLost(target, id);
    const next = await connect("target");
    next.send(answer(id, { data: "first" }));
    await until(() => leader.getBridge().jobs.get(id)!.state === "done");
    // The next reconnect sends the kept answer again, and once more with other data.
    const again = await connect("target");
    again.send(answer(id, { data: "first" }));
    again.send(answer(id, { error: "different" }));
    await settled();
    const job = leader.getBridge().jobs.get(id)!;
    expect(job.state).toBe("done");
    expect(job.response?.data).toBe("first");
  });

  test("an answer from another file's socket does not settle a lost job", async () => {
    const { target, id } = await startJob();
    await closeAndWaitLost(target, id);
    const stranger = await connect("other");
    stranger.send(answer(id, { data: "forged" }));
    await settled();
    expect(leader.getBridge().jobs.get(id)!.state).toBe("lost");
    expect(lostOf().has(id)).toBe(true);
  });

  test("a late cancel error settles a lost job as cancelled", async () => {
    const { target, id } = await startJob();
    leader.getBridge().jobs.requestCancel(id);
    await closeAndWaitLost(target, id);
    const next = await connect("target");
    next.send(answer(id, { error: "Cancelled by request" }));
    await until(() => leader.getBridge().jobs.get(id)!.state !== "lost");
    expect(leader.getBridge().jobs.get(id)!.state).toBe("cancelled");
  });

  test("a hello for an unknown or finished job is ignored", async () => {
    const { target, id } = await startJob();
    target.send(answer(id, { data: "done already" }));
    await leader.getBridge().jobs.waitFor(id, 2000);
    await settled();
    expect(leader.getBridge().jobs.get(id)!.state).toBe("done");
    target.send(
      JSON.stringify({
        type: "relay-hello",
        running: [
          { requestId: "req-unknown", type: "run_script", startedAt: 1 },
          { requestId: id, type: "run_script", startedAt: 1 },
          "garbage",
          { type: "run_script" },
        ],
      })
    );
    target.send(JSON.stringify({ type: "relay-hello", running: "nope" }));
    await settled();
    const bridge = leader.getBridge();
    expect(bridge.jobs.get(id)!.state).toBe("done");
    expect(bridge.jobs.get("req-unknown")).toBeUndefined();
    // The socket is still served.
    const frame = frameOf(target);
    const next = bridge.sendWithParams("get_node", ["1:1"], undefined, "target");
    const request = await frame;
    target.send(JSON.stringify({ ...request, data: "ok" }));
    expect((await next).data).toBe("ok");
  });

  async function reattached(fileKey = "target") {
    const { target, id } = await startJob(fileKey);
    await closeAndWaitLost(target, id);
    const next = await connect(fileKey);
    next.send(hello(id));
    const bridge = leader.getBridge();
    await until(() => bridge.jobs.get(id)!.state !== "lost");
    return { next, id, bridge };
  }

  test("a re-attached job leaves the retention list and its timer is cleared", async () => {
    await withManualTimers(async () => {
      const cleared: unknown[] = [];
      const realClear = globalThis.clearTimeout;
      const spy = spyOn(globalThis, "clearTimeout").mockImplementation(((handle: unknown) => {
        cleared.push(handle);
        return (realClear as any)(handle);
      }) as typeof clearTimeout);
      try {
        const { next, id, bridge } = await reattached();
        expect(cleared).toContain(1000 + LOST_PENDING_RETENTION_MS);
        expect(lostOf().has(id)).toBe(false);
        expect((bridge as any).pending.has(id)).toBe(true);
        next.send(answer(id, { data: "long after" }));
        const job = await bridge.jobs.waitFor(id, 2000);
        await until(() => bridge.jobs.get(id)!.state === "done");
        expect(job).toBeDefined();
        expect(bridge.jobs.get(id)!.response?.data).toBe("long after");
      } finally {
        spy.mockRestore();
      }
    }, [LOST_PENDING_RETENTION_MS]);
  });

  test("a second disconnect loses a re-attached job again, and a hello re-attaches it again", async () => {
    const { next, id, bridge } = await reattached();
    next.close();
    await until(() => bridge.jobs.get(id)!.state === "lost");
    expect(lostOf().has(id)).toBe(true);
    const third = await connect("target");
    third.send(hello(id));
    await until(() => bridge.jobs.get(id)!.state === "running");
    third.send(answer(id, { data: "third time" }));
    await until(() => bridge.jobs.get(id)!.state === "done");
  });

  test("a re-attached job keeps its cancel and settles cancelled", async () => {
    const { target, id } = await startJob();
    (leader.getBridge() as any).cancelsSent.add(id);
    await closeAndWaitLost(target, id);
    const next = await connect("target");
    next.send(hello(id));
    const bridge = leader.getBridge();
    await until(() => bridge.jobs.get(id)!.state === "running");
    expect((bridge as any).cancelsSent.has(id)).toBe(true);
    next.send(answer(id, { error: "Cancelled by request" }));
    await until(() => bridge.jobs.get(id)!.state === "cancelled");
  });

  test("a job lost while queued comes back queued and its ceiling counts from ranFrom", async () => {
    const { target, id } = await startJob();
    target.send(
      JSON.stringify({ type: "relay-progress", jobId: id, progress: { queuePosition: 2 } })
    );
    const bridge = leader.getBridge();
    await until(() => bridge.jobs.get(id)!.state === "queued");
    await closeAndWaitLost(target, id);
    const next = await connect("target");
    next.send(hello(id));
    await until(() => bridge.jobs.get(id)!.state === "queued");
    next.send(
      JSON.stringify({ type: "relay-progress", jobId: id, progress: { queuePosition: 0 } })
    );
    await until(() => bridge.jobs.get(id)!.state === "running");
    expect(bridge.jobs.get(id)!.ranFrom).toBeDefined();
  });

  /** A job queued at position 2, then lost; `position` is its place in the hello. */
  async function lostWhileQueued(position: number) {
    const { target, id } = await startJob();
    target.send(
      JSON.stringify({ type: "relay-progress", jobId: id, progress: { queuePosition: 2 } })
    );
    const bridge = leader.getBridge();
    await until(() => bridge.jobs.get(id)!.state === "queued");
    await closeAndWaitLost(target, id);
    const next = await connect("target");
    next.send(
      JSON.stringify({
        type: "relay-hello",
        running: [
          { requestId: id, type: "run_script", startedAt: Date.now(), queuePosition: position },
        ],
      })
    );
    await until(() => bridge.jobs.get(id)!.state !== "lost");
    return { id, bridge };
  }

  test("a job that started during the drop re-attaches as running", async () => {
    const { id, bridge } = await lostWhileQueued(0);
    const job = bridge.jobs.get(id)!;
    expect(job.state).toBe("running");
    expect(job.ranFrom).toBeDefined();
  });

  test("a job still queued after the drop re-attaches as queued, at its new place", async () => {
    const { id, bridge } = await lostWhileQueued(1);
    const job = bridge.jobs.get(id)!;
    expect(job.state).toBe("queued");
    expect(job.progress?.queuePosition).toBe(1);
  });

  /** A run_script job sent to a socket dialled with `query`, then lost with it. */
  async function lostOn(query: string) {
    const target = await connectWith(query);
    const received = frameOf(target);
    const bridge = leader.getBridge();
    bridge.sendWithParams("run_script", undefined, { code: "1" }, "target").catch(() => {});
    const { requestId: id } = await received;
    await closeAndWaitLost(target, id);
    return { id, bridge };
  }

  test("a relaunch whose hello beats the old socket's close ends the old run's jobs for good", async () => {
    // The old run's socket never completes a close, so its close event can't arrive first.
    await connectSilent("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    bridge.sendWithParams("run_script", undefined, { code: "1" }, "target").catch(() => {});
    await until(() => (bridge as any).pending.size > 0);
    const id = [...(bridge as any).pending.keys()][0] as string;
    // Its pong went missing, so the relaunch replaces it at once (no rekey probe).
    (bridge as any).connections.get("target").isAlive = false;
    const next = await connectWith("fileKey=target&session=s2&durable=1");
    next.send(JSON.stringify({ type: "relay-hello", running: [] }));
    await until(() => bridge.jobs.get(id)!.state !== "running");
    const job = bridge.jobs.get(id)!;
    expect(job.state).toBe("lost");
    expect(job.reason).toBe(RELAUNCHED_REASON);
    expect((bridge as any).pending.has(id)).toBe(false);
    expect(lostOf().has(id)).toBe(false);
    // The new run can't take it back, and the old socket's late close changes nothing.
    next.send(hello(id));
    await settled();
    expect(bridge.jobs.get(id)!.state).toBe("lost");
    expect(bridge.jobs.get(id)!.reason).toBe(RELAUNCHED_REASON);
  });

  test("a reconnect of the same run keeps its pending job", async () => {
    await connectSilent("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    bridge.sendWithParams("run_script", undefined, { code: "1" }, "target").catch(() => {});
    await until(() => (bridge as any).pending.size > 0);
    const id = [...(bridge as any).pending.keys()][0] as string;
    const next = await connectWith("fileKey=target&session=s1&durable=1");
    next.send(hello(id));
    await settled();
    expect(bridge.jobs.get(id)!.state).toBe("running");
    expect((bridge as any).pending.has(id)).toBe(true);
  });

  test("a relaunch's empty hello ends the file's lost jobs at once", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    const next = await connectWith("fileKey=target&session=s2&durable=1");
    next.send(JSON.stringify({ type: "relay-hello", running: [] }));
    await until(() => !lostOf().has(id));
    const job = bridge.jobs.get(id)!;
    expect(job.state).toBe("lost");
    expect(job.reason).toBe(
      "The plugin restarted, so this job is no longer running. Inspect the file before re-running."
    );
    // Nothing can settle it any more.
    next.send(answer(id, { data: "impossible" }));
    await settled();
    expect(bridge.jobs.get(id)!.state).toBe("lost");
  });

  test("an empty hello from the same plugin run keeps lost jobs for their flushed answers", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    const next = await connectWith("fileKey=target&session=s1&durable=1");
    next.send(JSON.stringify({ type: "relay-hello", running: [] }));
    next.send(answer(id, { data: "flushed" }));
    await until(() => bridge.jobs.get(id)!.state !== "lost");
    expect(bridge.jobs.get(id)!.response?.data).toBe("flushed");
  });

  test("a relaunch's empty hello leaves other files' lost jobs alone", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    const other = await connectWith("fileKey=other&session=s9&durable=1");
    other.send(JSON.stringify({ type: "relay-hello", running: [] }));
    await settled();
    expect(lostOf().has(id)).toBe(true);
    expect(bridge.jobs.get(id)!.reason).toContain("Plugin disconnected");
  });

  /**
   * A job pending on an older socket of the file whose close isn't seen yet; `queued` puts it
   * at position 2 first. The returned socket is the file's replacement.
   */
  async function pendingOnOldSocket(queued: boolean) {
    const fresh = await connect("target");
    const received = frameOf(fresh);
    const bridge = leader.getBridge();
    bridge.sendWithParams("run_script", undefined, { code: "1" }, "target").catch(() => {});
    const { requestId: id } = await received;
    if (queued) {
      fresh.send(
        JSON.stringify({ type: "relay-progress", jobId: id, progress: { queuePosition: 2 } })
      );
      await until(() => bridge.jobs.get(id)!.state === "queued");
    }
    (bridge as any).pending.get(id).ws = { readyState: WebSocket.CLOSING };
    return { fresh, id, bridge };
  }

  const helloAt = (id: string, queuePosition: number) =>
    JSON.stringify({
      type: "relay-hello",
      running: [{ requestId: id, type: "run_script", startedAt: Date.now(), queuePosition }],
    });

  test("a replacement socket's hello starts a job still pending on the old one, and restarts its ceiling", async () => {
    const { fresh, id, bridge } = await pendingOnOldSocket(true);
    const realSetTimeout = globalThis.setTimeout;
    const ceilings: number[] = [];
    const spy = spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: () => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      if (ms !== undefined && ms > 60_000) {
        ceilings.push(ms);
        return 7 as unknown as ReturnType<typeof setTimeout>;
      }
      return (realSetTimeout as any)(handler, ms, ...rest);
    }) as typeof setTimeout);
    try {
      fresh.send(helloAt(id, 0));
      await until(() => bridge.jobs.get(id)!.state !== "queued");
      const job = bridge.jobs.get(id)!;
      expect(job.state).toBe("running");
      expect(job.ranFrom).toBeDefined();
      expect(job.progress?.queuePosition).toBeUndefined();
      // Moved off the closing socket, onto the replacement's server side.
      expect((bridge as any).pending.get(id).ws.readyState).toBe(WebSocket.OPEN);
      // Its 15 minutes now count from the start the hello reported.
      expect(ceilings.some((ms) => ms > HARD_CEILING_MS - 60_000 && ms <= HARD_CEILING_MS)).toBe(
        true
      );
    } finally {
      spy.mockRestore();
    }
  });

  test("a replacement socket's hello puts a running job still pending on the old one back in line", async () => {
    const { fresh, id, bridge } = await pendingOnOldSocket(false);
    fresh.send(helloAt(id, 3));
    await until(() => bridge.jobs.get(id)!.state === "queued");
    expect(bridge.jobs.get(id)!.progress?.queuePosition).toBe(3);
    expect((bridge as any).pending.get(id).ws.readyState).toBe(WebSocket.OPEN);
  });

  test("a flushed answer from the file's new socket settles a job still pending on the old one", async () => {
    const fresh = await connect("target");
    const received = frameOf(fresh);
    const bridge = leader.getBridge();
    const result = bridge.sendWithParams("run_script", undefined, { code: "1" }, "target");
    const { requestId: id } = await received;
    // As if the request went out on an older socket of this file whose close isn't seen yet.
    (bridge as any).pending.get(id).ws = { readyState: WebSocket.CLOSING };
    fresh.send(answer(id, { data: "from the new socket" }));
    expect((await result).data).toBe("from the new socket");
  });

  test("the waiting caller's disconnect error names the job", async () => {
    const target = await connect("target");
    const received = frameOf(target);
    const caught = leader
      .getBridge()
      .sendWithParams("run_script", undefined, { code: "1" }, "target")
      .catch((err: Error) => err);
    const request = await received;
    target.close();
    const err = (await caught) as Error;
    expect(err.message).toContain("Plugin disconnected");
    expect(err.message).toEndWith(
      `(job ${request.requestId}; call get_job: it may still finish if the plugin reconnects)`
    );
  });

  test("a lost job's entry is dropped after five minutes", async () => {
    await withManualTimers(
      async (fire) => {
        const { target, id } = await startJob();
        await closeAndWaitLost(target, id);
        expect(lostOf().has(id)).toBe(true);
        fire(LOST_PENDING_RETENTION_MS);
        expect(lostOf().has(id)).toBe(false);
        const next = await connect("target");
        next.send(answer(id, { data: "too late" }));
        await settled();
        expect(leader.getBridge().jobs.get(id)!.state).toBe("lost");
      },
      [LOST_PENDING_RETENTION_MS]
    );
  });
});
