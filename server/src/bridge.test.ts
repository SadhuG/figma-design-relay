import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { Leader } from "./leader.js";
import { Node } from "./node.js";
import { EventEmitter } from "node:events";
import {
  Bridge,
  CANCEL_BUSY_MESSAGE,
  CANCEL_TIMEOUT_MS,
  CANCELLED_OVERLAPPED_MESSAGE,
  CANCELLED_RELEASED_MESSAGE,
  DEPARTED_TTL_MS,
  DepartedFiles,
  LOST_PENDING_RETENTION_MS,
  LOCAL_TOOLS,
  MAX_DEPARTED,
  MAX_FIRST_SEEN,
  MAX_REKEYED_RUNS,
  RELAUNCHED_REASON,
  REQUEST_TIMEOUT_MS,
  connectionDecision,
  isWindowKey,
  matchFile,
  relaunchCandidates,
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
import { CallHistory } from "./history.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchAcrossFiles } from "./search/index.js";
import net from "node:net";
import { WebSocket } from "ws";
import type { BridgeRequest, BridgeResponse } from "./types.js";
import { VERSION } from "./version.js";
import { RUN_SCRIPT_FONTS } from "./types.js";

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
    socket.on("error", reject);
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

describe("newer parameters are checked against the socket that would get them", () => {
  const connectVersion = async (fileKey: string, version?: string) => {
    const socket = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=${fileKey}${version ? `&pluginVersion=${version}` : ""}`
    );
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const seen: unknown[] = [];
    socket.on("message", (raw) => {
      const request = JSON.parse(raw.toString());
      seen.push(request);
      socket.send(JSON.stringify({ ...request, data: { ok: true } }));
    });
    return seen;
  };

  test.each([
    ["create_image", { targetNodeId: "1:2", imageBase64: "AA==" }],
    ["create_image", { imageHash: "h1" }],
    ["run_script", { code: "1", use: ["slug"] }],
    ["import_html_layers", { layers: { type: "FRAME", relayImages: { i0: "AA==" } } }],
  ])("%s %j is refused before dispatch by a plugin older than 0.15.0", async (tool, params) => {
    const seen = await connectVersion("old", "0.14.0");
    const err = await leader
      .getBridge()
      .sendWithParams(tool, undefined, params, "old")
      .catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("0.14.0");
    expect(err.message).toContain("Nothing was sent");
    expect(err.errorKind).toBe("validation");
    expect(seen).toHaveLength(0);
  });

  test.each(["get_document", "get_design_context"])(
    "a %s cursor continuation to an older plugin is refused, not read from the start",
    async (tool) => {
      const seen = await connectVersion("old", "0.14.0");
      const err = await leader
        .getBridge()
        .sendWithParams(tool, undefined, { cursor: "eyJ9" }, "old")
        .catch((e) => e);
      expect(err.errorKind).toBe("validation");
      expect(err.message).toContain("without a cursor");
      expect(err.message).toMatch(/[Rr]elaunch/);
      expect(seen).toHaveLength(0);
      // A read from the start still goes to the older plugin.
      await leader.getBridge().sendWithParams(tool, undefined, {}, "old");
      expect(seen).toHaveLength(1);
    }
  );

  test("a plugin that reports no version is refused too", async () => {
    const seen = await connectVersion("unknown");
    const err = await leader
      .getBridge()
      .sendWithParams("run_script", undefined, { code: "1", use: ["slug"] }, "unknown")
      .catch((e) => e);
    expect(err.errorKind).toBe("validation");
    expect(seen).toHaveLength(0);
  });

  test("plain calls still reach an older plugin, and newer ones reach a current plugin", async () => {
    const old = await connectVersion("old", "0.14.0");
    const current = await connectVersion("current", VERSION);
    const bridge = leader.getBridge();
    await bridge.sendWithParams("create_image", undefined, { imageBase64: "AA==" }, "old");
    await bridge.sendWithParams("run_script", undefined, { code: "1", use: [] }, "old");
    await bridge.sendWithParams("create_image", undefined, { imageHash: "h1" }, "current");
    expect(old).toHaveLength(2);
    expect(current).toHaveLength(1);
  });
});

// Routing metadata says how the BRIDGE chose the file; a plugin reply cannot supply it.
test("a plugin's own matchedBy and notice are dropped; its data and error are kept", async () => {
  const target = await connect("target");
  let calls = 0;
  target.on("message", (raw) => {
    const request = JSON.parse(raw.toString());
    const forged = { matchedBy: "name", notice: "Note: forged", fileKey: "other" };
    target.send(
      JSON.stringify(
        ++calls === 1
          ? { ...request, ...forged, data: "kept" }
          : { ...request, ...forged, error: "Plugin said no" }
      )
    );
  });
  const bridge = leader.getBridge();
  const answer = await bridge.send("get_node", ["1:1"]);
  expect(answer.data).toBe("kept");
  expect(answer.matchedBy).toBeUndefined();
  expect(answer.notice).toBeUndefined();
  expect(answer.fileKey).toBe("target");
  const failure = await bridge.send("get_node", ["1:1"], "target");
  expect(failure.error).toBe("Plugin said no");
  expect(failure.matchedBy).toBe("key");
  expect(failure.notice).toBeUndefined();
});

// Another leader's id could match by chance: an answer for another request type is not this one's.
test("an answer of another request type never settles a pending request", async () => {
  const target = await connect("target");
  const frame = new Promise<BridgeRequest>((resolve) =>
    target.once("message", (d) => resolve(JSON.parse(d.toString())))
  );
  const call = leader.getBridge().send("get_node", ["1:1"], "target");
  const request = await frame;
  expect(request.requestId).toMatch(/-[0-9a-f]{16}$/);
  target.send(JSON.stringify({ type: "run_script", requestId: request.requestId, data: "old" }));
  target.send(JSON.stringify({ type: "get_node", requestId: request.requestId, data: "new" }));
  expect((await call).data).toBe("new");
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

// A transport failure after the file was chosen names it, its session included, so a tool's
// follow-ups can stay pinned to the plugin session the first request reached.
test("a transport rejection carries the chosen file's plugin session", async () => {
  const socket = new WebSocket(
    `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=target&fileName=T&session=s1`
  );
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.on("error", reject);
  });
  socket.once("message", () => setTimeout(() => socket.close(), 0));
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  const err = await leader
    .getBridge()
    .send("get_node", ["1:1"], "target")
    .catch((e: Error) => e);
  expect(err).toMatchObject({ fileKey: "target", fileName: "T", session: "s1" });
  await closed;
});

// A failed request still says which file it reached, so a tool can pin its next one there.
// Code Connect's filter needs the same departure record the bridge refuses with, on a leader
// and through a follower.
test("the bridge's known departures reach a follower through list_files", async () => {
  const gone = await connect("unsaved-mfx2k8q1-a1b2c3d4");
  await connect("still-open");
  gone.close();
  const bridge = leader.getBridge();
  for (let i = 0; i < 200 && bridge.listConnectedFiles().length > 1; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(bridge.departedKeys()).toEqual(["unsaved-mfx2k8q1-a1b2c3d4"]);
  const follower = new Follower(`http://127.0.0.1:${leader.address()!.port}`);
  const listed = await follower.listFiles();
  expect(listed.departedKeys).toEqual(["unsaved-mfx2k8q1-a1b2c3d4"]);
  expect(listed.files.map((file) => file.fileKey)).toEqual(["still-open"]);
});

describe("a failure names the file it reached", () => {
  test("a disconnect mid-request carries the file on the error", async () => {
    const target = await connect("target");
    target.once("message", () => setTimeout(() => target.close(), 0));
    const closed = new Promise<void>((resolve) => target.once("close", () => resolve()));
    const err = await leader
      .getBridge()
      .send("get_node", ["1:1"], "target")
      .catch((e: Error) => e);
    expect(err).toMatchObject({ fileKey: "target", fileName: "Unknown" });
    await closed;
  });

  test("a plugin error through a follower carries the file", async () => {
    const target = await connect("target");
    target.once("message", (raw) => {
      const request = JSON.parse(raw.toString());
      target.send(JSON.stringify({ ...request, error: "Component not found" }));
    });
    const follower = new Follower(`http://127.0.0.1:${leader.address()!.port}`);
    const err = await follower.send("get_node", ["1:1"], "target").catch((e: Error) => e);
    expect((err as Error).message).toBe("Component not found");
    expect(err).toMatchObject({ fileKey: "target", fileName: "Unknown" });
  });

  test("a disconnect through a follower carries the file", async () => {
    const target = await connect("target");
    target.once("message", () => setTimeout(() => target.close(), 0));
    const closed = new Promise<void>((resolve) => target.once("close", () => resolve()));
    const follower = new Follower(`http://127.0.0.1:${leader.address()!.port}`);
    const err = await follower.send("get_node", ["1:1"], "target").catch((e: Error) => e);
    expect((err as Error).message).toContain("Plugin disconnected");
    expect(err).toMatchObject({ fileKey: "target" });
    await closed;
  });

  test("a request that never found a file names none", async () => {
    const err = await leader
      .getBridge()
      .send("get_node", ["1:1"], "missing")
      .catch((e: Error) => e);
    expect((err as { fileKey?: string }).fileKey).toBeUndefined();
  });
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

test("a job the plugin's queue released is not the file's running one, but keeps its record", async () => {
  const target = await connect("target");
  const bridge = leader.getBridge();
  const sent: string[] = [];
  target.on("message", (d) => {
    const f = JSON.parse(d.toString());
    if (f.type === "run_script") sent.push(f.requestId);
  });
  const jobsOf = () => bridge.describeConnections().find((f) => f.fileKey === "target")!.jobs;
  const wait = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
    expect(check()).toBe(true);
  };
  const progress = (jobId: string, p: object) =>
    target.send(JSON.stringify({ type: "relay-progress", jobId, progress: p }));
  bridge.sendWithParams("run_script", undefined, { code: "1" }, "target").catch(() => {});
  bridge.sendWithParams("run_script", undefined, { code: "2" }, "target").catch(() => {});
  await wait(() => sent.length === 2);
  const [hung, next] = sent;
  progress(next, { queuePosition: 1 });
  await wait(() => jobsOf().queued === 1);
  expect(jobsOf().running?.jobId).toBe(hung);
  progress(hung, { released: true });
  progress(next, { queuePosition: 0 });
  await wait(() => jobsOf().queued === 0);
  expect(jobsOf().running?.jobId).toBe(next);
  // Not progress, and the job stays live for its late answer.
  expect(bridge.jobs.get(hung)!.state).toBe("running");
  expect(bridge.jobs.get(hung)!.lastProgressAt).toBeUndefined();
  expect(bridge.jobs.get(hung)!.progress).toBeUndefined();
  target.send(JSON.stringify({ type: "run_script", requestId: next, data: { ok: true } }));
  await wait(() => bridge.jobs.get(next)!.state === "done");
  expect(jobsOf()).toEqual({ queued: 0 });
  target.send(JSON.stringify({ type: "run_script", requestId: hung, data: { ok: true } }));
  await wait(() => bridge.jobs.get(hung)!.state === "done");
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
    // The leader names the file that answered, so a follower can label and pin by it. This
    // socket sent no session (an older plugin), so the session is the leader's own token.
    expect(await res.json()).toEqual({
      data: "ok",
      fileKey: "target",
      fileName: "Unknown",
      matchedBy: "key",
      session: expect.stringMatching(/^conn-/),
    });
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
    expect((await res.json()).data).toBe("ok");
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
    expect((await res.json()).data).toBe("ok");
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
        socket.on("error", reject);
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
      socket.on("error", reject);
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

  // Holds for every plugin, queue or not: the edit is ended first, then looked for in its file.
  test("an edit that timed out is ended, then looked for in its own file; a read is not", () => {
    const edit = timeoutMessage("create_image", "req-1");
    expect(edit).toContain("make sure it has ended");
    expect(edit).toContain("not a copy");
    expect(edit).toContain("retry only if it is missing");
    expect(timeoutMessage("get_node", "req-1")).not.toContain("make sure it has ended");
  });

  /** A run_script sent to the leader's /rpc as a follower would, answered at the wait limit. */
  async function rpcScriptAtLimit(extra: Record<string, unknown>) {
    const target = await connect("target");
    // Never answered: only the wait limit ends the call.
    const frame = new Promise<BridgeRequest>((resolve) =>
      target.once("message", (data) => resolve(JSON.parse(data.toString())))
    );
    let result!: { requestId: string; answer: { data?: any; error?: string } };
    await withManualTimers(async (fire) => {
      const sent = fetch(`http://127.0.0.1:${leader.address()!.port}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tool: "run_script",
          params: { code: "1" },
          fileKey: "target",
          ...extra,
        }),
      });
      const { requestId } = await frame;
      fire(WAIT_LIMIT_MS);
      result = { requestId, answer: (await (await sent).json()) as { data?: any; error?: string } };
    });
    return result;
  }

  test("a follower without job tools gets an error it can act on, never `running`", async () => {
    const { requestId, answer } = await rpcScriptAtLimit({});
    expect(answer.data).toBeUndefined();
    expect(answer.error).toContain(requestId);
    expect(answer.error).toContain("older");
    expect(answer.error).toContain("Do not re-run");
  });

  // The disconnect error and the plugin's queue refusal both name get_job.
  test("a follower without job tools hears of the restart beside any mention of get_job", async () => {
    const target = await connect("target");
    const url = `http://127.0.0.1:${leader.address()!.port}/rpc`;
    const call = async (tool: string, params: unknown, extra: Record<string, unknown> = {}) => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tool, params, fileKey: "target", ...extra }),
      });
      return ((await res.json()) as { error: string }).error;
    };
    const refuse = (error: string) =>
      target.once("message", (raw) => {
        const { type, requestId } = JSON.parse(raw.toString());
        target.send(JSON.stringify({ type, requestId, error }));
      });
    const refusal = "Not run: it waited. Retry once that job finishes (get_job).";
    refuse(refusal);
    const old = await call("create_frame", { name: "a" });
    expect(old).toContain(refusal);
    expect(old).toContain("restart this AI tool");
    refuse(refusal);
    expect(await call("create_frame", { name: "a" }, { jobs: true })).toBe(refusal);
    refuse("boom");
    expect(await call("create_frame", { name: "a" })).toBe("boom");
    target.once("message", () => target.close());
    const dropped = await call("run_script", { code: "1" });
    expect(dropped).toContain("call get_job");
    expect(dropped).toContain("restart this AI tool");
  });

  test("a follower with job tools gets `running`", async () => {
    const { requestId, answer } = await rpcScriptAtLimit({ jobs: true });
    expect(answer.data).toMatchObject({ state: "running", jobId: requestId });
  });

  // A lowered limit suits the relay's own caller; an older follower can't come back for the rest.
  test("a lowered wait limit does not shorten an older follower's call", async () => {
    const target = await connect("target");
    const bridge = leader.getBridge() as any;
    const limit = bridge.waitLimitMs;
    bridge.waitLimitMs = 10_000;
    try {
      const frame = nextRequest(target);
      const done = bridge.sendWithParams(
        "run_script",
        undefined,
        { code: "1" },
        "target",
        undefined,
        { kind: "local" },
        { noJobTools: true }
      );
      expect((await frame).waitBudgetMs).toBe(WAIT_LIMIT_MS);
      await done;
    } finally {
      bridge.waitLimitMs = limit;
    }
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
      { timeoutMs: 10_000 }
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
      { timeoutMs: 10_000 }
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
  async function connectNamed(
    fileKey: string,
    fileName: string,
    editorType?: string
  ): Promise<WebSocket> {
    const editor = editorType ? `&editorType=${editorType}` : "";
    const socket = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=${fileKey}&fileName=${encodeURIComponent(fileName)}${editor}`
    );
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.on("error", reject);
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
    expect(matchFile(files, "k2")).toEqual({ file: files[1], by: "key" });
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
    expect(matchFile(relay, "relay-abc-123")).toEqual({ file: relay[0], by: "key" });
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

  test("a routing notice keeps a plugin answer's structured code", async () => {
    const only = await connectNamed("only", "Solo File");
    only.once("message", (raw) => {
      const request = JSON.parse(raw.toString());
      only.send(
        JSON.stringify({ ...request, error: "image-missing: gone", code: "image-missing" })
      );
    });
    const resp = await leader.getBridge().send("get_node", ["1:1"], "Solo File");
    expect(resp.code).toBe("image-missing");
    expect(resp.error).toContain("Solo File");
  });

  test("a routing notice keeps the relay's error kind on a rejection", async () => {
    const only = await connectNamed("only", "Solo File");
    only.once("message", () => only.terminate());
    const err = await leader
      .getBridge()
      .send("get_node", ["1:1"], "Solo File")
      .catch((e) => e);
    expect(err.message).toContain("Solo File");
    expect(err.errorKind).toBe("not-connected");
  });

  test("an Unknown request type error from the plugin says to relaunch it", async () => {
    const old = await connectNamed("old", "Old Plugin");
    old.once("message", (raw) => {
      const request = JSON.parse(raw.toString());
      old.send(JSON.stringify({ ...request, error: "Unknown request type: check_layout" }));
    });
    const resp = await leader.getBridge().send("check_layout", [], "old");
    expect(resp.error).toBe(
      "Unknown request type: check_layout. This file's relay plugin is older than the relay server. Relaunch it in Figma; list_files shows its version."
    );
  });

  // A current plugin codes its errors, and the code decides; a reply with no code is from an
  // older plugin, which can only lack the types added since.
  test("the relaunch advice follows the plugin's error code, and old text only for new types", async () => {
    const old = await connectNamed("old", "Old Plugin");
    const answer = async (type: string, reply: Record<string, unknown>) => {
      old.once("message", (raw) => {
        const request = JSON.parse(raw.toString());
        old.send(JSON.stringify({ ...request, ...reply }));
      });
      return (await leader.getBridge().send(type, [], "old")).error;
    };
    const advice = "Relaunch it in Figma";
    // A script that throws the refusal's words is a tool error.
    expect(
      await answer("run_script", { error: "Unknown request type: run_script", code: "tool-error" })
    ).not.toContain(advice);
    expect(
      await answer("check_layout", {
        error: "Unknown request type: check_layout",
        code: "tool-error",
      })
    ).not.toContain(advice);
    // The dispatcher's coded refusal gets it, whatever the type.
    expect(
      await answer("future_tool", {
        error: "Unknown request type: future_tool",
        code: "unknown-request-type",
      })
    ).toContain(advice);
    // No code: only a type older plugins lack.
    expect(await answer("run_script", { error: "Unknown request type: run_script" })).not.toContain(
      advice
    );
    expect(await answer("list_fonts", { error: "Unknown request type: list_fonts" })).toContain(
      advice
    );
  });

  // Only the dispatcher's own refusal of this request's type means an older plugin.
  test("other errors that mention an unknown request type get no relaunch advice", async () => {
    const old = await connectNamed("old", "Old Plugin");
    for (const error of [
      'Could not load the font "Unknown request type" Regular.',
      "Unknown request type: some_other_tool",
      "Unknown request type: check_layoutX",
    ]) {
      old.once("message", (raw) => {
        const request = JSON.parse(raw.toString());
        old.send(JSON.stringify({ ...request, error }));
      });
      const resp = await leader.getBridge().send("check_layout", [], "old");
      expect(resp.error).toBe(error);
    }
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

  // An older leader's /rpc would pass cancel_job to a newer plugin, which acts on it.
  test("the job tools never reach an older leader's plugin", async () => {
    const reached: string[] = [];
    const old = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        const { pathname } = new URL(req.url);
        if (pathname !== "/rpc") return new Response("Not found", { status: 404 });
        reached.push(pathname);
        return Response.json({ data: { outcome: "cancelled" } });
      },
    });
    try {
      const follower = new Follower(`http://127.0.0.1:${old.port}`);
      for (const tool of ["get_job", "cancel_job"]) {
        const err = (await follower
          .sendWithParams(tool, undefined, { jobId: "x" })
          .catch((e: Error) => e)) as Error;
        expect(err.message).toContain("leader relay session is older");
        expect(err.message).toContain(`doesn't know ${tool}`);
      }
      expect(reached).toEqual([]);
    } finally {
      old.stop(true);
    }
  });

  /** Close a plugin socket and wait until the bridge has dropped its file. */
  async function disconnect(socket: WebSocket, fileKey: string): Promise<void> {
    socket.close();
    const bridge = leader.getBridge();
    for (let i = 0; i < 200; i++) {
      if (!bridge.listConnectedFiles().some((file) => file.fileKey === fileKey)) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`${fileKey} never disconnected`);
  }

  test("a disconnected file's key is refused, never sent to another file", async () => {
    const brand = await connectNamed("k-brand", "Brand Kit");
    await disconnect(brand, "k-brand");
    const website = await connectNamed("k-web", "Website");
    let received = false;
    website.on("message", () => {
      received = true;
    });
    const err = await leader
      .getBridge()
      .send("get_node", ["1:1"], "k-brand")
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toContain('"Brand Kit" (fileKey: k-brand) disconnected');
    expect(message).toContain("Relaunch the relay plugin in");
    expect(message).toContain('"Website" (fileKey: k-web)');
    expect(received).toBe(false);
  });

  // A later file with the same name and editor is probably the same file relaunched, but not
  // provably: a read may go there with a notice that says so; an edit never does.
  test("a read for a departed key goes to the likely relaunch, with a notice saying so", async () => {
    const before = await connectNamed("k-brand", "Brand Kit", "figma");
    await disconnect(before, "k-brand");
    const after = await connectNamed("k-brand-2", "Brand Kit", "figma");
    await connectNamed("k-web", "Website", "figma");
    answerOnce(after, { ok: true });
    const resp = await leader.getBridge().send("get_node", ["1:1"], "k-brand");
    expect(resp.data).toEqual({ ok: true });
    expect(resp.fileKey).toBe("k-brand-2");
    expect(resp.fileName).toBe("Brand Kit");
    expect(resp.notice).toContain("k-brand-2");
    expect(resp.notice).toContain("assumed to be the same file relaunched");
    expect(resp.notice).not.toContain("reconnected");
  });

  test("a same-named file that was open before the departure is not taken for its relaunch", async () => {
    const a = await connectNamed("k-a", "Untitled", "figma");
    const b = await connectNamed("k-b", "Untitled", "figma");
    await disconnect(a, "k-a");
    let received = false;
    b.on("message", () => {
      received = true;
    });
    const err = await leader
      .getBridge()
      .send("get_node", ["1:1"], "k-a")
      .catch((e: Error) => e);
    expect((err as Error).message).toContain('"Untitled" (fileKey: k-a) disconnected');
    expect(received).toBe(false);
  });

  test("an edit for a departed key is refused, listing the connected keys", async () => {
    const before = await connectNamed("k-brand", "Brand Kit", "figma");
    await disconnect(before, "k-brand");
    const after = await connectNamed("k-brand-2", "Brand Kit", "figma");
    let received = false;
    after.on("message", () => {
      received = true;
    });
    const err = await leader
      .getBridge()
      .sendWithParams("create_text", undefined, { text: "hi" }, "k-brand")
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toContain('"Brand Kit" (fileKey: k-brand) disconnected');
    expect(message).toContain('"Brand Kit" (fileKey: k-brand-2)');
    expect(message).toContain("pass the exact fileKey");
    expect(received).toBe(false);
  });

  // Forgiveness (a stale, expired or departed key, a name, the only open file) is for reads
  // alone. Anything that changes the file or the editor needs a key connected right now.
  describe("only reads are forgiven", () => {
    async function refusedWithout(socket: WebSocket, send: () => Promise<unknown>) {
      let received = false;
      socket.on("message", () => {
        received = true;
      });
      const err = await send().catch((e: Error) => e);
      expect(received).toBe(false);
      return (err as Error).message;
    }

    test("an expired unsaved key with one file open refuses create_frame", async () => {
      const only = await connectNamed("unsaved-2-2", "Brand Kit", "figma");
      const message = await refusedWithout(only, () =>
        leader.getBridge().sendWithParams("create_frame", undefined, {}, "unsaved-1-1")
      );
      expect(message).toContain('No file is connected with fileKey "unsaved-1-1"');
      expect(message).toContain('"Brand Kit" (fileKey: unsaved-2-2)');
      expect(message).toContain("pass the exact fileKey");
    });

    for (const type of ["set_selection", "scroll_and_zoom_into_view"]) {
      test(`${type} through a departed key is refused, even to a likely relaunch`, async () => {
        const before = await connectNamed("k-brand", "Brand Kit", "figma");
        await disconnect(before, "k-brand");
        const after = await connectNamed("k-brand-2", "Brand Kit", "figma");
        const message = await refusedWithout(after, () =>
          leader.getBridge().sendWithParams(type, ["1:1"], undefined, "k-brand")
        );
        expect(message).toContain('"Brand Kit" (fileKey: k-brand) disconnected');
      });
    }

    test("a file's name works for a read", async () => {
      const only = await connectNamed("k-solo", "Solo File", "figma");
      answerOnce(only, 1);
      const resp = await leader.getBridge().send("get_node", ["1:1"], "Solo File");
      expect(resp.fileKey).toBe("k-solo");
      expect(resp.notice).toContain("Solo File");
    });

    test("a file's name is refused for an edit", async () => {
      const only = await connectNamed("k-solo", "Solo File", "figma");
      const message = await refusedWithout(only, () =>
        leader.getBridge().sendWithParams("create_frame", undefined, {}, "Solo File")
      );
      expect(message).toContain('No file is connected with fileKey "Solo File"');
    });

    for (const fileKey of ["", "   "]) {
      test(`a blank fileKey (${JSON.stringify(fileKey)}) is refused, never read as omitted`, async () => {
        const only = await connectNamed("k-solo", "Solo File", "figma");
        const message = await refusedWithout(only, () =>
          leader.getBridge().sendWithParams("create_frame", undefined, {}, fileKey)
        );
        expect(message).toContain("fileKey is empty");
        expect(message).toContain("omit fileKey");
      });

      test(`a blank fileKey (${JSON.stringify(fileKey)}) through a follower is refused`, async () => {
        const only = await connectNamed("k-solo", "Solo File", "figma");
        const follower = new Follower(`http://127.0.0.1:${leader.address()!.port}`);
        const message = await refusedWithout(only, () =>
          follower.sendWithParams("create_frame", undefined, {}, fileKey)
        );
        expect(message).toContain("fileKey is empty");
      });
    }

    test("a blank fileKey sent straight to /rpc is refused before any file is chosen", async () => {
      const only = await connectNamed("k-solo", "Solo File", "figma");
      let received = false;
      only.on("message", () => {
        received = true;
      });
      const res = await fetch(`http://127.0.0.1:${leader.address()!.port}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tool: "create_frame", fileKey: " ", params: {} }),
      });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toContain("fileKey is empty");
      expect(received).toBe(false);
    });

    test("an edit with no fileKey and one file open still goes to that file", async () => {
      const only = await connectNamed("k-solo", "Solo File", "figma");
      answerOnce(only, { id: "9:9" });
      const resp = await leader.getBridge().sendWithParams("create_frame", undefined, {});
      expect(resp.fileKey).toBe("k-solo");
    });
  });

  test("a read for a departed key never goes to a same-named file in another editor", async () => {
    const design = await connectNamed("k-untitled", "Untitled", "figma");
    await disconnect(design, "k-untitled");
    const deck = await connectNamed("k-deck", "Untitled", "slides");
    let received = false;
    deck.on("message", () => {
      received = true;
    });
    const err = await leader
      .getBridge()
      .send("get_node", ["1:1"], "k-untitled")
      .catch((e: Error) => e);
    expect((err as Error).message).toContain('"Untitled" (fileKey: k-untitled) disconnected');
    expect(received).toBe(false);
  });

  // How the bridge found the file, so a caller knows whether its text was a key or a name.
  describe("the answer says how the file was found", () => {
    test("by key, by name and as the only open file", async () => {
      const only = await connectNamed("k-solo", "Solo File", "figma");
      only.on("message", (raw) => {
        const request = JSON.parse(raw.toString());
        only.send(JSON.stringify({ ...request, data: 1 }));
      });
      const bridge = leader.getBridge();
      expect((await bridge.send("get_node", ["1:1"], "k-solo")).matchedBy).toBe("key");
      expect((await bridge.send("get_node", ["1:1"], "solo file")).matchedBy).toBe("name");
      expect((await bridge.send("get_node", ["1:1"], "stale")).matchedBy).toBe("only-file");
    });

    test("as the likely relaunch of a departed file", async () => {
      const before = await connectNamed("k-brand", "Brand Kit", "figma");
      await disconnect(before, "k-brand");
      const after = await connectNamed("k-brand-2", "Brand Kit", "figma");
      answerOnce(after, 1);
      const resp = await leader.getBridge().send("get_node", ["1:1"], "k-brand");
      expect(resp.matchedBy).toBe("relaunch");
    });

    test("through a follower, on an answer and on a plugin error", async () => {
      const only = await connectNamed("k-solo", "Solo File", "figma");
      let calls = 0;
      only.on("message", (raw) => {
        const request = JSON.parse(raw.toString());
        only.send(
          JSON.stringify(++calls === 1 ? { ...request, data: 1 } : { ...request, error: "boom" })
        );
      });
      const follower = new Follower(`http://127.0.0.1:${leader.address()!.port}`);
      expect((await follower.send("get_node", ["1:1"], "Solo File")).matchedBy).toBe("name");
      const err = await follower.send("get_node", ["1:1"], "Solo File").catch((e: Error) => e);
      expect(err).toMatchObject({ fileKey: "k-solo", matchedBy: "name" });
    });
  });

  test("every answer names the file that gave it", async () => {
    const only = await connectNamed("only", "Solo File");
    answerOnce(only, 1);
    const resp = await leader.getBridge().send("get_node", ["1:1"], "stale-key");
    expect(resp.fileKey).toBe("only");
    expect(resp.fileName).toBe("Solo File");
    expect(resp.matchedBy).toBe("only-file");
  });

  test("an answer reached by the file's name says so, locally and over /rpc", async () => {
    const only = await connectNamed("relay-k", "MobileDesignSystemV2");
    answerOnce(only, 1);
    const local = await leader.getBridge().send("get_node", ["1:1"], "mobiledesignsystemv2");
    expect(local.matchedBy).toBe("name");
    answerOnce(only, 2);
    const follower = new Follower(`http://127.0.0.1:${leader.address()!.port}`);
    const remote = await follower.sendWithParams(
      "get_node",
      ["1:1"],
      undefined,
      "MobileDesignSystemV2"
    );
    expect(remote.matchedBy).toBe("name");
    answerOnce(only, 3);
    expect((await leader.getBridge().send("get_node", ["1:1"], "relay-k")).matchedBy).toBe("key");
  });

  test("through a follower: a disconnected file is refused and a relaunch is named", async () => {
    const before = await connectNamed("k-brand", "Brand Kit");
    await disconnect(before, "k-brand");
    const other = await connectNamed("k-web", "Website");
    const follower = new Follower(`http://127.0.0.1:${leader.address()!.port}`);
    const refused = await follower.send("get_node", ["1:1"], "k-brand").catch((e: Error) => e);
    expect((refused as Error).message).toContain('"Brand Kit" (fileKey: k-brand) disconnected');

    await disconnect(other, "k-web");
    const after = await connectNamed("k-brand-2", "Brand Kit");
    answerOnce(after, { ok: true });
    const resp = await follower.send("get_node", ["1:1"], "k-brand");
    expect(resp.data).toEqual({ ok: true });
    expect(resp.fileKey).toBe("k-brand-2");
    expect(resp.fileName).toBe("Brand Kit");
    expect(resp.notice).toContain("k-brand-2");
  });

  test("a same-named file that was already open is a different file, so it is refused", async () => {
    const other = await connectNamed("k-other", "Untitled");
    answerOnce(other, "wrong file");
    // Opened before k-first even connected, so long before it left.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const first = await connectNamed("k-first", "Untitled");
    await disconnect(first, "k-first");
    const err = await leader
      .getBridge()
      .send("get_node", ["1:1"], "k-first")
      .catch((e: Error) => e);
    expect((err as Error).message).toContain('"Untitled" (fileKey: k-first) disconnected');
  });

  // A relaunch opens after the file it replaces has closed. A same-named file that opened
  // while A was still open is a second file, whatever the clock says.
  test("a file that opened while the departed one was still open is not its relaunch", async () => {
    const a = await connectNamed("k-a", "Untitled", "figma");
    const b = await connectNamed("k-b", "Untitled", "figma");
    let received = false;
    b.on("message", () => {
      received = true;
    });
    await disconnect(a, "k-a");
    const err = await leader
      .getBridge()
      .send("get_node", ["1:1"], "k-a")
      .catch((e: Error) => e);
    expect((err as Error).message).toContain('"Untitled" (fileKey: k-a) disconnected');
    expect(received).toBe(false);
  });

  // B was open before A left. Reconnecting under its own key does not make B new: it keeps
  // its first connection's place in the order, so it never becomes A's "relaunch".
  describe("a file keeps its first connection's place when it reconnects", () => {
    async function refusedForA(b: WebSocket): Promise<void> {
      let received = false;
      b.on("message", () => {
        received = true;
      });
      const err = await leader
        .getBridge()
        .send("get_node", ["1:1"], "k-a")
        .catch((e: Error) => e);
      expect((err as Error).message).toContain('"Untitled" (fileKey: k-a) disconnected');
      expect(received).toBe(false);
    }

    test("after its socket is replaced", async () => {
      const a = await connectNamed("k-a", "Untitled", "figma");
      await connectNamed("k-b", "Untitled", "figma");
      await disconnect(a, "k-a");
      const again = await connectNamed("k-b", "Untitled", "figma");
      await refusedForA(again);
    });

    test("after it disconnects and reconnects", async () => {
      const a = await connectNamed("k-a", "Untitled", "figma");
      const b = await connectNamed("k-b", "Untitled", "figma");
      await disconnect(a, "k-a");
      await disconnect(b, "k-b");
      const again = await connectNamed("k-b", "Untitled", "figma");
      await refusedForA(again);
    });
  });

  test("a reconnect under the same key forgets the disconnect", async () => {
    const first = await connectNamed("k-brand", "Brand Kit");
    await disconnect(first, "k-brand");
    const again = await connectNamed("k-brand", "Brand Kit");
    answerOnce(again, 1);
    const resp = await leader.getBridge().send("get_node", ["1:1"], "k-brand");
    expect(resp.notice).toBeUndefined();
  });

  // A tool's follow-up requests name the file that answered its first one, exactly: a
  // forgiving lookup there could hand them to another file and mix two files in one answer.
  describe("exact routing", () => {
    test("an unknown key is refused, not sent to the only open file", async () => {
      const only = await connectNamed("only", "Solo File");
      let received = false;
      only.on("message", () => {
        received = true;
      });
      const err = await leader
        .getBridge()
        .sendWithParams("get_screenshot", ["1:1"], undefined, "gone", undefined, undefined, {
          exact: true,
        })
        .catch((e: Error) => e);
      expect((err as Error).message).toContain('fileKey "gone" is no longer connected');
      expect((err as Error).message).toContain('"Solo File" (fileKey: only)');
      expect(received).toBe(false);
    });

    test("a disconnected key is refused even when the same file relaunched", async () => {
      const before = await connectNamed("k-brand", "Brand Kit");
      await disconnect(before, "k-brand");
      await connectNamed("k-brand-2", "Brand Kit");
      const err = await leader
        .getBridge()
        .sendWithParams("get_screenshot", ["1:1"], undefined, "k-brand", undefined, undefined, {
          exact: true,
        })
        .catch((e: Error) => e);
      expect((err as Error).message).toContain('"Brand Kit" (fileKey: k-brand)');
      expect((err as Error).message).toContain("no longer connected");
    });

    test("a connected key is answered as usual", async () => {
      const only = await connectNamed("only", "Solo File");
      answerOnce(only, 1);
      const resp = await leader
        .getBridge()
        .sendWithParams("get_node", ["1:1"], undefined, "only", undefined, undefined, {
          exact: true,
        });
      expect(resp.data).toBe(1);
    });

    test("over /rpc, a follower's exact request is refused the same way", async () => {
      const only = await connectNamed("only", "Solo File");
      let received = false;
      only.on("message", () => {
        received = true;
      });
      const follower = new Follower(`http://127.0.0.1:${leader.address()!.port}`);
      const err = await follower
        .sendWithParams("get_node", ["1:1"], undefined, "gone", undefined, { exact: true })
        .catch((e: Error) => e);
      expect((err as Error).message).toContain('fileKey "gone" is no longer connected');
      expect(received).toBe(false);
    });

    /** A plugin with a session id, answering every request with `data` (or `error`). */
    async function plugin(fileKey: string, session: string, answer: Record<string, unknown>) {
      const socket = new WebSocket(
        `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=${fileKey}&fileName=Kit&session=${session}&durable=1`
      );
      sockets.push(socket);
      const seen: string[] = [];
      socket.on("message", (raw) => {
        const request = JSON.parse(raw.toString());
        if (!request.requestId) return;
        seen.push(request.type);
        socket.send(JSON.stringify({ ...request, ...answer }));
      });
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.on("error", reject);
      });
      return { socket, seen };
    }

    test("an answer, and an error, name the plugin session that gave it", async () => {
      await plugin("relay-k", "s1", { data: 1 });
      const bridge = leader.getBridge();
      expect((await bridge.send("get_node", ["1:1"], "relay-k")).session).toBe("s1");
      const err = await bridge
        .sendWithParams("get_node", ["1:1"], undefined, "relay-k", undefined, undefined, {
          exact: true,
          session: "s-other",
        })
        .catch((e: Error) => e);
      expect((err as Error).message).toContain("another plugin session");
    });

    test("a follow-up is refused when another session took the key after the first answered", async () => {
      const original = await plugin("relay-k", "s1", { data: "original" });
      const bridge = leader.getBridge();
      const first = await bridge.send("get_node", ["1:1"], "relay-k");
      expect(first.session).toBe("s1");
      await disconnect(original.socket, "relay-k");
      // A same-named copy holding the same stored id connects under the key.
      const copy = await plugin("relay-k", "s2", { data: "copy" });
      const err = await bridge
        .sendWithParams("get_screenshot", ["1:1"], undefined, "relay-k", undefined, undefined, {
          exact: true,
          session: first.session,
        })
        .catch((e: Error) => e);
      expect((err as Error).message).toContain("another plugin session");
      expect((err as Error).message).toContain("relay-k");
      expect(copy.seen).toEqual([]);
    });

    test("over /rpc, the session rides back on answers and errors and pins the follow-up", async () => {
      const original = await plugin("relay-k", "s1", { error: "Node not found" });
      const follower = new Follower(`http://127.0.0.1:${leader.address()!.port}`);
      const failed = await follower
        .sendWithParams("get_node", ["1:1"], undefined, "relay-k")
        .catch((e: Error) => e);
      expect((failed as Error & { session?: string }).session).toBe("s1");
      await disconnect(original.socket, "relay-k");
      const copy = await plugin("relay-k", "s2", { data: "copy" });
      const ok = await follower.sendWithParams("get_node", ["1:1"], undefined, "relay-k");
      expect(ok.session).toBe("s2");
      const err = await follower
        .sendWithParams("get_node", ["1:1"], undefined, "relay-k", undefined, {
          exact: true,
          session: "s1",
        })
        .catch((e: Error) => e);
      expect((err as Error).message).toContain("another plugin session");
      expect(copy.seen).toEqual(["get_node"]);
    });

    // The path search's fan-out, save_screenshots and the Code Connect loop take in a follower.
    test("a follower Node carries exact to the leader", async () => {
      const only = await connectNamed("only", "Solo File");
      let received = false;
      only.on("message", () => {
        received = true;
      });
      const node = new Node(leader.address()!.port);
      const err = await node
        .sendWithParams("search_design_system", undefined, { query: "b" }, "gone", {
          exact: true,
        })
        .catch((e: Error) => e);
      expect((err as Error).message).toContain('fileKey "gone" is no longer connected');
      expect(received).toBe(false);
    });

    // Exact means "this file, by key". With no key there is nothing to be exact about, and the
    // sole-file default would be a guess, so it is refused.
    test("exact with no fileKey is refused, not sent to the only open file", async () => {
      const only = await connectNamed("only", "Solo File");
      let received = false;
      only.on("message", () => {
        received = true;
      });
      const err = await leader
        .getBridge()
        .sendWithParams("get_screenshot", ["1:1"], undefined, undefined, undefined, undefined, {
          exact: true,
        })
        .catch((e: Error) => e);
      expect((err as Error).message).toContain("Exact routing needs a fileKey");
      expect(received).toBe(false);
    });

    test("over /rpc, exact with no fileKey is refused the same way", async () => {
      const only = await connectNamed("only", "Solo File");
      let received = false;
      only.on("message", () => {
        received = true;
      });
      const follower = new Follower(`http://127.0.0.1:${leader.address()!.port}`);
      const err = await follower
        .sendWithParams("get_node", ["1:1"], undefined, undefined, undefined, { exact: true })
        .catch((e: Error) => e);
      expect((err as Error).message).toContain("Exact routing needs a fileKey");
      expect(received).toBe(false);
    });

    test("without exact, no fileKey still uses the only open file", async () => {
      const only = await connectNamed("only", "Solo File");
      answerOnce(only, 1);
      const resp = await leader.getBridge().send("get_node", ["1:1"]);
      expect(resp.fileKey).toBe("only");
    });

    test("over /rpc, the exact flag never reaches the plugin", async () => {
      const only = await connectNamed("only", "Solo File");
      const received = nextRequest(only);
      const follower = new Follower(`http://127.0.0.1:${leader.address()!.port}`);
      await follower.sendWithParams("get_node", ["1:1"], undefined, "only", undefined, {
        exact: true,
      });
      const request = await received;
      expect(JSON.stringify(request)).not.toContain("exact");
    });
  });

  test("an explicit key with no file connected says what to do", async () => {
    const err = await leader
      .getBridge()
      .send("get_node", ["1:1"], "k-any")
      .catch((e: Error) => e);
    expect((err as Error).message).toContain("No files are currently connected");
    expect((err as Error).message).toContain("Open the relay plugin in the target file and retry");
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

// Pruning only on connect would leave the cache above its cap after a burst of files closes,
// since none was eligible while all were connected.
test(`the first-connection cache returns to ${MAX_FIRST_SEEN} keys once files disconnect`, () => {
  const bridge = new Bridge();
  const sockets: EventEmitter[] = [];
  try {
    for (let i = 0; i < MAX_FIRST_SEEN + 2; i++) {
      const ws = Object.assign(new EventEmitter(), {
        readyState: 1,
        send() {},
        ping() {},
        terminate() {},
        close() {},
      });
      sockets.push(ws);
      (bridge as any).handleConnection(ws, `k-${i}`, `File ${i}`, "figma", false);
    }
    const cache = (bridge as any).firstSeen as Map<string, number>;
    expect(cache.size).toBe(MAX_FIRST_SEEN + 2);
    for (const ws of sockets) ws.emit("close");
    expect(cache.size).toBe(MAX_FIRST_SEEN);
  } finally {
    bridge.close();
  }
});

// Once a key's first-connection place has been evicted, a reconnect under that key looks new.
// The relaunch guess can then no longer tell an old file from a relaunch, so it declines.
test("after eviction, a departed key is not routed to a same-named file by relaunch", async () => {
  const bridge = new Bridge(undefined, undefined, undefined, 2);
  const sent: string[] = [];
  const open = (fileKey: string, fileName: string) => {
    const ws = Object.assign(new EventEmitter(), {
      readyState: 1,
      ping() {},
      terminate() {},
      close() {},
      send(data: string, cb?: (err?: Error) => void) {
        sent.push(fileKey);
        const request = JSON.parse(data);
        cb?.();
        ws.emit("message", Buffer.from(JSON.stringify({ ...request, data: "answered" })));
      },
    });
    (bridge as any).handleConnection(ws, fileKey, fileName, "figma", false);
    return ws;
  };
  try {
    const a = open("k-a", "Untitled");
    const c = open("k-c", "Untitled"); // open while A is still open: not A's relaunch
    a.emit("close");
    c.emit("close");
    // Two other files push the closed keys' places out of the small cache.
    open("k-x", "Other X");
    open("k-y", "Other Y");
    open("k-c", "Untitled"); // C again, now looking new
    const err = await bridge.send("get_node", ["1:1"], "k-a").catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('"Untitled" (fileKey: k-a) disconnected');
    expect(sent).toEqual([]);
  } finally {
    bridge.close();
  }
});

// The eviction log is bounded. Records it drops under unrelated churn are unknown, so the
// earliest dropped one bounds what is uncertain: a candidate first seen after it stays declined.
for (const cap of [2, 1024]) {
  test(`after the eviction log rolls over (cap ${cap}), the departed key is still refused`, async () => {
    const bridge = new Bridge(undefined, undefined, undefined, cap);
    const sent: string[] = [];
    const open = (fileKey: string, fileName: string) => {
      const ws = Object.assign(new EventEmitter(), {
        readyState: 1,
        ping() {},
        terminate() {},
        close() {},
        send(data: string, cb?: (err?: Error) => void) {
          sent.push(fileKey);
          const request = JSON.parse(data);
          cb?.();
          ws.emit("message", Buffer.from(JSON.stringify({ ...request, data: "answered" })));
        },
      });
      (bridge as any).handleConnection(ws, fileKey, fileName, "figma", false);
      return ws;
    };
    const read = () => bridge.send("get_node", ["1:1"], "k-a").catch((e: Error) => e);
    try {
      const a = open("k-a", "Untitled");
      const c = open("k-c", "Untitled");
      a.emit("close");
      c.emit("close");
      for (let i = 0; i < cap; i++) open(`k-fill-${i}`, `Fill ${i}`);
      open("k-c", "Untitled"); // C again, looking new
      expect(await read()).toBeInstanceOf(Error);
      // Unrelated churn: three files open and close over and over, each time evicted again,
      // until every earlier record has left the log. Reusing three keys keeps k-a's departure
      // remembered (the departure memory holds 64 files).
      for (let i = 0; i < cap * 3 + 4; i++) {
        open(`k-churn-${i % 3}`, `Churn ${i % 3}`).emit("close");
      }
      const err = await read();
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain('"Untitled" (fileKey: k-a) disconnected');
      expect(sent).toEqual([]);
    } finally {
      bridge.close();
    }
  });
}

test("without eviction, a same-named file that opened after the departure is still a relaunch", async () => {
  const bridge = new Bridge(undefined, undefined, undefined, 8);
  const open = (fileKey: string, fileName: string) => {
    const ws = Object.assign(new EventEmitter(), {
      readyState: 1,
      ping() {},
      terminate() {},
      close() {},
      send(data: string, cb?: (err?: Error) => void) {
        const request = JSON.parse(data);
        cb?.();
        ws.emit("message", Buffer.from(JSON.stringify({ ...request, data: fileKey })));
      },
    });
    (bridge as any).handleConnection(ws, fileKey, fileName, "figma", false);
    return ws;
  };
  try {
    open("k-a", "Untitled").emit("close");
    open("k-a2", "Untitled");
    const resp = await bridge.send("get_node", ["1:1"], "k-a");
    expect(resp.data).toBe("k-a2");
    expect(resp.matchedBy).toBe("relaunch");
  } finally {
    bridge.close();
  }
});

describe("DepartedFiles", () => {
  test("remembers a disconnected file's name until it reconnects", () => {
    const departed = new DepartedFiles(() => 0);
    departed.remember("k1", "Brand Kit", 0);
    expect(departed.get("k1")).toEqual({ fileName: "Brand Kit", connectedAt: 0, at: 0 });
    departed.forget("k1");
    expect(departed.get("k1")).toBeUndefined();
  });

  test("forgets a file after an hour", () => {
    let now = 0;
    const departed = new DepartedFiles(() => now);
    departed.remember("k1", "Brand Kit");
    now = DEPARTED_TTL_MS;
    expect(departed.get("k1")).toBeDefined();
    now = DEPARTED_TTL_MS + 1;
    expect(departed.get("k1")).toBeUndefined();
  });

  test(`keeps only the last ${MAX_DEPARTED} files`, () => {
    const departed = new DepartedFiles(() => 0);
    for (let i = 0; i <= MAX_DEPARTED; i++) departed.remember(`k${i}`, `File ${i}`);
    expect(departed.size).toBe(MAX_DEPARTED);
    expect(departed.get("k0")).toBeUndefined();
    expect(departed.get(`k${MAX_DEPARTED}`)).toBeDefined();
  });

  test("keeps how the key was made", () => {
    const departed = new DepartedFiles(() => 0);
    departed.remember("relay-a-w1x2y", "Brand Kit", 5, { durable: false, keyReason: "duplicate" });
    expect(departed.get("relay-a-w1x2y")).toEqual({
      fileName: "Brand Kit",
      connectedAt: 5,
      at: 0,
      durable: false,
      keyReason: "duplicate",
    });
  });
});

describe("relaunchCandidates", () => {
  const gone = (fields: Partial<Parameters<typeof relaunchCandidates>[1]> = {}) => ({
    fileName: "Brand Kit",
    connectedAt: 10,
    at: 20,
    ...fields,
  });
  const file = (fileKey: string, connectedAt = 30, fileName = "Brand Kit") => ({
    fileKey,
    fileName,
    connectedAt,
  });

  test("a same-named file already open before the departure is not a relaunch", () => {
    // Connected after the departed file did (10), but before it left (20).
    expect(relaunchCandidates("k-1", gone(), [file("k-2", 15)])).toEqual([]);
  });

  test("on a timestamp tie, the event order decides", () => {
    const departed = { ...gone({ at: 20 }), departSeq: 7 };
    expect(relaunchCandidates("k-1", departed, [{ ...file("k-2", 20), connectSeq: 6 }])).toEqual(
      []
    );
    const after = { ...file("k-3", 20), connectSeq: 8 };
    expect(relaunchCandidates("k-1", departed, [after])).toEqual([after]);
  });

  test("a key of unknown make: one same-named file connected after it", () => {
    const later = file("k-2", 30);
    const earlier = file("k-0", 5);
    expect(relaunchCandidates("k-1", gone(), [earlier, later, file("x", 30, "Website")])).toEqual([
      later,
    ]);
  });

  test("a view-only file's session key keeps the same-name rule", () => {
    const later = file("relay-new-key", 30);
    expect(
      relaunchCandidates("relay-old-key", gone({ durable: false, keyReason: "readonly" }), [later])
    ).toEqual([later]);
  });

  test("a durable key is never answered by another document of the same name", () => {
    expect(
      relaunchCandidates("relay-a-1", gone({ durable: true }), [file("relay-b-2", 30)])
    ).toEqual([]);
  });

  test("a durable key is never answered by a -w key: a copy holding the same id gets one too", () => {
    const window = file("relay-a-1-wq7z0", 5);
    expect(
      relaunchCandidates("relay-a-1", gone({ durable: true }), [file("relay-b-2"), window])
    ).toEqual([]);
  });

  test("a -w key is never answered by its base key or by another -w key", () => {
    const original = file("relay-a-1", 1);
    const other = file("relay-a-1-wbbbb");
    const departed = gone({ durable: false, keyReason: "duplicate" });
    expect(relaunchCandidates("relay-a-1-waaaa", departed, [other, original])).toEqual([]);
    expect(relaunchCandidates("relay-a-1-waaaa", departed, [other])).toEqual([]);
    expect(relaunchCandidates("relay-a-1-waaaa", departed, [original])).toEqual([]);
  });

  // Round 6: a window key whose connection reported no durable/keyReason metadata was treated
  // as a key of unknown make and forgiven to a later same-named file. Its shape alone is enough.
  test("a window key with no recorded make is still exact-only", () => {
    const later = file("AbCdEfGhIjKlMnOpQrStUv", 30);
    for (const key of ["AbCdEfGhIjKlMnOpQrStUv-wq7z0", "relay-mhx2k3-ab12cd34-wab12-wcd34"]) {
      expect(relaunchCandidates(key, gone(), [later])).toEqual([]);
    }
  });

  test("a key of unknown make needs the same editor", () => {
    const design = { ...file("k-2", 30), editorType: "figma" as const };
    const board = { ...file("k-3", 30), editorType: "figjam" as const };
    expect(relaunchCandidates("k-1", gone({ editorType: "figma" }), [board, design])).toEqual([
      design,
    ]);
  });

  test("a renamed document is never a candidate", () => {
    expect(
      relaunchCandidates("relay-a-1", gone({ durable: true }), [
        file("relay-a-1-wq7z0", 30, "Renamed"),
      ])
    ).toEqual([]);
  });
});

describe("departed files with relay keys", () => {
  async function drop(socket: WebSocket, fileKey: string): Promise<void> {
    socket.close();
    const bridge = leader.getBridge();
    for (let i = 0; i < 200; i++) {
      if (!bridge.listConnectedFiles().some((file) => file.fileKey === fileKey)) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`${fileKey} never disconnected`);
  }
  function answerOnce(socket: WebSocket, data: unknown): void {
    socket.once("message", (raw) => {
      const request = JSON.parse(raw.toString());
      socket.send(JSON.stringify({ ...request, data }));
    });
  }

  test("a departed durable key is refused by name, not sent to a same-named document", async () => {
    const first = await connectWith("fileKey=relay-a-1&fileName=Kit&session=s1&durable=1");
    await drop(first, "relay-a-1");
    const copy = await connectWith("fileKey=relay-b-2&fileName=Kit&session=s2&durable=1");
    let received = false;
    copy.on("message", () => {
      received = true;
    });
    const err = await leader
      .getBridge()
      .send("get_node", ["1:1"], "relay-a-1")
      .catch((e: Error) => e);
    expect((err as Error).message).toContain('"Kit" (fileKey: relay-a-1) disconnected');
    expect((err as Error).message).toContain("Relaunch the relay plugin in");
    expect(received).toBe(false);
  });

  test("a departed durable key gets no read reroute, even to a same-named file in its editor", async () => {
    const first = await connectWith(
      "fileKey=relay-a-1&fileName=Kit&editorType=figma&session=s1&durable=1"
    );
    await drop(first, "relay-a-1");
    const later = await connectWith(
      "fileKey=relay-c-3&fileName=Kit&editorType=figma&session=s2&durable=1"
    );
    let received = false;
    later.on("message", () => {
      received = true;
    });
    const err = await leader
      .getBridge()
      .send("get_node", ["1:1"], "relay-a-1")
      .catch((e: Error) => e);
    expect((err as Error).message).toContain('"Kit" (fileKey: relay-a-1) disconnected');
    expect((err as Error).message).not.toContain("may be the same file relaunched");
    expect(received).toBe(false);
  });

  test("a view-only key sends a read to its likely relaunch, but never an edit", async () => {
    const first = await connectWith(
      "fileKey=relay-v-1&fileName=Kit&editorType=figma&session=s1&durable=0&keyReason=readonly"
    );
    await drop(first, "relay-v-1");
    const later = await connectWith(
      "fileKey=relay-v-2&fileName=Kit&editorType=figma&session=s2&durable=0&keyReason=readonly"
    );
    answerOnce(later, "read");
    const resp = await leader.getBridge().send("get_node", ["1:1"], "relay-v-1");
    expect(resp.data).toBe("read");
    expect(resp.fileKey).toBe("relay-v-2");
    expect(resp.notice).toContain("assumed to be the same file relaunched");
    const err = await leader
      .getBridge()
      .sendWithParams("set_text_content", ["1:1"], { text: "x" }, "relay-v-1")
      .catch((e: Error) => e);
    expect((err as Error).message).toContain("forgiven for reads only");
    // A follower's call gets the same two answers as the leader's own.
    const follower = new Follower(`http://127.0.0.1:${leader.address()!.port}`);
    answerOnce(later, "read again");
    const viaFollower = await follower.send("get_node", ["1:1"], "relay-v-1");
    expect(viaFollower.data).toBe("read again");
    expect(viaFollower.fileKey).toBe("relay-v-2");
    const edit = await follower
      .sendWithParams("set_text_content", ["1:1"], { text: "x" }, "relay-v-1")
      .catch((e: Error) => e);
    expect((edit as Error).message).toContain("forgiven for reads only");
    // A caller that asks for exact routing keeps it.
    const exact = await follower
      .sendWithParams("get_node", ["1:1"], undefined, "relay-v-1", undefined, { exact: true })
      .catch((e: Error) => e);
    expect((exact as Error).message).toContain("was not sent to another file");
  });

  // Round 3's Critical: an unsaved- key the bridge no longer remembers (expired, or a restarted
  // leader) once fell back to the only open file, edits included.
  test("a forgotten unsaved- key never edits the only open file", async () => {
    const only = await connectWith("fileKey=relay-o-1&fileName=Only&session=s1&durable=1");
    let received = false;
    only.on("message", () => {
      received = true;
    });
    for (const type of ["set_text_content", "run_script", "set_selection"]) {
      const err = await leader
        .getBridge()
        .sendWithParams(type, ["1:1"], {}, "unsaved-mhx2k3-ab12cd34")
        .catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("forgiven for reads only");
      expect((err as Error).message).toContain('"Only" (fileKey: relay-o-1)');
    }
    // Through a follower too.
    const follower = new Follower(`http://127.0.0.1:${leader.address()!.port}`);
    const viaRpc = await follower
      .sendWithParams("set_text_content", ["1:1"], { text: "x" }, "unsaved-mhx2k3-ab12cd34")
      .catch((e: Error) => e);
    expect((viaRpc as Error).message).toContain("forgiven for reads only");
    expect(received).toBe(false);
    // A read by the same forgotten key still finds the only open file, with a notice.
    answerOnce(only, "read");
    const resp = await leader.getBridge().send("get_node", ["1:1"], "unsaved-mhx2k3-ab12cd34");
    expect(resp.data).toBe("read");
    expect(resp.notice).toContain("only connected file");
  });

  test("a departed durable key coming back under the same key just works", async () => {
    const first = await connectWith("fileKey=relay-a-1&fileName=Kit&session=s1&durable=1");
    await drop(first, "relay-a-1");
    const again = await connectWith("fileKey=relay-a-1&fileName=Kit&session=s2&durable=1");
    answerOnce(again, 1);
    const resp = await leader.getBridge().send("get_node", ["1:1"], "relay-a-1");
    expect(resp.data).toBe(1);
    expect(resp.notice).toBeUndefined();
  });

  test("a closed -w key is refused, not sent to the base key (it may be a copy, not a window)", async () => {
    const original = await connectWith("fileKey=relay-a-1&fileName=Kit&session=s1&durable=1");
    const second = await connectWith(
      "fileKey=relay-a-1-wq7z0&fileName=Kit&session=s2&durable=0&keyReason=duplicate"
    );
    await drop(second, "relay-a-1-wq7z0");
    let received = false;
    original.on("message", () => {
      received = true;
    });
    const err = await leader
      .getBridge()
      .send("get_node", ["1:1"], "relay-a-1-wq7z0")
      .catch((e: Error) => e);
    expect((err as Error).message).toContain('"Kit" (fileKey: relay-a-1-wq7z0) disconnected');
    expect((err as Error).message).toContain('"Kit" (fileKey: relay-a-1)');
    expect(received).toBe(false);
  });

  test("a closed durable key is refused, not sent to a -w key that is still open", async () => {
    const first = await connectWith("fileKey=relay-a-1&fileName=Kit&session=s1&durable=1");
    const window = await connectWith(
      "fileKey=relay-a-1-wq7z0&fileName=Kit&session=s2&durable=0&keyReason=duplicate"
    );
    await drop(first, "relay-a-1");
    let received = false;
    window.on("message", () => {
      received = true;
    });
    const err = await leader
      .getBridge()
      .send("get_node", ["1:1"], "relay-a-1")
      .catch((e: Error) => e);
    expect((err as Error).message).toContain('"Kit" (fileKey: relay-a-1) disconnected');
    expect((err as Error).message).toContain("fileKey: relay-a-1-wq7z0");
    expect(received).toBe(false);
  });

  test("an exact follow-up refuses a closed second window's key, though its document is open", async () => {
    const original = await connectWith("fileKey=relay-a-1&fileName=Kit&session=s1&durable=1");
    const second = await connectWith(
      "fileKey=relay-a-1-wq7z0&fileName=Kit&session=s2&durable=0&keyReason=duplicate"
    );
    await drop(second, "relay-a-1-wq7z0");
    let received = false;
    original.on("message", () => {
      received = true;
    });
    const err = await leader
      .getBridge()
      .sendWithParams(
        "get_screenshot",
        ["1:1"],
        undefined,
        "relay-a-1-wq7z0",
        undefined,
        undefined,
        {
          exact: true,
        }
      )
      .catch((e: Error) => e);
    expect((err as Error).message).toContain('"Kit" (fileKey: relay-a-1-wq7z0)');
    expect((err as Error).message).toContain("no longer connected");
    expect(received).toBe(false);
  });

  test("an exact follow-up refuses a never-seen relay- key with the files listed", async () => {
    await connectWith("fileKey=relay-b-2&fileName=Website&session=s2&durable=1");
    const err = await leader
      .getBridge()
      .sendWithParams("get_node", ["1:1"], undefined, "relay-never-seen", undefined, undefined, {
        exact: true,
      })
      .catch((e: Error) => e);
    expect((err as Error).message).toContain("no longer connected");
    expect((err as Error).message).toContain('"Website" (fileKey: relay-b-2)');
  });

  // Round 8: the bridge compared the untrimmed key with the connected keys, then refused the
  // padded key as an unknown relay- key. Every key lookup now uses the trimmed key.
  test("a padded key for an open relay file reads that file, directly and through a follower", async () => {
    const open = await connectWith("fileKey=relay-a-1&fileName=Kit&session=s1&durable=1");
    await connectWith("fileKey=relay-b-2&fileName=Other&session=s2&durable=1");
    open.on("message", (raw) => {
      const request = JSON.parse(raw.toString());
      open.send(JSON.stringify({ ...request, data: "kit" }));
    });
    const direct = await leader.getBridge().send("get_node", ["1:1"], "  relay-a-1 ");
    expect(direct).toMatchObject({ data: "kit", fileKey: "relay-a-1", matchedBy: "key" });
    expect(direct.notice).toBeUndefined();
    const follower = new Follower(`http://127.0.0.1:${leader.address()!.port}`);
    const remote = await follower.sendWithParams("get_node", ["1:1"], undefined, "relay-a-1\t");
    expect(remote).toMatchObject({ data: "kit", fileKey: "relay-a-1", matchedBy: "key" });
    // An edit by the padded key is the same exact key, so it is not refused as a guess.
    const edit = await leader
      .getBridge()
      .sendWithParams("set_text_content", ["1:1"], { text: "x" }, " relay-a-1 ");
    expect(edit.fileKey).toBe("relay-a-1");
  });

  test("a padded exact follow-up reaches its pinned session", async () => {
    const open = await connectWith("fileKey=relay-a-1&fileName=Kit&session=s1&durable=1");
    open.on("message", (raw) => {
      const request = JSON.parse(raw.toString());
      open.send(JSON.stringify({ ...request, data: "pinned" }));
    });
    const resp = await leader
      .getBridge()
      .sendWithParams("get_screenshot", ["1:1"], undefined, " relay-a-1 ", undefined, undefined, {
        exact: true,
        session: "s1",
      });
    expect(resp.data).toBe("pinned");
  });

  test("a padded departed key is still refused by its record", async () => {
    const first = await connectWith("fileKey=relay-a-1&fileName=Kit&session=s1&durable=1");
    await drop(first, "relay-a-1");
    await connectWith("fileKey=relay-c-3&fileName=Kit&session=s2&durable=1");
    const err = await leader
      .getBridge()
      .send("get_node", ["1:1"], " relay-a-1 ")
      .catch((e: Error) => e);
    expect((err as Error).message).toContain('"Kit" (fileKey: relay-a-1) disconnected');
  });

  test("a relay- key the bridge never saw stays refused", async () => {
    const first = await connectWith("fileKey=relay-a-1&fileName=Kit&session=s1&durable=1");
    await drop(first, "relay-a-1");
    await connectWith("fileKey=relay-b-2&fileName=Website&session=s2&durable=1");
    const err = await leader
      .getBridge()
      .send("get_node", ["1:1"], "relay-never-seen")
      .catch((e: Error) => e);
    expect((err as Error).message).toContain("That file is not open in Figma");
  });

  // Round 4: a second window's key on a real Figma key, never seen (no departure record, say
  // after a relay restart), fell back to the only open file. It names one window: exact only.
  test("an unseen -w key on a real Figma key is refused even for a read", async () => {
    const figmaKey = "AbCdEfGhIjKlMnOpQrStUv";
    const only = await connectWith(`fileKey=${figmaKey}&fileName=Kit&session=s1&durable=1`);
    let received = false;
    only.on("message", () => {
      received = true;
    });
    for (const key of [`${figmaKey}-wq7z0`, "relay-mhx2k3-ab12cd34-w1a2b"]) {
      const err = await leader
        .getBridge()
        .send("get_node", ["1:1"], key)
        .catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("That file is not open in Figma");
    }
    expect(received).toBe(false);
  });

  test("only the generator's exact -w form is a window key", async () => {
    const figmaKey = "AbCdEfGhIjKlMnOpQrStUv";
    expect(isWindowKey(`${figmaKey}-wq7z0`)).toBe(true);
    expect(isWindowKey("relay-mhx2k3-ab12cd34-w1a2b")).toBe(true);
    // Wrong suffix length, upper case, a short base, or no base: not the generated form.
    expect(isWindowKey(`${figmaKey}-wq7z01`)).toBe(false);
    expect(isWindowKey(`${figmaKey}-wQ7Z0`)).toBe(false);
    expect(isWindowKey("stale-wq7z0")).toBe(false);
    expect(isWindowKey("-wq7z0")).toBe(false);
    // So a stale key that merely ends in -w… is still forgiven for a read.
    const only = await connectWith(`fileKey=${figmaKey}&fileName=Kit&session=s1&durable=1`);
    answerOnce(only, "read");
    const resp = await leader.getBridge().send("get_node", ["1:1"], "stale-wq7z0");
    expect(resp.data).toBe("read");
  });

  // An older plugin re-keyed twice piled suffixes (`<key>-wab12-wcd34`). Still a window key.
  test("a repeated -w suffix from repeated re-keys is still a window key, never rerouted", async () => {
    const figmaKey = "AbCdEfGhIjKlMnOpQrStUv";
    const piled = `${figmaKey}-wab12-wcd34`;
    expect(isWindowKey(piled)).toBe(true);
    expect(isWindowKey("relay-mhx2k3-ab12cd34-w1a2b-w3c4d")).toBe(true);
    expect(isWindowKey(`${figmaKey}-wab12-wcd345`)).toBe(false);
    const only = await connectWith(`fileKey=${figmaKey}&fileName=Kit&session=s1&durable=1`);
    let received = false;
    only.on("message", () => {
      received = true;
    });
    const err = await leader
      .getBridge()
      .send("get_node", ["1:1"], piled)
      .catch((e: Error) => e);
    expect((err as Error).message).toContain("That file is not open in Figma");
    expect(received).toBe(false);
  });
});

// Names are compared trimmed and in any case on BOTH sides, after an exact match on the name as
// displayed; two files that still tie are ambiguous and match nothing.
describe("matchFile name comparison", () => {
  test("a connected name with stray spaces still matches", () => {
    const files = [
      { fileKey: "k1", fileName: "  Brand Kit " },
      { fileKey: "k2", fileName: "Website" },
    ];
    expect(matchFile(files, "brand kit")).toMatchObject({ file: files[0], by: "name" });
  });

  test("an exact displayed name wins over a trimmed, case-folded tie", () => {
    const files = [
      { fileKey: "k1", fileName: "Draft" },
      { fileKey: "k2", fileName: "draft " },
    ];
    expect(matchFile(files, "draft ")).toMatchObject({ file: files[1], by: "name" });
    expect(matchFile(files, "Draft")).toMatchObject({ file: files[0], by: "name" });
  });

  test("a trimmed, case-folded tie with no exact match picks nothing", () => {
    const files = [
      { fileKey: "k1", fileName: "Draft" },
      { fileKey: "k2", fileName: "draft " },
    ];
    expect(matchFile(files, "DRAFT")).toEqual({});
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
    socket.on("error", reject);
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

// Search's fan-out pins each file to the session it was listed under. Only that internal
// listing carries sessions, locally and over /rpc; list_files never shows them.
test("plugin sessions appear only in the internal listing, locally and through a follower", async () => {
  await connectWith("fileKey=k-s&fileName=Kit&session=s1&durable=1");
  const bridge = leader.getBridge();
  expect(bridge.listConnectedFiles()[0]).not.toHaveProperty("session");
  expect(bridge.listConnectedFiles(true)[0]).toMatchObject({ fileKey: "k-s", session: "s1" });
  const follower = new Follower(`http://127.0.0.1:${leader.address()!.port}`);
  expect((await follower.listFiles()).files[0]).not.toHaveProperty("session");
  expect((await follower.listFiles({ sessions: true })).files[0]).toMatchObject({
    fileKey: "k-s",
    session: "s1",
  });
});

test("drops untrusted version params that are too long or carry odd characters", async () => {
  const port = leader.address()!.port;
  const socket = new WebSocket(
    `ws://127.0.0.1:${port}/ws?fileKey=target&pluginVersion=${"9".repeat(500)}&build=${encodeURIComponent("a" + String.fromCharCode(10) + "b")}`
  );
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.on("error", reject);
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
    expect(connectionDecision({ session: "s1", open: true }, "s1")).toBe("replace");
  });
  test("re-keys another session while the key's socket is open", () => {
    expect(connectionDecision({ session: "s1", open: true }, "s2")).toBe("rekey");
  });
  test("replaces another session whose socket is no longer open", () => {
    expect(connectionDecision({ session: "s1", open: false }, "s2")).toBe("replace");
  });
  test("refuses only an older numbered attempt of the same session", () => {
    const current = { session: "s1", open: true, attempt: 2 };
    expect(connectionDecision(current, "s1", 1)).toBe("obsolete");
    expect(connectionDecision({ ...current, open: false }, "s1", 1)).toBe("obsolete");
    expect(connectionDecision(current, "s1", 2)).toBe("replace");
    expect(connectionDecision(current, "s1", 3)).toBe("replace");
    expect(connectionDecision(current, "s1")).toBe("replace");
    expect(connectionDecision({ session: "s1", open: true }, "s1", 1)).toBe("replace");
    expect(connectionDecision(current, "s2", 1)).toBe("rekey");
  });
});

async function connectWith(
  query: string,
  target: Leader = leader,
  track: WebSocket[] = sockets
): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${target.address()!.port}/ws?${query}`);
  track.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.on("error", reject);
  });
  return socket;
}

describe("duplicate file keys", () => {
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

  // A current plugin sends its relay- key as relayKey and a session key as fileKey (all a 0.12
  // leader reads); this leader files it under the relay- key.
  test("a relayKey is the key the plugin is filed under; fileKey is only for older leaders", async () => {
    await connectWith(
      "fileKey=unsaved-mabc1234-k9x2p7q1&relayKey=relay-abc-12345678&fileName=A&session=s1&durable=1"
    );
    expect(leader.getBridge().listConnectedFiles()).toEqual([
      { fileKey: "relay-abc-12345678", fileName: "A", durable: true },
    ]);
  });

  test("a relayKey that is not a relay- key is ignored", async () => {
    await connectWith("fileKey=k-real&relayKey=other&fileName=A&session=s1&durable=1");
    expect(leader.getBridge().listConnectedFiles()).toEqual([
      { fileKey: "k-real", fileName: "A", durable: true },
    ]);
  });

  // Lookups trim the key they are given, so a padded key stored as sent could never be reached.
  test("a padded key is filed trimmed, and a blank one is refused", async () => {
    const plugin = await connectWith("fileKey=%20k1%20&fileName=A&session=s1&durable=1");
    plugin.on("message", (raw) => {
      plugin.send(JSON.stringify({ ...JSON.parse(raw.toString()), data: "ok" }));
    });
    await connectWith("fileKey=x&relayKey=%20relay-abc-12345678%20&fileName=B&session=s2");
    expect(
      leader
        .getBridge()
        .listConnectedFiles()
        .map((file) => file.fileKey)
    ).toEqual(["k1", "relay-abc-12345678"]);
    expect((await leader.getBridge().send("get_node", ["1:1"], "k1")).data).toBe("ok");
    const blank = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=%20%20&session=s3`
    );
    const outcome = await new Promise<string>((resolve) => {
      blank.on("open", () => resolve("open"));
      blank.on("error", () => resolve("refused"));
    });
    expect(outcome).toBe("refused");
  });

  test("durable=0 is listed as non-durable", async () => {
    await connectWith("fileKey=k&session=s1&durable=0");
    expect(leader.getBridge().listConnectedFiles()).toEqual([
      { fileKey: "k", fileName: "Unknown", durable: false },
    ]);
  });
});

/** A hand-rolled client that completes the handshake, then never answers a ping. */
async function connectSilent(
  query: string,
  target: Leader = leader,
  track: net.Socket[] = silent
): Promise<net.Socket> {
  const socket = net.connect(target.address()!.port, "127.0.0.1");
  // Registered for teardown at once, so a failed handshake still closes it.
  track.push(socket);
  // Watched for the whole handshake, the bridge's listing included: an error or a close at any
  // point fails it, and an error after it is swallowed, never thrown out of the test.
  let failure: Error | undefined;
  socket.on("error", (error) => {
    failure ??= error;
  });
  socket.once("close", () => {
    failure ??= new Error("The socket closed during the handshake.");
  });
  let connected = false;
  let replied = false;
  socket.once("connect", () => {
    connected = true;
  });
  socket.once("data", () => {
    replied = true;
  });
  // One deadline for every step.
  const giveUp = Date.now() + 2000;
  const reach = async (done: () => boolean, what: string) => {
    for (;;) {
      if (failure) throw failure;
      if (done()) return;
      if (Date.now() > giveUp) throw new Error(`Timed out waiting for ${what}.`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  await reach(() => connected, "the connection");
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
  await reach(() => replied, "the handshake reply");
  // The 101 can arrive a tick before the bridge lists the socket.
  await reach(
    () => target.getBridge().listConnectedFiles().length > 0,
    "the bridge to list the hand-rolled socket"
  );
  // Swallow later frames (the ping) without replying.
  socket.on("data", () => {});
  return socket;
}

describe("a key already in use", () => {
  // The error listener stays for the socket's life, so a later error is never left uncaught.
  const open = (socket: WebSocket) =>
    new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.on("error", reject);
    });

  /** What one test here works with: its own leader, and helpers that stop once it has ended. */
  interface KeyFixture {
    /**
     * A plugin dialling "dup" whose every frame type is recorded from the first one. `closed`
     * resolves when it closes after opening, and rejects if it closes without ever opening.
     */
    dial(query: string): { socket: WebSocket; types: string[]; closed: Promise<void> };
    /** The sessions the leader lists. */
    listed(): (string | undefined)[];
    until(done: () => boolean, what: string, ms?: number): Promise<void>;
    connectWith(query: string): Promise<WebSocket>;
    connectSilent(query: string): Promise<net.Socket>;
    bridge(): Bridge;
  }
  const endings: Array<() => void> = [];
  afterEach(() => {
    endings.splice(0).forEach((end) => end());
  });

  /**
   * Each test gets its own leader. If Bun gives up on a test, its teardown ends the fixture, so
   * a step still running from it can only reach its own stopped leader, and the next helper it
   * calls throws instead of touching the next test.
   */
  function keyTest(name: string, body: (k: KeyFixture) => Promise<void>): void {
    test(name, async () => {
      let ended = false;
      const own = new Leader(0);
      const opened: WebSocket[] = [];
      const raw: net.Socket[] = [];
      endings.push(() => {
        ended = true;
        opened.forEach((socket) => socket.terminate());
        raw.forEach((socket) => socket.destroy());
        own.stop();
      });
      await own.start();
      // Teardown may have run while the leader was still starting, before it had a server to
      // stop: stop it again now that it has one, and skip the body.
      if (ended) {
        own.stop();
        return;
      }
      const live = () => {
        if (ended) throw new Error("This test has ended.");
      };
      await body({
        dial(query) {
          live();
          const socket = new WebSocket(
            `ws://127.0.0.1:${own.address()!.port}/ws?fileKey=dup&durable=1&relayStatus=1&${query}`
          );
          opened.push(socket);
          // Errors surface through `closed` (or `open`), never thrown out of the test.
          socket.on("error", () => {});
          let reached = false;
          socket.once("open", () => {
            reached = true;
          });
          const types: string[] = [];
          socket.on("message", (data) => types.push(JSON.parse(data.toString()).type));
          // Every attempt here reaches the relay, which may then close it: a socket that closes
          // without ever opening never reached it, so `closed` rejects rather than passing.
          const closed = new Promise<void>((resolve, reject) =>
            socket.once("close", () =>
              reached ? resolve() : reject(new Error("The socket closed before it opened."))
            )
          );
          // A test that never awaits `closed` must not see its rejection as unhandled.
          closed.catch(() => {});
          return { socket, types, closed };
        },
        listed() {
          live();
          return own
            .getBridge()
            .listConnectedFiles(true)
            .map((file) => file.session);
        },
        async until(done, what, ms = 2000) {
          const giveUp = Date.now() + ms;
          for (;;) {
            live();
            if (done()) return;
            if (Date.now() > giveUp) throw new Error(`Timed out waiting for ${what}.`);
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
        },
        connectWith(query) {
          live();
          return connectWith(query, own, opened);
        },
        connectSilent(query) {
          live();
          return connectSilent(query, own, raw);
        },
        bridge() {
          live();
          return own.getBridge();
        },
      });
    });
  }

  keyTest(
    "a second copy is re-keyed at once; the key keeps answering from the original",
    async (k) => {
      const first = await k.connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
      first.on("message", (raw) => {
        const request = JSON.parse(raw.toString());
        first.send(JSON.stringify({ ...request, data: "from the original" }));
      });
      const copy = k.dial("fileName=A&session=s2");
      await copy.closed;
      expect(copy.types).toEqual(["relay-rekey"]);
      expect(k.listed()).toEqual(["s1"]);
      const resp = await k.bridge().send("get_node", ["1:1"], "dup");
      expect(resp.data).toBe("from the original");
    }
  );

  // "At once" without timing the network: the bridge decides inside its connection handler, so
  // the copy has been sent its re-key message before the handler returns, and closes once that
  // send completes.
  test("the re-key decision is made before the connection handler returns", () => {
    const bridge = new Bridge();
    // Send callbacks are held, as a real socket calls them later.
    const pending: Array<() => void> = [];
    const fake = (sent: string[], closed: { value: boolean }) =>
      Object.assign(new EventEmitter(), {
        readyState: 1,
        ping() {},
        terminate() {},
        close() {
          closed.value = true;
        },
        send(data: string, cb?: (err?: Error) => void) {
          sent.push(JSON.parse(data).type);
          if (cb) pending.push(() => cb());
        },
      });
    try {
      const originalSent: string[] = [];
      const original = fake(originalSent, { value: false });
      (bridge as any).handleConnection(original, "dup", "A", "figma", false, {
        session: "s1",
        durable: true,
      });
      const copySent: string[] = [];
      const copyClosed = { value: false };
      const copy = fake(copySent, copyClosed);
      (bridge as any).handleConnection(copy, "dup", "A", "figma", false, { session: "s2" });
      // Decided before the handler returned: the message is out and the key stays with s1.
      expect(copySent).toEqual(["relay-rekey"]);
      expect(bridge.listConnectedFiles(true).map((file) => file.session)).toEqual(["s1"]);
      // The copy closes once its message has been sent.
      expect(copyClosed.value).toBe(false);
      pending.splice(0).forEach((done) => done());
      expect(copyClosed.value).toBe(true);
      expect(originalSent).toEqual([]);
    } finally {
      bridge.close();
    }
  });

  // The failure this rule exists for: the copy was open beside the original, so whatever the
  // original does next, its key must never be answered by the copy.
  keyTest(
    "an original closing just after its copy connected never hands the copy its key",
    async (k) => {
      const first = await k.connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
      const copy = k.dial("fileName=A&session=s2");
      await open(copy.socket);
      first.close();
      await copy.closed;
      expect(copy.types).toEqual(["relay-rekey"]);
      await k.until(() => !k.listed().includes("s1"), "the old run to leave the listing");
      expect(k.listed()).toEqual([]);
      // The departed key is refused, not answered by anything else.
      await expect(k.bridge().send("get_node", ["1:1"], "dup")).rejects.toThrow();
    }
  );

  // The copy's panel can miss the re-key (a dropped socket, or Retry now replacing it) and dial
  // the old key again. It is still the run that was open beside the original.
  keyTest(
    "a copy that missed its re-key is re-keyed again, even once the original has closed",
    async (k) => {
      const first = await k.connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
      await k.dial("fileName=A&session=s2&attempt=1").closed;
      first.close();
      await k.until(() => k.listed().length === 0, "the listing to empty");
      const retry = k.dial("fileName=A&session=s2&attempt=2");
      await retry.closed;
      expect(retry.types).toEqual(["relay-rekey"]);
      expect(k.listed()).toEqual([]);
      // Only that run, and only that key: a new run takes it, and the copy's own key is free.
      const own = k.dial("fileName=A&session=s2&attempt=3&relayKey=relay-abc-12345678-wq7r2");
      await open(own.socket);
      const relaunch = k.dial("fileName=A&session=s3&attempt=1");
      await open(relaunch.socket);
      await k.until(() => k.listed().length >= 2, "both runs to be listed");
      expect(k.listed().sort()).toEqual(["s2", "s3"]);
    }
  );

  keyTest("the memory of re-keyed runs is bounded, forgetting the oldest first", async (k) => {
    const bridge = new Bridge() as any; // internals, reached past TypeScript
    try {
      for (let i = 0; i <= MAX_REKEYED_RUNS; i++) bridge.rememberRekeyed("k", `s${i}`);
      expect(bridge.rekeyedRuns.size).toBe(MAX_REKEYED_RUNS);
      expect(bridge.wasRekeyed("k", "s0")).toBe(false);
      expect(bridge.wasRekeyed("k", "s1")).toBe(true);
      expect(bridge.wasRekeyed("k", `s${MAX_REKEYED_RUNS}`)).toBe(true);
      expect(bridge.wasRekeyed("other", "s1")).toBe(false);
    } finally {
      bridge.close();
    }
  });

  keyTest("a relaunch, after the old run has closed, keeps the key", async (k) => {
    const first = await k.connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    first.close();
    await k.until(() => k.listed().length === 0, "the listing to empty");
    const fresh = k.dial("fileName=A&session=s2");
    await open(fresh.socket);
    await k.until(() => fresh.types.length > 0, "the relaunch's first frame");
    expect(fresh.types).toEqual(["relay-status"]);
    expect(k.listed()).toEqual(["s2"]);
  });

  // A dead socket the relay still sees as open keeps the key until the heartbeat drops it: the
  // newcomer takes a window key meanwhile, which is safe, and the next run gets the key back.
  keyTest("a silent old socket keeps the key until the heartbeat drops it", async (k) => {
    await k.connectSilent("fileKey=dup&fileName=A&session=s1&durable=1");
    const early = k.dial("fileName=A&session=s2");
    await early.closed;
    expect(early.types).toEqual(["relay-rekey"]);
    k.bridge().heartbeat();
    k.bridge().heartbeat();
    const later = k.dial("fileName=A&session=s3");
    await open(later.socket);
    await k.until(() => later.types.length > 0, "the next run's first frame");
    expect(later.types).toEqual(["relay-status"]);
    expect(k.listed()).toEqual(["s3"]);
  });

  keyTest("a copy that hangs up at once changes nothing", async (k) => {
    await k.connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    const copy = k.dial("fileName=A&session=s2");
    await open(copy.socket);
    copy.socket.terminate();
    await copy.closed;
    expect(k.listed()).toEqual(["s1"]);
  });

  // The panel numbers its attempts. One that was given up on can reach the relay after the one
  // that replaced it, and must not displace it.
  keyTest("a panel's older attempt arriving last never replaces its newer one", async (k) => {
    const current = k.dial("fileName=A&session=s1&attempt=2");
    await open(current.socket);
    await k.until(() => k.listed().length > 0, "the plugin to be listed");
    const late = k.dial("fileName=A&session=s1&attempt=1");
    // It reaches the relay, which then closes it.
    await open(late.socket);
    await late.closed;
    expect(late.types).toEqual([]);
    expect(current.socket.readyState).toBe(WebSocket.OPEN);
    current.socket.on("message", (raw) => {
      const request = JSON.parse(raw.toString());
      if (request.requestId) current.socket.send(JSON.stringify({ ...request, data: "current" }));
    });
    const resp = await k.bridge().send("get_node", ["1:1"], "dup");
    expect(resp.data).toBe("current");
  });

  for (const [name, query] of [
    ["a newer attempt", "&attempt=3"],
    ["an attempt with no number", ""],
    ["an attempt whose number cannot be read", "&attempt=-1e9"],
  ]) {
    keyTest(`${name} of the same run replaces its old socket`, async (k) => {
      const old = k.dial("fileName=A&session=s1&attempt=2");
      await open(old.socket);
      await k.until(() => k.listed().length > 0, "the plugin to be listed");
      const next = k.dial(`fileName=B&session=s1${query}`);
      // The two client sockets see their events independently: wait for both.
      await Promise.all([open(next.socket), old.closed]);
      expect(next.socket.readyState).toBe(WebSocket.OPEN);
      expect(k.bridge().listConnectedFiles()).toMatchObject([{ fileName: "B" }]);
    });
  }

  // Node's ws leaves a closing socket CLOSING until the peer answers; it has left all the same,
  // so a relaunch takes the key, and the old socket's late 'close' must not drop the new one.
  keyTest(
    "an old socket still closing does not hold the key, and its close drops nothing",
    async (k) => {
      await k.connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
      const bridge = k.bridge() as any; // internals, reached past TypeScript
      const old = bridge.connections.get("dup").ws as WebSocket;
      Object.defineProperty(old, "readyState", {
        configurable: true,
        get: () => WebSocket.CLOSING,
      });
      const fresh = k.dial("fileName=A&session=s2");
      await open(fresh.socket);
      await k.until(() => fresh.types.length > 0, "the relaunch's first frame");
      expect(fresh.types).toEqual(["relay-status"]);
      old.emit("close", 1000, Buffer.alloc(0));
      expect(k.listed()).toEqual(["s2"]);
    }
  );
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

  test("a script sent with fonts is a run_script job", async () => {
    const target = await connect("target");
    const received = nextFrame(target);
    const result = leader
      .getBridge()
      .sendWithParams(
        RUN_SCRIPT_FONTS,
        undefined,
        { code: "1", fonts: [{ family: "Inter", style: "Bold" }], requestKey: "f1" },
        "target"
      );
    const request = await received;
    // The relay's key never reaches the plugin; the wire type stays the fonts one.
    expect(request.type).toBe(RUN_SCRIPT_FONTS);
    expect(request.params?.requestKey).toBeUndefined();
    const job = leader.getBridge().jobs.get(request.requestId);
    expect(job?.tool).toBe("run_script");
    target.send(
      JSON.stringify({ type: RUN_SCRIPT_FONTS, requestId: request.requestId, data: "ran" })
    );
    expect((await result).data).toBe("ran");
    expect(leader.getBridge().jobs.get(request.requestId)?.state).toBe("done");
  });

  test("an import answered running reports what it skipped through get_job", async () => {
    const target = await connect("target");
    const received = nextFrame(target);
    await withManualTimers(async (fire) => {
      const result = leader.getBridge().sendWithParams(
        "import_html_layers",
        undefined,
        {
          layers: { type: "FRAME" },
          relayReport: { skipped: { "image-not-loaded": 1 }, notes: ["Image not loaded (x)"] },
        },
        "target"
      );
      const request = await received;
      // The relay's half of the report rides in the request, for the plugin to merge.
      expect((request.params as Record<string, unknown>).relayReport).toBeDefined();
      fire(WAIT_LIMIT_MS);
      expect((await result).data).toMatchObject({ state: "running", jobId: request.requestId });
      const finished = {
        nodeId: "1:2",
        layerCount: 3,
        expectedLayerCount: 3,
        skipped: [
          { feature: "gradient", count: 2 },
          { feature: "image-not-loaded", count: 1 },
        ],
        notes: ["Image not loaded (x)"],
      };
      target.send(
        JSON.stringify({ type: request.type, requestId: request.requestId, data: finished })
      );
      await leader.getBridge().jobs.waitFor(request.requestId, 2000);
      const got = await leader.getBridge().handleLocal("get_job", { jobId: request.requestId });
      expect(got.data).toMatchObject({ state: "done", data: finished });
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
    // The plugin's answer unchanged, with the file the bridge sent it to (as on every call).
    expect(await result).toEqual({
      type: "run_script",
      requestId: request.requestId,
      data: "quick",
      fileKey: "target",
      fileName: "Unknown",
      matchedBy: "key",
      session: expect.any(String),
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
    expect(idA).toMatch(/^req-\d{6}-1-[0-9a-f]{16}$/);
    expect(idB).toMatch(/^req-\d{6}-1-[0-9a-f]{16}$/);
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
      expect(job.reason).toContain("Bridge closed");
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
      leader.getBridge().jobs.create({
        jobId: "req-090000-1-abcd",
        tool: "run_script",
        fileKey: "target",
        fileName: "Target",
        paramsHash: "",
        preview: "",
      });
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

  // A script the plugin still runs from before a relay restart: this relay has no record of it.
  test("a job this relay does not know is not named as the one ahead", async () => {
    await withClock(async ({ fire }) => {
      const { target, id, call } = await started();
      const waitingBehind = { jobId: "req-old-leader", tool: "run_script" };
      target.send(frame(id, { queuePosition: 1, waitingBehind }));
      await settled(target);
      fire(WAIT_LIMIT_MS);
      const { message } = (await call).data as { message: string };
      expect(message).toContain("behind other editing calls, position 1");
      expect(message).not.toContain("req-old-leader");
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
          code: "not-started",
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
      expect(job.reason).toContain("exceeded 15 minutes");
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
      // No ceiling check is left; the only long timer is the hour its cancel is kept for retries.
      expect(timers().filter((ms) => ms > 60_000)).toEqual([60 * 60_000]);
      expect((leader.getBridge() as any).expiredLost.get(id)?.capped).toBe(true);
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

  test("a first progress past 15 minutes ends the job when the ceiling's timer lags", async () => {
    await withClock(async ({ fire, advance }) => {
      const { target, id, call } = await started();
      fire(WAIT_LIMIT_MS);
      await call;
      advance(HARD_CEILING_MS + 500);
      target.send(frame(id, { done: 1 }));
      await settled(target);
      expect(leader.getBridge().jobs.get(id)!.state).toBe("failed");
      expect(pendingOf().has(id)).toBe(false);
    });
  });

  // The ceilings bound silence, not outcomes: a result in hand beats "outcome unknown".
  test("an answer that arrives just past 15 minutes, before the timer, is kept", async () => {
    await withClock(async ({ fire, advance }) => {
      const { target, id, call } = await started();
      fire(WAIT_LIMIT_MS);
      await call;
      advance(HARD_CEILING_MS + 500);
      target.send(JSON.stringify({ type: "run_script", requestId: id, data: { ok: true } }));
      await settled(target);
      expect(leader.getBridge().jobs.get(id)!.state).toBe("done");
      expect(pendingOf().has(id)).toBe(false);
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
      // A report every 100 s keeps it alive past its 15 minutes.
      for (let at = 100_000; at <= ABSOLUTE_CEILING_MS - 100_000; at += 100_000) {
        advance(100_000);
        target.send(frame(id, { done: at }));
        await settled(target);
      }
      advance(40_000);
      target.send(frame(id, { done: 1 }));
      await settled(target);
      fire(HARD_CEILING_MS);
      // Progress is fresh, but the cap is a minute away: the next check lands on it.
      expect(leader.getBridge().jobs.get(id)!.state).toBe("running");
      expect(timers().some((ms) => Math.abs(ms - 60_000) <= 50)).toBe(true);
      advance(61_000);
      // Its progress after the cap ends it at once, whether or not the timer has fired.
      target.send(frame(id, { done: 2 }));
      await settled(target);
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

  test("a keyed duplicate times a running job by the store's clock", () => {
    let t = 1_000_000;
    const store = new JobStore({ now: () => t });
    const b = new Bridge(undefined, store);
    store.create({ ...jobInput("req-dup"), requestKey: "k", paramsHash: "h" });
    t += 250;
    const found = (b as any).keyedAnswer("run_script", "target", "k", "h");
    expect((found.answer.data as { elapsedMs: number }).elapsedMs).toBe(250);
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
      "Cancelled by request. Changes made before the cancel remain. One undo removes them only if it made any edits (a script stopped before its first one leaves nothing to undo, and an undo would take back earlier work), nothing else (another window of the file included) edited the file while it ran or since and the script never called figma.commitUndo(); otherwise inspect the file before undoing.";

    const until = async (done: () => boolean) => {
      while (!done()) await new Promise((resolve) => setTimeout(resolve, 5));
    };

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

    test("a fileKey that names another file stops the cancel; the job's own does not", async () => {
      await withManualTimers(async (fire) => {
        const { frames } = await plugin((jobId) => ({ jobId, outcome: "cancelled" }));
        const { id } = await startScript(frames, fire);
        const bridge = leader.getBridge();
        const wrong = await bridge.handleLocal("cancel_job", { jobId: id }, "design-b");
        expect(wrong.error).toContain('fileKey "target"');
        expect(wrong.error).toContain("no cancel was sent");
        expect(frames.some((f) => f.type === "cancel_job")).toBe(false);
        expect(bridge.jobs.get(id)!.cancelRequested).toBeUndefined();
        const right = await bridge.handleLocal("cancel_job", { jobId: id }, " target ");
        expect(right.data).toMatchObject({ state: "running", cancelRequested: true });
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
            code: "cancelled",
          })
        );
        const job = await leader.getBridge().jobs.waitFor(id, 2000);
        expect(job.state).toBe("cancelled");
        expect(job.reason).toBe(CANCELLED);
        const got = await leader.getBridge().handleLocal("get_job", { jobId: id });
        expect(got.data).toMatchObject({ state: "cancelled", cancelRequested: true });
      });
    });

    // The words prove nothing: a script can throw either message after changing the file. Only
    // the plugin's own code ends a job as cancelled.
    test("confirmed, then a script's look-alike cancel message: the job fails, not cancelled", async () => {
      for (const error of [
        "Cancelled before it started. Nothing was changed.",
        "Error: Cancelled by request",
      ]) {
        await withManualTimers(async (fire) => {
          const { target, frames } = await plugin((jobId) => ({ jobId, outcome: "cancelled" }));
          const { id } = await startScript(frames, fire);
          await leader.getBridge().handleLocal("cancel_job", { jobId: id });
          target.send(
            JSON.stringify({ type: "run_script", requestId: id, error, code: "tool-error" })
          );
          const job = await leader.getBridge().jobs.waitFor(id, 2000);
          expect(job.state).toBe("failed");
          expect(job.reason ?? "").not.toContain("Nothing was changed");
        });
      }
    });

    test("confirmed, then a success: the job is done, with a note", async () => {
      await withManualTimers(async (fire) => {
        const { target, frames } = await plugin((jobId) => ({ jobId, outcome: "cancelled" }));
        const { id } = await startScript(frames, fire);
        await leader.getBridge().handleLocal("cancel_job", { jobId: id });
        target.send(JSON.stringify({ type: "run_script", requestId: id, data: { ok: true } }));
        const job = await leader.getBridge().jobs.waitFor(id, 2000);
        expect(job.state).toBe("done");
        expect(job.note).toBe(
          "A cancel was requested, but the script ended on its own: it may have finished first, or stopped early on relay.cancelled(), so check whether its work is complete."
        );
        const got = await leader.getBridge().handleLocal("get_job", { jobId: id });
        expect(got.data).toMatchObject({
          state: "done",
          data: { ok: true },
          note: "A cancel was requested, but the script ended on its own: it may have finished first, or stopped early on relay.cancelled(), so check whether its work is complete.",
        });
      });
    });

    // The script may have stopped early on relay.cancelled(): a retry must not read as complete.
    test("a keyed retry of a job that returned after a cancel carries its note", async () => {
      await withManualTimers(async () => {
        const { target, frames } = await plugin((jobId) => ({ jobId, outcome: "cancelled" }));
        const bridge = leader.getBridge();
        const params = { code: "1", requestKey: "k" };
        const call = bridge.sendWithParams("run_script", undefined, params, "target");
        await new Promise((r) => setTimeout(r, 30));
        const id = frames.find((f) => f.type === "run_script")!.requestId;
        await bridge.handleLocal("cancel_job", { jobId: id });
        target.send(JSON.stringify({ type: "run_script", requestId: id, data: { ok: true } }));
        const { notice } = await call;
        const retry = await bridge.sendWithParams("run_script", undefined, params, "target");
        expect(retry.data).toEqual({ ok: true, duplicate: true });
        expect(notice).toContain("check whether its work is complete");
        expect(retry.notice).toBe(notice!);
        // Beside where the stored answer came from, when that is not the open file's own run.
        (bridge as any).connections.get("target").session = "another-run";
        const elsewhere = await bridge.sendWithParams("run_script", undefined, params, "target");
        expect(elsewhere.notice).toContain(notice!);
        expect(elsewhere.notice).toContain("now held by another run of the plugin");
      });
    });

    test("cancel_job on a plugin from before jobs says to relaunch it", async () => {
      await withManualTimers(async () => {
        const target = await connect("target");
        const bridge = leader.getBridge();
        const ids: string[] = [];
        target.on("message", (raw) => {
          const { type, requestId } = JSON.parse(raw.toString());
          ids.push(requestId);
          const error = `Unknown request type: ${type}`;
          if (type === "cancel_job") target.send(JSON.stringify({ type, requestId, error }));
        });
        bridge.sendWithParams("run_script", undefined, { code: "1" }, "target").catch(() => {});
        await new Promise((r) => setTimeout(r, 30));
        const answer = bridge.handleLocal("cancel_job", { jobId: ids[0] });
        expect((await answer).error).toContain("Relaunch it in Figma");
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
        expect(job.note).toBe(
          "A cancel was requested, but the script ended on its own: it may have finished first, or stopped early on relay.cancelled(), so check whether its work is complete."
        );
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
          "The plugin has confirmed a cancel: it takes effect at the script's next call into figma."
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
        expect(resp.notice).toBe(
          "A cancel was requested, but the script ended on its own: it may have finished first, or stopped early on relay.cancelled(), so check whether its work is complete."
        );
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

    test("a cancel the plugin has not confirmed in time claims nothing until it does", async () => {
      await withManualTimers(
        async (fire) => {
          const { target, frames } = await plugin();
          const { id } = await startScript(frames, fire);
          const bridge = leader.getBridge();
          const pendingCancel = bridge.handleLocal("cancel_job", { jobId: id });
          await new Promise((r) => setTimeout(r, 30));
          fire(CANCEL_TIMEOUT_MS);
          const resp = await pendingCancel;
          expect(resp.error).toBeUndefined();
          expect(resp.data).toEqual({ jobId: id, state: "running", message: CANCEL_BUSY_MESSAGE });
          expect(CANCEL_BUSY_MESSAGE).toContain("has not confirmed the cancel");
          expect(CANCEL_BUSY_MESSAGE).not.toContain("3 minutes");
          // An import still waiting its turn is removed; only a running one can't be stopped.
          expect(CANCEL_BUSY_MESSAGE).toContain("still waiting in the queue is removed");
          expect(CANCEL_BUSY_MESSAGE).toContain("a running search, import or diagram");
          expect(bridge.jobs.get(id)!.cancelRequested).toBeUndefined();
          const before = await bridge.handleLocal("get_job", { jobId: id });
          expect(before.data).not.toHaveProperty("cancelRequested");
          // The plugin gets to it at last: now the job shows it.
          const { requestId } = frames.find((f) => f.type === "cancel_job")!;
          const data = { jobId: id, outcome: "cancelled" };
          target.send(JSON.stringify({ type: "cancel_job", requestId, data }));
          await until(() => bridge.jobs.get(id)!.cancelRequested === true);
          const got = await bridge.handleLocal("get_job", { jobId: id });
          expect(got.data).toMatchObject({ state: "running", cancelRequested: true });
          target.send(
            JSON.stringify({
              type: "run_script",
              requestId: id,
              error: "Cancelled by request",
              code: "cancelled",
            })
          );
          const job = await bridge.jobs.waitFor(id, 2000);
          expect(job.state).toBe("cancelled");
        },
        [CANCEL_TIMEOUT_MS]
      );
    });

    // A search, say: the plugin answers late that it can't stop it, so no cancel is on record.
    test("a late refusal to stop leaves no cancel on the job", async () => {
      await withManualTimers(
        async (fire) => {
          const { target, frames } = await plugin();
          const { id } = await startScript(frames, fire);
          const bridge = leader.getBridge();
          const asked = bridge.handleLocal("cancel_job", { jobId: id });
          await new Promise((r) => setTimeout(r, 30));
          fire(CANCEL_TIMEOUT_MS);
          await asked;
          const { requestId } = frames.find((f) => f.type === "cancel_job")!;
          const data = { jobId: id, outcome: "cannot-stop", message: "It will finish." };
          target.send(JSON.stringify({ type: "cancel_job", requestId, data }));
          target.send(JSON.stringify({ type: "run_script", requestId: id, data: { ok: true } }));
          const job = await bridge.jobs.waitFor(id, 2000);
          expect(job.state).toBe("done");
          expect(job.cancelRequested).toBeUndefined();
          expect(job.note).toBeUndefined();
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
          JSON.stringify({
            type: "run_script",
            requestId: id,
            error: "Cancelled by request",
            code: "cancelled",
          })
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
            code: "cancelled",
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

    // A job the plugin released from its queue while it ran: its edits can't be told from the
    // next job's, so no single undo is known to remove them.
    test("a released job's cancel does not promise that one undo removes its changes", async () => {
      await withManualTimers(async (fire) => {
        const { target, frames } = await plugin((jobId) => ({ jobId, outcome: "cancelled" }));
        const call = leader
          .getBridge()
          .sendWithParams("run_script", undefined, { code: "1" }, "target");
        await new Promise((r) => setTimeout(r, 30));
        const id = frames.find((f) => f.type === "run_script")!.requestId;
        await leader.getBridge().handleLocal("cancel_job", { jobId: id });
        const note =
          "This job was released from the queue while still running; its changes can't be told apart from the next job's.";
        target.send(
          JSON.stringify({
            type: "run_script",
            requestId: id,
            error: "Cancelled by request",
            code: "cancelled",
            changes: { unreliable: true, note },
          })
        );
        const resp = await call;
        expect(resp.error).toContain(CANCELLED_RELEASED_MESSAGE);
        expect(resp.error).toContain(note);
        expect(resp.error).not.toContain("one undo");
        const job = leader.getBridge().jobs.get(id)!;
        expect(job.state).toBe("cancelled");
        expect(job.reason).not.toContain("one undo");
      });
    });

    test("a cancelled job that ran beside a released one keeps its ids, with no undo promise", async () => {
      await withManualTimers(async () => {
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
            error: "Cancelled by request\nChanges: created 1, removed 0 (ids: 1:2)",
            code: "cancelled",
            changes: {
              created: ["1:2"],
              changed: [],
              removed: [],
              counts: { created: 1, changed: null, removed: 0 },
              truncated: false,
              unreliable: true,
              overlapped: true,
              note: "Job req-0 was still running.",
            },
          })
        );
        const resp = await call;
        expect(resp.error).toContain(CANCELLED_OVERLAPPED_MESSAGE);
        expect(resp.error).not.toContain("This job was released");
        expect(resp.error).not.toContain("one undo removes");
        expect(resp.error).toContain("(ids: 1:2)");
        expect(leader.getBridge().jobs.get(id)!.state).toBe("cancelled");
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

    // The write is still open at the timeout: it is neither sent nor "could not be sent".
    test("a cancel whose write is late says it may still go out, and then still counts", async () => {
      await withManualTimers(
        async (fire) => {
          const { target, frames } = await plugin((jobId) => ({ jobId, outcome: "cancelled" }));
          const { id } = await startScript(frames, fire);
          const bridge = leader.getBridge();
          const ws = (bridge as any).connections.get("target").ws;
          const send = ws.send;
          let writeNow = (): void => {};
          ws.send = (...args: unknown[]) => (writeNow = () => send.apply(ws, args));
          const asked = bridge.handleLocal("cancel_job", { jobId: id });
          await new Promise((r) => setTimeout(r, 30));
          fire(CANCEL_TIMEOUT_MS);
          const resp = await asked;
          ws.send = send;
          expect(resp.error).toBeUndefined();
          expect(resp.data).toMatchObject({ jobId: id, state: "running" });
          expect(resp.data).not.toHaveProperty("cancelRequested");
          expect((resp.data as { message: string }).message).toContain("may still go out");
          expect(bridge.jobs.get(id)!.cancelRequested).toBeUndefined();
          writeNow();
          await until(() => bridge.jobs.get(id)!.cancelRequested === true);
          target.send(JSON.stringify({ type: "run_script", requestId: id, data: { ok: true } }));
          expect((await bridge.jobs.waitFor(id, 2000)).state).toBe("done");
        },
        [CANCEL_TIMEOUT_MS]
      );
    });

    test("a cancel whose write fails could not be sent", async () => {
      await withManualTimers(async (fire) => {
        const { frames } = await plugin();
        const { id } = await startScript(frames, fire);
        const bridge = leader.getBridge();
        const ws = (bridge as any).connections.get("target").ws;
        const send = ws.send;
        ws.send = (_frame: string, done: (err?: Error) => void) => done(new Error("write failed"));
        const resp = await bridge.handleLocal("cancel_job", { jobId: id });
        ws.send = send;
        expect(resp.error).toContain("could not be sent");
        expect(bridge.jobs.get(id)!.cancelRequested).toBeUndefined();
      });
    });

    test("a cancel whose confirmation is lost in a real reconnect is reported as unknown", async () => {
      await withManualTimers(async (fire) => {
        const bridge = leader.getBridge();
        const old = await connectWith("fileKey=target&session=s1&durable=1");
        const frames: BridgeRequest[] = [];
        old.on("message", (data) => frames.push(JSON.parse(data.toString())));
        const { id } = await startScript(frames, fire);
        const asked = bridge.handleLocal("cancel_job", { jobId: id });
        await until(() => frames.some((f) => f.type === "cancel_job"));
        // The same run dials again and says it still has the job, before the old close is seen.
        const fresh = await connectWith("fileKey=target&session=s1&durable=1");
        fresh.send(JSON.stringify({ type: "relay-hello", running: [{ requestId: id }] }));
        old.close();
        const resp = await asked;
        const { state, message } = resp.data as { state: string; message: string };
        expect(resp.error).toBeUndefined();
        expect(["running", "lost"]).toContain(state);
        expect(message).toContain("not known");
        expect(resp.data).not.toHaveProperty("cancelRequested");
        await until(() => bridge.jobs.get(id)!.state === "running");
        expect(bridge.jobs.get(id)!.cancelRequested).toBeUndefined();
        fresh.send(
          JSON.stringify({
            type: "run_script",
            requestId: id,
            error: "Cancelled by request",
            code: "cancelled",
          })
        );
        expect((await bridge.jobs.waitFor(id, 2000)).state).toBe("cancelled");
      });
    });

    test("a cancel cut off by a disconnect says whether it arrived is not known", async () => {
      await withManualTimers(async (fire) => {
        const { target, frames } = await plugin();
        const { id } = await startScript(frames, fire);
        const asked = leader.getBridge().handleLocal("cancel_job", { jobId: id });
        await until(() => frames.some((f) => f.type === "cancel_job"));
        target.close();
        const resp = await asked;
        expect(resp.data).toMatchObject({ jobId: id, state: "lost" });
        expect((resp.data as { message: string }).message).toContain("not known");
      });
    });

    // The job moved to the run's new socket; the cancel's own answer was lost with the old one.
    test("a cancel delivered just before a reconnect still ends the job cancelled", async () => {
      await withManualTimers(async (fire) => {
        const bridge = leader.getBridge();
        const old = await connectWith("fileKey=target&session=s1&durable=1");
        const frames: BridgeRequest[] = [];
        old.on("message", (data) => frames.push(JSON.parse(data.toString())));
        const { id } = await startScript(frames, fire);
        const wsOld = (bridge as any).connections.get("target").ws;
        const asked = bridge.handleLocal("cancel_job", { jobId: id });
        await new Promise((r) => setTimeout(r, 30));
        expect(frames.some((f) => f.type === "cancel_job")).toBe(true);
        // The new socket takes the job over, then the old one's close arrives.
        (bridge as any).pending.get(id).ws = undefined;
        (bridge as any).rejectPendingForSocket(wsOld, "Plugin disconnected: T (target)");
        const resp = await asked;
        expect(resp.error).toBeUndefined();
        expect(resp.data).toMatchObject({ state: "running" });
        expect((resp.data as { message: string }).message).toContain("not known");
        old.send(
          JSON.stringify({
            type: "run_script",
            requestId: id,
            error: "Cancelled by request",
            code: "cancelled",
          })
        );
        await bridge.jobs.waitFor(id, 2000);
        expect(bridge.jobs.get(id)!.state).toBe("cancelled");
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

  test("a duplicate of a failed job keeps the plugin's code", async () => {
    const target = await connect("target");
    const first = nextFrame(target);
    const p1 = run("1", "k");
    const request = await first;
    target.send(
      JSON.stringify({
        type: "run_script",
        requestId: request.requestId,
        error: "Not run: its deadline passed before it started. Nothing was changed.",
        code: "not-started",
      })
    );
    await p1;
    const dup = await run("1", "k");
    expect(dup.error).toContain("duplicate");
    expect(dup.code).toBe("not-started");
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
    expect(dup.error).toContain("Figma may still be running it");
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
    await expect(run("1", undefined)).rejects.toThrow("disconnected");
  });

  // A follower's fan-out pins each request to the plugin session it listed: a retry answered
  // from the record must pass that pin too, and carry the session the pin is checked against.
  test("a pinned keyed retry checks the pin before answering from the record", async () => {
    const target = await connectWith("fileKey=pin&session=s1&durable=1");
    const send = (session: string) =>
      leader
        .getBridge()
        .sendWithParams(
          "search_design_system",
          undefined,
          { query: "q", requestKey: "k" },
          "pin",
          undefined,
          { kind: "local" },
          { exact: true, session }
        );
    const first = nextFrame(target);
    const p1 = send("s1");
    const request = await first;
    target.send(
      JSON.stringify({ type: "search_design_system", requestId: request.requestId, data: [] })
    );
    await p1;
    const dup = await send("s1");
    expect(dup.error).toBeUndefined();
    expect(dup.session).toBe("s1");
    expect((dup.data as { duplicate?: boolean }).duplicate).toBe(true);
    await expect(send("s2")).rejects.toThrow("another plugin session");
  });

  // A job remembers the plugin session that ran it: a call pinned to the session holding the
  // key now never gets an earlier session's cached answer.
  test("a pinned keyed retry never gets another plugin session's cached answer", async () => {
    const send = (session: string) =>
      leader
        .getBridge()
        .sendWithParams(
          "search_design_system",
          undefined,
          { query: "q", requestKey: "k" },
          "pin2",
          undefined,
          { kind: "local" },
          { exact: true, session }
        );
    const s1 = await connectWith("fileKey=pin2&fileName=A&session=s1&durable=1");
    const first = nextFrame(s1);
    const p1 = send("s1");
    const request = await first;
    s1.send(
      JSON.stringify({ type: "search_design_system", requestId: request.requestId, data: ["a"] })
    );
    await p1;
    s1.close();
    while (leader.getBridge().listConnectedFiles().length > 0) await settleLater();
    await connectWith("fileKey=pin2&fileName=A&session=s2&durable=1");
    await expect(send("s2")).rejects.toThrow("another plugin session");
  });

  // Keys are trimmed before every lookup, so a padded key finds a disconnected file's jobs.
  test("a padded key finds a disconnected file's jobs by list, requestKey and keyed retry", async () => {
    await connect("other");
    const a = await connect("FigmaA");
    const first = nextFrame(a);
    const p1 = run("1", "k", " FigmaA ");
    const request = await first;
    a.send(JSON.stringify({ type: "run_script", requestId: request.requestId, data: "a" }));
    await p1;
    a.close();
    while (leader.getBridge().listConnectedFiles().length > 1) await settleLater();
    const bridge = leader.getBridge();
    const byKey = await bridge.handleLocal("get_job", { requestKey: "k" }, " FigmaA ");
    expect(byKey.data).toMatchObject({ jobId: request.requestId, state: "done" });
    const listed = await bridge.handleLocal("get_job", undefined, " FigmaA ");
    expect(listed.data).toMatchObject({ total: 1 });
    const dup = await run("1", "k", " FigmaA ");
    expect((dup.data as { duplicate?: boolean }).duplicate).toBe(true);
  });

  // get_job by requestKey resolves a key by the rules a read follows: a disconnected durable
  // key answers only to itself, never to the one file still open.
  test("get_job by requestKey never answers a departed durable key from another file", async () => {
    const b = await connectWith("fileKey=k-b&fileName=B&session=sb&durable=1");
    const first = nextFrame(b);
    const p1 = run("1", "k", "k-b");
    const request = await first;
    b.send(JSON.stringify({ type: "run_script", requestId: request.requestId, data: "b" }));
    await p1;
    const a = await connectWith("fileKey=k-a&fileName=A&session=sa&durable=1");
    a.close();
    while (leader.getBridge().listConnectedFiles().length > 1) await settleLater();
    const found = await leader.getBridge().handleLocal("get_job", { requestKey: "k" }, "k-a");
    expect(JSON.stringify(found)).not.toContain(request.requestId);
    expect(found.error ?? "").toContain("disconnected");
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
      `requestKey "k" was already used for job ${request.requestId} with different parameters. That job is still running: wait for it with get_job, then inspect the file. Use a new requestKey for a different call, or call get_job with jobId ${request.requestId}.`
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

  /** Runs a keyed script with no fileKey in "first", then closes it and opens "second". */
  async function keyedRunThenSwapFiles(answer: boolean): Promise<{
    second: WebSocket;
    jobId: string;
  }> {
    const first = await connect("first");
    const frame = nextFrame(first);
    const p1 = leader
      .getBridge()
      .sendWithParams("run_script", undefined, { code: "1", requestKey: "k" });
    const request = await frame;
    if (answer) {
      first.send(JSON.stringify({ type: "run_script", requestId: request.requestId, data: "ok" }));
      await p1;
    } else {
      void p1.catch(() => {});
    }
    const bridge = leader.getBridge();
    first.close();
    for (let i = 0; i < 200 && bridge.listConnectedFiles().length > 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const second = await connect("second");
    return { second, jobId: request.requestId };
  }

  test("a keyed edit with no fileKey is refused when another file's job holds the key", async () => {
    const { second, jobId } = await keyedRunThenSwapFiles(true);
    const seen = countFrames(second);
    const refused = await leader
      .getBridge()
      .sendWithParams("run_script", undefined, { code: "1", requestKey: "k" })
      .catch((err: Error) => ({ error: err.message }));
    await settleLater();
    expect(seen.frames).toHaveLength(0);
    expect(refused.error).toContain(`job ${jobId}`);
    expect(refused.error).toContain('(fileKey "first")');
    expect(refused.error).toContain("nothing was sent");
    expect(refused.error).toContain('fileKey "first"');
    expect(leader.getBridge().jobs.list("second")).toHaveLength(0);
  });

  test("the refusal says to wait when the other file's job may still be running", async () => {
    const { second, jobId } = await keyedRunThenSwapFiles(false);
    const seen = countFrames(second);
    const refused = await leader
      .getBridge()
      .sendWithParams("run_script", undefined, { code: "1", requestKey: "k" })
      .catch((err: Error) => ({ error: err.message }));
    await settleLater();
    expect(seen.frames).toHaveLength(0);
    expect(refused.error).toContain(`job ${jobId}`);
    expect(refused.error).toContain("may still");
  });

  test("the same key with this file's fileKey runs here: keys are per file", async () => {
    const { second } = await keyedRunThenSwapFiles(true);
    const frame = nextFrame(second);
    const p2 = leader
      .getBridge()
      .sendWithParams("run_script", undefined, { code: "1", requestKey: "k" }, "second");
    const request = await frame;
    second.send(JSON.stringify({ type: "run_script", requestId: request.requestId, data: "ok" }));
    expect((await p2).error).toBeUndefined();
  });

  test("a search with no fileKey is not refused for another file's key: it edits nothing", async () => {
    const first = await connect("first");
    const frame = nextFrame(first);
    const p1 = leader
      .getBridge()
      .sendWithParams("search_design_system", undefined, { query: "x", requestKey: "s" });
    const request = await frame;
    first.send(
      JSON.stringify({ type: "search_design_system", requestId: request.requestId, data: [] })
    );
    await p1;
    first.close();
    const bridge = leader.getBridge();
    for (let i = 0; i < 200 && bridge.listConnectedFiles().length > 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const second = await connect("second");
    const next = nextFrame(second);
    const p2 = bridge.sendWithParams("search_design_system", undefined, {
      query: "x",
      requestKey: "s",
    });
    const again = await next;
    second.send(
      JSON.stringify({ type: "search_design_system", requestId: again.requestId, data: [] })
    );
    expect((await p2).error).toBeUndefined();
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
    record.endedAt -= RETENTION_MS;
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

  describe("a hash the handler supplies (import_html_layers)", () => {
    const HASH_A = "a".repeat(64);
    const HASH_B = "b".repeat(64);
    const importCall = (layers: unknown, relayParamsHash: string) =>
      leader
        .getBridge()
        .sendWithParams(
          "import_html_layers",
          undefined,
          { layers, relayParamsHash, requestKey: "k" },
          "target"
        );

    test("decides duplicates in place of the params, and never reaches the plugin", async () => {
      // A current plugin: an image table is refused on a socket older than 0.15.0.
      const target = await connect(`target&pluginVersion=${VERSION}`);
      const first = nextFrame(target);
      const p1 = importCall({ type: "FRAME", relayImages: { i0: "AA==" } }, HASH_A);
      const request = await first;
      expect(request.params).toEqual({ layers: { type: "FRAME", relayImages: { i0: "AA==" } } });
      target.send(
        JSON.stringify({ type: request.type, requestId: request.requestId, data: { n: 1 } })
      );
      await p1;
      // Same file, same agent params; an image failed to load this time, so the tree differs.
      const seen = countFrames(target);
      const dup = await importCall({ type: "FRAME" }, HASH_A);
      await settleLater();
      expect(seen.frames).toHaveLength(0);
      expect(dup.data).toEqual({ n: 1, duplicate: true });
    });

    test("a different hash with the same key is refused as different parameters", async () => {
      const target = await connect("target");
      const first = nextFrame(target);
      void importCall({ type: "FRAME" }, HASH_A).catch(() => {});
      const request = await first;
      const refused = await importCall({ type: "FRAME" }, HASH_B);
      expect(refused.error).toContain(
        `requestKey "k" was already used for job ${request.requestId} with different parameters`
      );
    });

    test("is stripped from an unkeyed call too", async () => {
      const target = await connect("target");
      const first = nextFrame(target);
      void leader
        .getBridge()
        .sendWithParams(
          "import_html_layers",
          undefined,
          { layers: { type: "FRAME" }, relayParamsHash: HASH_A },
          "target"
        )
        .catch(() => {});
      expect((await first).params).toEqual({ layers: { type: "FRAME" } });
    });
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
  // A plugin from 0.13 on, which names its run: only that run can take a lost job back. (One
  // that sends no session never re-attaches: its reconnect is another connection's token.)
  const connect = (fileKey: string): Promise<WebSocket> =>
    connectWith(`fileKey=${fileKey}&session=s1`);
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

  /** Puts a job past its 60-minute cap without moving the clock, so a drop stays recoverable. */
  function sentAnHourAgo(id: string): void {
    (leader.getBridge().jobs as any).jobs.get(id).createdAt -= ABSOLUTE_CEILING_MS;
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

  // The duplicate rule decides on arrival: a run whose key another open run holds is told to
  // re-key and closed, so it never files a hello under that key.
  test("a returning run told to re-key cannot re-attach its lost job under the key", async () => {
    const bridge = leader.getBridge();
    // Run s2 had a job when its socket dropped: lost, waiting for s2 to come back.
    const first = await connectWith("fileKey=dup&fileName=A&session=s2&durable=1");
    const received = frameOf(first);
    const result = bridge
      .sendWithParams("run_script", undefined, { code: "1" }, "dup")
      .catch(() => {});
    const { requestId: id } = await received;
    await closeAndWaitLost(first, id);
    // Meanwhile another run took the key, and is still open when s2 comes back.
    await connectSilent("fileKey=dup&fileName=A&session=s1&durable=1");
    const fresh = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=A&session=s2&durable=1`
    );
    sockets.push(fresh);
    const frames: Array<{ type?: string }> = [];
    fresh.on("message", (d) => frames.push(JSON.parse(d.toString())));
    const closed = new Promise<void>((resolve) => fresh.once("close", () => resolve()));
    await new Promise<void>((resolve, reject) => {
      fresh.once("open", resolve);
      fresh.once("error", reject);
    });
    if (fresh.readyState === WebSocket.OPEN) fresh.send(hello(id));
    await closed;
    await settled();
    expect(frames.some((frame) => frame.type === "relay-rekey")).toBe(true);
    // Still lost, never re-attached to the run that holds the key now.
    expect(bridge.jobs.get(id)!.state).toBe("lost");
    expect((bridge as any).pending.has(id)).toBe(false);
    await result;
  }, 10_000);

  test("a newcomer told to re-key leaves the key holder's pending job alone", async () => {
    // The key holder never answers pings, but its socket is open: the newcomer re-keys.
    await connectSilent("fileKey=dup&fileName=A&session=s1&durable=1");
    const bridge = leader.getBridge();
    bridge.sendWithParams("run_script", undefined, { code: "1" }, "dup").catch(() => {});
    await until(() => (bridge as any).pending.size > 0);
    const id = [...(bridge as any).pending.keys()][0] as string;
    const fresh = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=A&session=s2&durable=1`
    );
    sockets.push(fresh);
    const closed = new Promise<void>((resolve) => fresh.once("close", () => resolve()));
    await new Promise<void>((resolve, reject) => {
      fresh.once("open", resolve);
      fresh.once("error", reject);
    });
    // A new run can't be running the old run's job: its claim changes nothing.
    if (fresh.readyState === WebSocket.OPEN) fresh.send(hello(id));
    await closed;
    await settled();
    expect(bridge.jobs.get(id)!.state).toBe("running");
    expect((bridge as any).pending.has(id)).toBe(true);
  }, 10_000);

  test("the original session keeps its jobs when it reconnects after a second window is re-keyed", async () => {
    // Run s1's first socket never answers pings, and its job is pending on it. A second window
    // (s2) takes the key at once and is re-keyed; s1 then reconnects with the same session.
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

  // A hung script's plugin still answers hellos: reconnecting must not keep it alive.
  test("a re-attached job that never reported progress ends at its 15 minutes", async () => {
    const { target, id } = await startJob();
    const bridge = leader.getBridge();
    const startedAt = bridge.jobs.get(id)!.createdAt;
    setSystemTime(startedAt + HARD_CEILING_MS - 1_000);
    try {
      await closeAndWaitLost(target, id);
      const next = await connect("target");
      next.send(hello(id));
      await until(() => bridge.jobs.get(id)!.state !== "lost");
      setSystemTime(startedAt + HARD_CEILING_MS + 1);
      (bridge as any).pending.get(id).rescheduleCeiling(0);
      await until(() => bridge.jobs.get(id)!.state === "failed");
      expect(bridge.jobs.get(id)!.reason).toContain("exceeded 15 minutes");
    } finally {
      setSystemTime();
    }
  });

  test("re-attaching puts the hard ceiling back, and a job that was working stays alive past it", async () => {
    const { target, id } = await startJob();
    target.send(JSON.stringify({ type: "relay-progress", jobId: id, progress: { done: 1 } }));
    await until(() => leader.getBridge().jobs.get(id)!.progress !== undefined);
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
      // It was reporting when it was lost, so it has a fresh window from the hello on.
      expect(bridge.jobs.get(id)!.state).toBe("running");
    } finally {
      spy.mockRestore();
    }
  });

  // Silent to 14:59, gone for two seconds: the first report after its 15 minutes are up comes too
  // late to extend them, even though it arrives before the ceiling's own timer runs.
  test("a silent job's first progress past 15 minutes, after a drop, doesn't revive it", async () => {
    const { target, id } = await startJob();
    const bridge = leader.getBridge();
    const start = Date.now();
    try {
      setSystemTime(start + HARD_CEILING_MS - 1_000);
      await closeAndWaitLost(target, id);
      const next = await connect("target");
      setSystemTime(start + HARD_CEILING_MS + 1_000);
      next.send(JSON.stringify({ type: "relay-progress", jobId: id, progress: { done: 1 } }));
      await until(() => !["lost", "running"].includes(bridge.jobs.get(id)!.state));
      const job = bridge.jobs.get(id)!;
      expect(job.state).toBe("failed");
      expect(job.reason).toContain("exceeded 15 minutes");
      expect((bridge as any).pending.has(id)).toBe(false);
    } finally {
      setSystemTime();
    }
  });

  test("a job reporting until a drop across its 15 minutes is revived by its next progress", async () => {
    const { target, id } = await startJob();
    const bridge = leader.getBridge();
    const start = Date.now();
    try {
      setSystemTime(start + HARD_CEILING_MS - 30_000);
      target.send(JSON.stringify({ type: "relay-progress", jobId: id, progress: { done: 1 } }));
      await until(() => bridge.jobs.get(id)!.progress !== undefined);
      setSystemTime(start + HARD_CEILING_MS - 1_000);
      await closeAndWaitLost(target, id);
      const next = await connect("target");
      setSystemTime(start + HARD_CEILING_MS + 1_000);
      next.send(JSON.stringify({ type: "relay-progress", jobId: id, progress: { done: 2 } }));
      await until(() => bridge.jobs.get(id)!.state !== "lost");
      await settled();
      expect(bridge.jobs.get(id)!.state).toBe("running");
      expect(bridge.jobs.get(id)!.progress?.done).toBe(2);
    } finally {
      setSystemTime();
    }
  });

  test("a re-attached job that goes quiet still hits the ceiling", async () => {
    const { target, id } = await startJob();
    target.send(JSON.stringify({ type: "relay-progress", jobId: id, progress: { done: 1 } }));
    await until(() => leader.getBridge().jobs.get(id)!.progress !== undefined);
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

  test("a hello marks a job released while the socket was down", async () => {
    const { target, id } = await startJob();
    const bridge = leader.getBridge();
    await closeAndWaitLost(target, id);
    const back = await connect("target");
    back.send(
      JSON.stringify({
        type: "relay-hello",
        running: [
          { requestId: id, type: "run_script", startedAt: 1, queuePosition: 0, released: true },
        ],
      })
    );
    await until(() => bridge.jobs.get(id)!.state !== "lost");
    expect(bridge.jobs.get(id)!.state).toBe("running");
    const jobs = bridge.describeConnections().find((f) => f.fileKey === "target")!.jobs;
    expect(jobs).toEqual({ queued: 0 });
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
    next.send(answer(id, { error: "Cancelled by request", code: "cancelled" }));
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
    next.send(answer(id, { error: "Cancelled by request", code: "cancelled" }));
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
  async function lostOn(query: string, requestKey?: string) {
    const target = await connectWith(query);
    const received = frameOf(target);
    const bridge = leader.getBridge();
    const params = { code: "1", ...(requestKey ? { requestKey } : {}) };
    bridge.sendWithParams("run_script", undefined, params, "target").catch(() => {});
    const { requestId: id } = await received;
    await closeAndWaitLost(target, id);
    return { id, bridge };
  }

  // A request forwarded just before the socket dropped can start after the reconnect's hello:
  // the same run's later word on it re-attaches it.
  test("progress from the same run re-attaches a job its hello left out", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    const next = await connectWith("fileKey=target&session=s1&durable=1");
    next.send(JSON.stringify({ type: "relay-hello", running: [] }));
    await settled();
    next.send(JSON.stringify({ type: "relay-progress", jobId: id, progress: { done: 1 } }));
    await until(() => bridge.jobs.get(id)!.state !== "lost");
    expect(bridge.jobs.get(id)!.state).toBe("running");
    expect((bridge as any).pending.has(id)).toBe(true);
    expect(lostOf().has(id)).toBe(false);
  });

  test("a job lost past the 60-minute cap never settles from a replayed answer", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    const next = await connectWith("fileKey=target&session=s1&durable=1");
    // Sent an hour ago, and lost only just now: still inside its recovery window.
    sentAnHourAgo(id);
    next.send(answer(id, { data: "late" }));
    await until(() => bridge.jobs.get(id)!.state !== "lost");
    const job = bridge.jobs.get(id)!;
    expect(job.state).toBe("failed");
    // When it started is unknown, so the reason claims no running time.
    expect(job.reason).toContain("answer arrived after the 60-minute limit");
    expect(job.reason).not.toContain("ran for");
    expect(lostOf().has(id)).toBe(false);
  });

  test("a hello past the 60-minute cap never re-attaches a lost job", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    const next = await connectWith("fileKey=target&session=s1&durable=1");
    sentAnHourAgo(id);
    expect(lostOf().has(id)).toBe(true);
    next.send(hello(id));
    await until(() => bridge.jobs.get(id)!.state !== "lost");
    expect(bridge.jobs.get(id)!.state).toBe("failed");
    expect((bridge as any).pending.has(id)).toBe(false);
  });

  // Only the socket now serving the file may move a job: a late frame from the one it replaced
  // must never take the job back, or that socket's close would lose it.
  test("a hello or progress from a replaced socket never takes a job back", async () => {
    const a = await connectWith("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    const received = frameOf(a);
    bridge.sendWithParams("run_script", undefined, { code: "1" }, "target").catch(() => {});
    const { requestId: id } = await received;
    // A is closing but its close has not arrived, so B replaces it without closing it.
    const wsA = (bridge as any).connections.get("target").ws;
    Object.defineProperty(wsA, "readyState", { get: () => WebSocket.CLOSING });
    wsA.close = () => {};
    const b = await connectWith("fileKey=target&session=s1&durable=1");
    b.send(hello(id));
    await settled();
    const wsB = (bridge as any).connections.get("target").ws;
    expect((bridge as any).pending.get(id).ws).toBe(wsB);
    // A's late frames.
    a.send(hello(id));
    a.send(JSON.stringify({ type: "relay-progress", jobId: id, progress: { done: 1 } }));
    await settled();
    expect((bridge as any).pending.get(id).ws).toBe(wsB);
    a.terminate();
    await settled();
    expect(bridge.jobs.get(id)!.state).toBe("running");
    expect((bridge as any).pending.get(id).ws).toBe(wsB);
  });

  test("an answer past the 60-minute cap never settles a live job", async () => {
    const { target, id } = await startJob();
    const bridge = leader.getBridge();
    setSystemTime(Date.now() + ABSOLUTE_CEILING_MS + 1_000);
    try {
      target.send(answer(id, { data: "late" }));
      await until(() => !["running", "stalled"].includes(bridge.jobs.get(id)!.state));
      const job = bridge.jobs.get(id)!;
      expect(job.state).toBe("failed");
      expect(job.reason).toContain("60-minute limit");
      expect((bridge as any).pending.has(id)).toBe(false);
    } finally {
      setSystemTime();
    }
  });

  test("a running job that reconnects past the cap ends and gets the cancel, pinned to its run", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    const next = await connectWith("fileKey=target&session=s1&durable=1");
    const frames: Array<{ type?: string; params?: { jobId?: string } }> = [];
    next.on("message", (d) => frames.push(JSON.parse(d.toString())));
    sentAnHourAgo(id);
    expect(lostOf().has(id)).toBe(true);
    next.send(hello(id));
    await until(() => frames.some((f) => f.type === "cancel_job"));
    expect(frames.find((f) => f.type === "cancel_job")!.params?.jobId).toBe(id);
    expect(bridge.jobs.get(id)!.state).toBe("failed");
    expect(bridge.jobs.get(id)!.reason).toContain("60-minute limit");
  });

  test("a job a reconnect's hello shows still queued past the cap ends with the queue's reason", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    const next = await connectWith("fileKey=target&session=s1&durable=1");
    sentAnHourAgo(id);
    expect(lostOf().has(id)).toBe(true);
    next.send(
      JSON.stringify({
        type: "relay-hello",
        running: [{ requestId: id, type: "run_script", startedAt: 1, queuePosition: 2 }],
      })
    );
    await until(() => bridge.jobs.get(id)!.state !== "lost");
    expect(bridge.jobs.get(id)!.state).toBe("failed");
    expect(bridge.jobs.get(id)!.reason).toContain("Waited in the queue");
  });

  test("progress with nothing usable in it never re-attaches a lost job", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    const next = await connectWith("fileKey=target&session=s1&durable=1");
    next.send(JSON.stringify({ type: "relay-progress", jobId: id, progress: {} }));
    await settled();
    expect(bridge.jobs.get(id)!.state).toBe("lost");
    expect(lostOf().has(id)).toBe(true);
  });

  // A lost job the plugin may still answer is not finished business: the per-file limit keeps
  // it, so a keyed retry finds it instead of running the edit again.
  test("the per-file limit never evicts a lost job that can still be recovered", async () => {
    const bridge = new Bridge(undefined, new JobStore({ perFileLimit: 1, maxRecords: 1 }));
    const job = (jobId: string) =>
      bridge.jobs.create({
        jobId,
        tool: "run_script",
        fileKey: "f",
        fileName: "F",
        paramsHash: jobId,
        preview: "",
      });
    try {
      job("j1");
      bridge.jobs.fail("j1", "lost", "Plugin disconnected");
      (bridge as any).lostPending.set("j1", { pending: {}, timer: undefined });
      job("j2");
      bridge.jobs.settle("j2", { type: "run_script", requestId: "j2", data: 1 });
      bridge.jobs.sweep();
      expect(bridge.jobs.get("j1")?.state).toBe("lost");
      // No longer recoverable: the next trim may take it.
      (bridge as any).lostPending.delete("j1");
      bridge.jobs.sweep();
      expect(bridge.jobs.get("j1")).toBeUndefined();
      expect(bridge.jobs.get("j2")?.state).toBe("done");
    } finally {
      bridge.close();
    }
  });

  // Past the 5-minute recovery window the answer is no longer kept, but a script that reports in
  // after its cap is still asked to stop.
  test("a job that reports in after its recovery window and its cap gets the pinned cancel", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    (bridge as any).expireLost(id);
    expect(lostOf().has(id)).toBe(false);
    const next = await connectWith("fileKey=target&session=s1&durable=1");
    const frames: Array<{ type?: string; params?: { jobId?: string } }> = [];
    next.on("message", (d) => frames.push(JSON.parse(d.toString())));
    setSystemTime(Date.now() + ABSOLUTE_CEILING_MS + 1_000);
    try {
      next.send(hello(id));
      await until(() => frames.some((f) => f.type === "cancel_job"));
      expect(frames.find((f) => f.type === "cancel_job")!.params?.jobId).toBe(id);
      expect(bridge.jobs.get(id)!.state).toBe("failed");
    } finally {
      setSystemTime();
    }
  });

  test("progress from the replacement socket takes a job still pending on the one it replaced", async () => {
    const a = await connectWith("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    const received = frameOf(a);
    bridge.sendWithParams("run_script", undefined, { code: "1" }, "target").catch(() => {});
    const { requestId: id } = await received;
    const wsA = (bridge as any).connections.get("target").ws;
    Object.defineProperty(wsA, "readyState", { get: () => WebSocket.CLOSING });
    wsA.close = () => {};
    const b = await connectWith("fileKey=target&session=s1&durable=1");
    b.send(JSON.stringify({ type: "relay-hello", running: [] }));
    b.send(JSON.stringify({ type: "relay-progress", jobId: id, progress: { done: 1 } }));
    await settled();
    const wsB = (bridge as any).connections.get("target").ws;
    expect((bridge as any).pending.get(id).ws).toBe(wsB);
    a.terminate();
    await settled();
    expect(bridge.jobs.get(id)!.state).toBe("running");
  });

  test("work reported after the cap by a job last seen queued gets no queue reason", async () => {
    const target = await connectWith("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    const received = frameOf(target);
    bridge.sendWithParams("run_script", undefined, { code: "1" }, "target").catch(() => {});
    const { requestId: id } = await received;
    target.send(
      JSON.stringify({ type: "relay-progress", jobId: id, progress: { queuePosition: 1 } })
    );
    await until(() => bridge.jobs.get(id)!.state === "queued");
    await closeAndWaitLost(target, id);
    const next = await connectWith("fileKey=target&session=s1&durable=1");
    setSystemTime(Date.now() + ABSOLUTE_CEILING_MS + 1_000);
    try {
      next.send(
        JSON.stringify({ type: "relay-progress", jobId: id, progress: { done: 50, total: 100 } })
      );
      await until(() => bridge.jobs.get(id)!.state !== "lost");
      const job = bridge.jobs.get(id)!;
      expect(job.state).toBe("failed");
      expect(job.reason).not.toContain("Waited in the queue");
      expect(job.reason).toContain("60-minute limit");
    } finally {
      setSystemTime();
    }
  });

  test("a job's cap, its wire deadline and its record share one start time", async () => {
    const { id } = await startJob();
    const bridge = leader.getBridge();
    const job = bridge.jobs.get(id)!;
    expect((bridge as any).pending.get(id).capAt).toBe(job.createdAt + ABSOLUTE_CEILING_MS);
  });

  // Reported in after its recovery window but before its cap: a cap check is armed for it,
  // pinned to its run, and its answer (the run's word that it finished) disarms it.
  test("a job that reports in after its recovery window but before its cap still gets the cap's cancel", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    (bridge as any).expireLost(id);
    const next = await connectWith("fileKey=target&session=s1&durable=1");
    const frames: Array<{ type?: string; params?: { jobId?: string } }> = [];
    next.on("message", (d) => frames.push(JSON.parse(d.toString())));
    next.send(hello(id));
    await until(() => (bridge as any).expiredLost.get(id)?.timer !== undefined);
    setSystemTime(Date.now() + ABSOLUTE_CEILING_MS + 1_000);
    try {
      (bridge as any).expiredCapDue(id);
      await until(() => frames.some((f) => f.type === "cancel_job"));
      expect(frames.find((f) => f.type === "cancel_job")!.params?.jobId).toBe(id);
      expect(bridge.jobs.get(id)!.state).toBe("failed");
    } finally {
      setSystemTime();
    }
  });

  test("an expired job's answer disarms its cap check", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    (bridge as any).expireLost(id);
    const next = await connectWith("fileKey=target&session=s1&durable=1");
    next.send(hello(id));
    await until(() => (bridge as any).expiredLost.get(id)?.timer !== undefined);
    next.send(answer(id, { data: "finished" }));
    await until(() => !(bridge as any).expiredLost.has(id));
  });

  // A new run may be a copy in another window: the old run's expired jobs keep their cap check
  // and cancel retries, which only ever reach that run.
  test("a new run's hello leaves the old run's expired jobs to that run", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    (bridge as any).expireLost(id);
    expect((bridge as any).expiredLost.has(id)).toBe(true);
    const next = await connectWith("fileKey=target&session=s2&durable=1");
    next.send(JSON.stringify({ type: "relay-hello", running: [] }));
    await settled();
    expect((bridge as any).expiredLost.has(id)).toBe(true);
  });

  // The cap's check fired while the run was unreachable: its cancel went nowhere, so the record
  // stays and the run's next report from a socket that serves it gets the cancel again.
  test("an expired job's cap cancel is retried when its run reconnects after the cap", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    (bridge as any).expireLost(id);
    const back = await connectWith("fileKey=target&session=s1&durable=1");
    back.send(hello(id));
    await until(() => (bridge as any).expiredLost.get(id)?.timer !== undefined);
    back.close();
    await until(() => !(bridge as any).connections.has("target"));
    setSystemTime(Date.now() + ABSOLUTE_CEILING_MS + 1_000);
    try {
      (bridge as any).expiredCapDue(id);
      expect(bridge.jobs.get(id)!.state).toBe("failed");
      expect((bridge as any).expiredLost.has(id)).toBe(true);
      const again = await connectWith("fileKey=target&session=s1&durable=1");
      const frames: Array<{ type?: string; params?: { jobId?: string } }> = [];
      again.on("message", (d) => frames.push(JSON.parse(d.toString())));
      again.send(hello(id));
      await until(() => frames.some((f) => f.type === "cancel_job"));
      expect(frames.find((f) => f.type === "cancel_job")!.params?.jobId).toBe(id);
      // One cancel per socket: a progress frame on the same socket does not repeat it.
      again.send(JSON.stringify({ type: "relay-progress", jobId: id, progress: { done: 2 } }));
      await settled();
      expect(frames.filter((f) => f.type === "cancel_job")).toHaveLength(1);
    } finally {
      setSystemTime();
    }
  });

  test("an expired job's kept cap record is bounded in time", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    (bridge as any).expireLost(id);
    setSystemTime(Date.now() + ABSOLUTE_CEILING_MS + 1_000);
    try {
      (bridge as any).expiredCapDue(id);
      expect((bridge as any).expiredLost.has(id)).toBe(true);
      expect((bridge as any).expiredLost.get(id).timer).toBeDefined();
    } finally {
      setSystemTime();
    }
  });

  // Re-attached just past its cap (inside the recovery window): its one cancel may be lost with
  // that socket, so the run is asked again on the next socket it reports from.
  test("a job ended at re-attach past its cap is asked to stop again on the next socket", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    sentAnHourAgo(id);
    expect(lostOf().has(id)).toBe(true);
    const first = await connectWith("fileKey=target&session=s1&durable=1");
    const firstFrames: Array<{ type?: string }> = [];
    first.on("message", (d) => firstFrames.push(JSON.parse(d.toString())));
    first.send(hello(id));
    await until(() => firstFrames.some((f) => f.type === "cancel_job"));
    expect(bridge.jobs.get(id)!.state).toBe("failed");
    first.close();
    await until(() => !(bridge as any).connections.has("target"));
    const second = await connectWith("fileKey=target&session=s1&durable=1");
    const frames: Array<{ type?: string; params?: { jobId?: string } }> = [];
    second.on("message", (d) => frames.push(JSON.parse(d.toString())));
    second.send(hello(id));
    await until(() => frames.some((f) => f.type === "cancel_job"));
    expect(frames.find((f) => f.type === "cancel_job")!.params?.jobId).toBe(id);
  });

  // The ceiling ended it first; then the plugin answered that its work never started. That is
  // the truth about the job: it stays failed (the cap holds), with the plugin's words.
  /** A job the ceiling ended (past its cap), its cancel kept for retries; returns its socket. */
  async function cappedJob() {
    const target = await connectWith("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    const received = frameOf(target);
    bridge.sendWithParams("run_script", undefined, { code: "1" }, "target").catch(() => {});
    const { requestId: id } = await received;
    const frames: Array<{ type?: string }> = [];
    target.on("message", (d) => frames.push(JSON.parse(d.toString())));
    setSystemTime(Date.now() + ABSOLUTE_CEILING_MS + 1_000);
    (bridge as any).pending.get(id).rescheduleCeiling(0);
    await until(() => bridge.jobs.get(id)!.state === "failed");
    await until(() => frames.some((f) => f.type === "cancel_job"));
    return { target, id, bridge };
  }

  // The words alone prove nothing: a script can throw them. Only the plugin's code counts.
  test("a script's own \"Not run\" error after the ceiling keeps the ceiling's warning", async () => {
    try {
      const { target, id, bridge } = await cappedJob();
      for (const code of [undefined, "tool-error"]) {
        target.send(
          JSON.stringify({
            type: "run_script",
            requestId: id,
            error: "Not run: its deadline passed before it started.",
            ...(code ? { code } : {}),
          })
        );
      }
      await settled();
      expect(bridge.jobs.get(id)!.reason).toContain("ran for");
    } finally {
      setSystemTime();
    }
  });

  // A reply of another type (or from another run) names some other call: it neither ends the
  // kept cancel retries nor corrects the reason.
  test("a wrong-type reply leaves a capped job's cancel retries and reason alone", async () => {
    try {
      const { target, id, bridge } = await cappedJob();
      target.send(
        JSON.stringify({
          type: "get_node",
          requestId: id,
          error: "Not run: x",
          code: "not-started",
        })
      );
      await settled();
      expect((bridge as any).expiredLost.has(id)).toBe(true);
      expect(bridge.jobs.get(id)!.reason).toContain("ran for");
      expect(bridge.jobs.get(id)!.endedAt).toBeUndefined();
    } finally {
      setSystemTime();
    }
  });

  // A socket without a session (an older plugin's) that took the file's key is another run: it
  // can neither take the lost job back nor settle it.
  test("a sessionless socket's hello does not re-attach another run's lost job", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    const other = await connectWith("fileKey=target&durable=1");
    other.send(hello(id));
    other.send(JSON.stringify({ type: "relay-progress", jobId: id, progress: { done: 1 } }));
    await settled();
    expect(bridge.jobs.get(id)!.state).toBe("lost");
    expect((bridge as any).lostPending.has(id)).toBe(true);
  });

  test("a sessionless socket's answer does not settle another run's job", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    const other = await connectWith("fileKey=target&durable=1");
    other.send(JSON.stringify({ type: "run_script", requestId: id, data: "not mine" }));
    await settled();
    expect(bridge.jobs.get(id)!.state).toBe("lost");
    // Its own run, back on the file, still can.
    other.close();
    await until(() => !(bridge as any).connections.has("target"));
    const back = await connectWith("fileKey=target&session=s1&durable=1");
    back.send(JSON.stringify({ type: "run_script", requestId: id, data: "mine" }));
    await until(() => bridge.jobs.get(id)!.state === "done");
  });

  test("a socket without a session still answers its own calls", async () => {
    const legacy = await connectWith("fileKey=target");
    const bridge = leader.getBridge();
    const received = frameOf(legacy);
    const call = bridge.sendWithParams("run_script", undefined, { code: "1" }, "target");
    const { requestId: id } = await received;
    legacy.send(JSON.stringify({ type: "run_script", requestId: id, data: "ok" }));
    expect((await call).data).toBe("ok");
  });

  /**
   * A job of run s1 lost with its socket; a copy of the file (s2) took the key, saying hello with
   * nothing running as the panel does on open; s1 came back, was told to re-key, and is now on
   * target-w1. Returns the moved socket and the frames each socket received.
   */
  async function rekeyedRun(params: Record<string, unknown> = { code: "1" }) {
    const first = await connectWith("fileKey=target&session=s1&durable=1&settledAcks=1");
    const received = frameOf(first);
    const bridge = leader.getBridge();
    bridge.sendWithParams("run_script", undefined, params, "target").catch(() => {});
    const { requestId: id } = await received;
    await closeAndWaitLost(first, id);
    const copy = await connectWith("fileKey=target&session=s2&durable=1&settledAcks=1");
    const copyFrames: Array<{ type?: string; requestId?: string; jobId?: string }> = [];
    copy.on("message", (d) => copyFrames.push(JSON.parse(d.toString())));
    copy.send(JSON.stringify({ type: "relay-hello", running: [] }));
    await settled();
    const refused = await connectWith("fileKey=target&session=s1&durable=1&settledAcks=1");
    const types: string[] = [];
    refused.on("message", (d) => types.push(JSON.parse(d.toString()).type));
    await new Promise<void>((resolve) => refused.once("close", () => resolve()));
    expect(types).toEqual(["relay-rekey"]);
    const moved = await connectWith(
      "fileKey=target-w1&session=s1&durable=0&keyReason=duplicate&settledAcks=1"
    );
    const frames: Array<{ type?: string; requestId?: string; jobId?: string; params?: any }> = [];
    moved.on("message", (d) => frames.push(JSON.parse(d.toString())));
    return { id, bridge, copy, copyFrames, moved, frames };
  }

  // A copy's hello can't be told from a relaunch's: the run's job stays recoverable, and its run
  // answers it from the new key.
  test("an idle copy's hello leaves a lost job to its run, which settles it from its new key", async () => {
    const { id, bridge, moved, frames } = await rekeyedRun();
    expect(bridge.jobs.get(id)!.state).toBe("lost");
    expect(bridge.jobs.get(id)!.reason).toBe(RELAUNCHED_REASON);
    moved.send(JSON.stringify({ type: "run_script", requestId: id, data: "recovered" }));
    await until(() => bridge.jobs.get(id)!.state === "done");
    // Its panel hears the job is settled, so it stops resending the answer.
    await until(() => frames.some((f) => f.type === "relay-settled" && f.jobId === id));
  });

  test("a re-keyed run's re-attached job is cancelled, and shown, where the run is", async () => {
    const { id, bridge, moved, frames, copyFrames } = await rekeyedRun();
    moved.send(hello(id));
    await until(() => bridge.jobs.get(id)!.state === "running");
    expect((bridge as any).fileJobs("target-w1").running?.jobId).toBe(id);
    expect((bridge as any).fileJobs("target").running).toBeUndefined();
    const cancel = bridge.handleLocal("cancel_job", { jobId: id });
    await until(() => frames.some((f) => f.type === "cancel_job"));
    const request = frames.find((f) => f.type === "cancel_job")!;
    moved.send(
      JSON.stringify({
        type: "cancel_job",
        requestId: request.requestId,
        data: { jobId: id, outcome: "too-late" },
      })
    );
    await cancel;
    expect(copyFrames.some((f) => f.type === "cancel_job")).toBe(false);
  });

  // The key the job was sent to is the copy's by now, and both files share a name.
  test("a cancel naming the copy's key, or a name both files share, is not sent", async () => {
    const { id, bridge, moved, frames, copyFrames } = await rekeyedRun();
    moved.send(hello(id));
    await until(() => bridge.jobs.get(id)!.state === "running");
    const { fileName } = bridge.jobs.get(id)!;
    for (const asked of ["target", fileName]) {
      const wrong = await bridge.handleLocal("cancel_job", { jobId: id }, asked);
      expect(wrong.error).toContain("no cancel was sent");
      expect(wrong.error).toContain('pass fileKey "target-w1", or none');
    }
    await settled();
    expect([...frames, ...copyFrames].some((f) => f.type === "cancel_job")).toBe(false);
    const right = bridge.handleLocal("cancel_job", { jobId: id }, "target-w1");
    await until(() => frames.some((f) => f.type === "cancel_job"));
    const { requestId } = frames.find((f) => f.type === "cancel_job")!;
    moved.send(
      JSON.stringify({ type: "cancel_job", requestId, data: { jobId: id, outcome: "cancelled" } })
    );
    expect((await right).data).toMatchObject({ jobId: id, cancelRequested: true });
  });

  test("a file's job list holds its own run's jobs, and every row says whose it is", async () => {
    const { id, bridge, copy } = await rekeyedRun();
    copy.on("message", () => {});
    bridge.sendWithParams("run_script", undefined, { code: "2" }, "target").catch(() => {});
    await settled();
    type Row = { jobId: string; fileKey: string; fileName: string; otherRun?: boolean };
    const rows = async (key?: string) =>
      ((await bridge.handleLocal("get_job", {}, key)).data as { jobs: Row[] }).jobs;
    const ofCopy = await rows("target");
    expect(ofCopy.map((row) => row.jobId)).not.toContain(id);
    expect(ofCopy.map((row) => row.fileKey)).toEqual(["target"]);
    expect((await rows("target-w1")).map((row) => row.jobId)).toEqual([id]);
    const all = await rows();
    expect(all.map((row) => row.fileKey)).toEqual(["target", "target-w1"]);
    expect(all.every((row) => typeof row.fileName === "string")).toBe(true);
    expect(all.some((row) => row.otherRun)).toBe(false);
  });

  test("a job from another run under the key open now is marked in the list", async () => {
    const first = await connectWith("fileKey=target&session=s1&durable=1");
    const received = frameOf(first);
    const bridge = leader.getBridge();
    bridge.sendWithParams("run_script", undefined, { code: "1" }, "target").catch(() => {});
    const { requestId: id } = await received;
    await closeAndWaitLost(first, id);
    await connectWith("fileKey=target&session=s2&durable=1");
    const { data } = await bridge.handleLocal("get_job", {}, "target");
    expect((data as { jobs: unknown[] }).jobs).toMatchObject([{ jobId: id, otherRun: true }]);
  });

  // A copy lacks the job's edits, so finding them missing there must not lead to a retry.
  test("every word on a job of unknown outcome has the open file checked for a copy", async () => {
    const { id, bridge } = await rekeyedRun({ code: "1", requestKey: "k" });
    const got = (await bridge.handleLocal("get_job", { jobId: id })).data as {
      reason: string;
      message: string;
    };
    expect(got.reason).toContain("not a copy of it");
    expect(got.message).toContain("not a copy of it");
    const retry = await bridge.sendWithParams(
      "run_script",
      undefined,
      { code: "1", requestKey: "k" },
      "target"
    );
    expect(retry.error).toContain("not a copy of it");
    const unknown = (await bridge.handleLocal("get_job", { jobId: "gone" })).data as {
      reason: string;
    };
    expect(unknown.reason).toContain("not a copy of it");
  });

  test("a re-keyed run's job that reaches its ceiling is asked to stop where the run is", async () => {
    const { id, bridge, moved, frames, copyFrames } = await rekeyedRun();
    moved.send(hello(id));
    await until(() => bridge.jobs.get(id)!.state === "running");
    setSystemTime(Date.now() + ABSOLUTE_CEILING_MS + 1_000);
    try {
      (bridge as any).pending.get(id).rescheduleCeiling(0);
      await until(() => bridge.jobs.get(id)!.state === "failed");
      await until(() => frames.some((f) => f.type === "cancel_job"));
      expect(frames.find((f) => f.type === "cancel_job")!.params?.jobId).toBe(id);
      expect(copyFrames.some((f) => f.type === "cancel_job")).toBe(false);
    } finally {
      setSystemTime();
    }
  });

  test("a re-keyed run's first hello after the cap gets its cancel where the run is", async () => {
    const { id, bridge, moved, frames, copyFrames } = await rekeyedRun();
    sentAnHourAgo(id);
    expect(lostOf().has(id)).toBe(true);
    moved.send(hello(id));
    await until(() => bridge.jobs.get(id)!.state === "failed");
    await until(() => frames.some((f) => f.type === "cancel_job"));
    expect(copyFrames.some((f) => f.type === "cancel_job")).toBe(false);
  });

  // list_files now shows the run under its new key: a keyed retry there must find the job, not
  // run the edit again.
  test("a keyed retry on a re-keyed run's new key finds its job", async () => {
    const { id, bridge, moved, frames } = await rekeyedRun({ code: "1", requestKey: "k" });
    moved.send(JSON.stringify({ type: "run_script", requestId: id, data: { ok: true } }));
    await until(() => bridge.jobs.get(id)!.state === "done");
    const byKey = await bridge.handleLocal("get_job", { requestKey: "k" }, "target-w1");
    expect((byKey.data as { jobId?: string }).jobId).toBe(id);
    const sent = frames.length;
    const retry = await bridge.sendWithParams(
      "run_script",
      undefined,
      { code: "1", requestKey: "k" },
      "target-w1"
    );
    expect(retry.data).toEqual({ ok: true, duplicate: true });
    await settled();
    expect(frames.slice(sent).some((f) => f.type === "run_script")).toBe(false);
    // The original key finds it too.
    expect(bridge.jobs.findByKey("target", "k")?.jobId).toBe(id);
  });

  // The run's new key is usable the moment it connects: its jobs are found there before it says
  // anything, so a keyed retry there never runs the edit again.
  test("a re-keyed run's jobs are found under its new key before its first frame", async () => {
    const { id, bridge, frames } = await rekeyedRun({ code: "1", requestKey: "k" });
    const byKey = await bridge.handleLocal("get_job", { requestKey: "k" }, "target-w1");
    expect((byKey.data as { jobId?: string }).jobId).toBe(id);
    // get_job names the key the run is on now, which follow-up calls must use.
    const got = await bridge.handleLocal("get_job", { jobId: id });
    expect((got.data as { fileKey?: string }).fileKey).toBe("target-w1");
    const sent = frames.length;
    const retry = await bridge.sendWithParams(
      "run_script",
      undefined,
      { code: "1", requestKey: "k" },
      "target-w1"
    );
    expect(
      (retry.data as { duplicate?: boolean } | undefined)?.duplicate ?? retry.error
    ).toBeTruthy();
    expect(retry.requestId).toBe(id);
    await settled();
    expect(frames.slice(sent).some((f) => f.type === "run_script")).toBe(false);
  });

  test("a job its run finished before the re-key is found under the run's new key", async () => {
    const first = await connectWith("fileKey=target&session=s1&durable=1");
    const received = frameOf(first);
    const bridge = leader.getBridge();
    const call = bridge.sendWithParams(
      "run_script",
      undefined,
      { code: "1", requestKey: "k" },
      "target"
    );
    const { requestId: id } = await received;
    first.send(JSON.stringify({ type: "run_script", requestId: id, data: { ok: true } }));
    await call;
    first.close();
    await until(() => !(bridge as any).connections.has("target"));
    await connectWith("fileKey=target&session=s2&durable=1");
    const refused = await connectWith("fileKey=target&session=s1&durable=1");
    await new Promise<void>((resolve) => refused.once("close", () => resolve()));
    const moved = await connectWith("fileKey=target-w1&session=s1&durable=0&keyReason=duplicate");
    const frames: Array<{ type?: string }> = [];
    moved.on("message", (d) => frames.push(JSON.parse(d.toString())));
    const retry = await bridge.sendWithParams(
      "run_script",
      undefined,
      { code: "1", requestKey: "k" },
      "target-w1"
    );
    expect(retry.data).toEqual({ ok: true, duplicate: true });
    await settled();
    expect(frames.some((f) => f.type === "run_script")).toBe(false);
  });

  // One request that answers only from the record: no stored job means nothing is sent, and a
  // moved job's answer is labelled with the key its run is on now.
  test("a storedOnly call answers from the record, where the run is, or sends nothing", async () => {
    const stored = { exact: true, storedOnly: true };
    const local = { kind: "local" as const };
    const bridge = leader.getBridge();
    const miss = await bridge.sendWithParams(
      "run_script",
      undefined,
      { code: "1", requestKey: "nope" },
      "target",
      undefined,
      local,
      stored
    );
    expect(miss.code).toBe("no-stored-job");
    const { id, moved, frames } = await rekeyedRun({ code: "1", requestKey: "k" });
    moved.send(JSON.stringify({ type: "run_script", requestId: id, data: { ok: true } }));
    await until(() => bridge.jobs.get(id)!.state === "done");
    const sent = frames.length;
    const hit = await bridge.sendWithParams(
      "run_script",
      undefined,
      { code: "1", requestKey: "k" },
      "target",
      undefined,
      local,
      stored
    );
    expect(hit.fileKey).toBe("target-w1");
    expect(hit.data).toEqual({ ok: true, duplicate: true });
    // The caller sees only the data and the notice: it must name the file the ids are in.
    expect(hit.notice).toContain('"target-w1"');
    const byOldKey = await bridge.handleLocal("get_job", { requestKey: "k" }, "target");
    expect(byOldKey.notice).toContain('"target-w1"');
    const byNewKey = await bridge.handleLocal("get_job", { requestKey: "k" }, "target-w1");
    expect(byNewKey.notice).toBeUndefined();
    await settled();
    expect(frames.length).toBe(sent);
  });

  // Found by name: the copy at the old key is the only open file with that name, but the stored
  // answer is the original run's. Its node ids belong to the original, so it is labelled so.
  test("a keyed retry by name is labelled with the file whose run answered, not the copy", async () => {
    const first = await connectWith("fileKey=target&fileName=Acme&session=s1&durable=1");
    const received = frameOf(first);
    const bridge = leader.getBridge();
    const params = { query: "button", requestKey: "k" };
    const call = bridge.sendWithParams("search_design_system", undefined, params, "target");
    const { requestId: id } = await received;
    first.send(
      JSON.stringify({ type: "search_design_system", requestId: id, data: { results: [] } })
    );
    await call;
    first.close();
    await until(() => !(bridge as any).connections.has("target"));
    const copy = await connectWith("fileKey=target&fileName=Acme&session=s2&durable=1");
    const refused = await connectWith("fileKey=target&fileName=Acme&session=s1&durable=1");
    await new Promise<void>((resolve) => refused.once("close", () => resolve()));
    const moved = await connectWith(
      "fileKey=target-w1&fileName=Acme&session=s1&durable=0&keyReason=duplicate"
    );
    moved.close();
    await until(() => !(bridge as any).connections.has("target-w1"));
    const frames: Array<{ type?: string }> = [];
    copy.on("message", (d) => frames.push(JSON.parse(d.toString())));
    const retry = await bridge.sendWithParams("search_design_system", undefined, params, "Acme");
    expect(retry.data).toEqual({ results: [], duplicate: true });
    expect(retry.fileKey).toBe("target-w1");
    expect(retry.session).toBe("s1");
    expect(retry.notice).toContain(`job ${id}`);
    expect(retry.notice).toContain('"target-w1"');
    expect(retry.notice).not.toContain('Pass fileKey "target" next time');
    expect(bridge.getActivity().recent()[0].fileKey).toBe("target-w1");
    await settled();
    expect(frames.some((f) => f.type === "search_design_system")).toBe(false);
  });

  // The copy holds the original's key and the original hasn't reconnected, so both have one key:
  // only the plugin run tells them apart. The stored hits say they are another run's.
  test("stored hits are said to be an earlier run's once another run holds their key", async () => {
    const first = await connectWith("fileKey=target&fileName=Acme&session=s1&durable=1");
    const received = frameOf(first);
    const bridge = leader.getBridge();
    const hits = { results: [], searched: ["current page"] };
    const search = (fileKey: string) =>
      searchAcrossFiles(
        {
          listFiles: async () => bridge.listConnectedFiles(true),
          send: (params, key, options) =>
            bridge.sendWithParams(
              "search_design_system",
              undefined,
              params,
              key,
              undefined,
              undefined,
              options
            ),
        },
        { query: "button", requestKey: "k", fileKey }
      );
    const call = search("target");
    const { requestId: id } = await received;
    first.send(JSON.stringify({ type: "search_design_system", requestId: id, data: hits }));
    expect((await call).notice).toBeUndefined();
    // Its own run still holds the key: nothing to warn about.
    expect((await search("target")).notice).toBeUndefined();
    first.close();
    await until(() => !(bridge as any).connections.has("target"));
    expect((await search("target")).notice).toBeUndefined();
    await connectWith("fileKey=target&fileName=Acme&session=s2&durable=1");
    for (const key of ["target", "Acme"]) {
      const retry = await search(key);
      expect(retry.duplicate).toBe(true);
      expect(retry.notice).toContain(`job ${id}`);
      expect(retry.notice).toContain("another run of the plugin");
      expect(retry.notice).not.toContain("next time");
    }
    const raw = await bridge.sendWithParams(
      "search_design_system",
      undefined,
      { query: "button", requestKey: "k" },
      "Acme"
    );
    expect(raw.session).toBe("s1");
  });

  // The import tool's own lookup: exactly this key and this tool, or nothing, and a job it
  // doesn't show is not marked read.
  test("get_job for one tool's stored job is exact and marks nothing else read", async () => {
    const target = await connectWith("fileKey=target&fileName=Acme&session=s1&durable=1");
    const bridge = leader.getBridge();
    const params = { layers: { type: "FRAME" }, requestKey: "k" };
    const received = frameOf(target);
    const call = bridge.sendWithParams("import_html_layers", undefined, params, "target");
    const { requestId: id } = await received;
    target.send(JSON.stringify({ type: "import_html_layers", requestId: id, data: { ok: 1 } }));
    await call;
    const record = (bridge.jobs as any).jobs.get(id);
    record.delivered = undefined;
    const follower = new Follower(`http://127.0.0.1:${leader.address()!.port}`);
    const lookup = async (fileKey: string, storedJobOf: string) => {
      const got = await follower.sendWithParams(
        "get_job",
        undefined,
        { requestKey: "k" },
        fileKey,
        undefined,
        { storedJobOf }
      );
      return (got.data as { state?: string }).state;
    };
    // A mistyped key, a name, another tool: none of them shows the job.
    expect(await lookup("typo", "import_html_layers")).toBe("none");
    expect(await lookup("Acme", "import_html_layers")).toBe("none");
    expect(await lookup("target", "render_diagram")).toBe("none");
    expect(record.delivered).toBeFalsy();
    expect(await lookup("target", "import_html_layers")).toBe("done");
    expect(record.delivered).toBe(true);
    // Its own run holds the key: nothing to warn about. Once a copy (or a relaunch) does, every
    // lookup says so beside the node ids.
    const lookups: Array<[Record<string, unknown>, string | undefined]> = [
      [{ requestKey: "k" }, "target"],
      [{ jobId: id }, undefined],
    ];
    for (const [by, key] of lookups) {
      expect((await bridge.handleLocal("get_job", by, key)).notice).toBeUndefined();
    }
    target.close();
    await until(() => !(bridge as any).connections.has("target"));
    await connectWith("fileKey=target&fileName=Acme&session=s2&durable=1");
    for (const [by, key] of lookups) {
      const got = await bridge.handleLocal("get_job", by, key);
      expect(got.notice).toContain("another run of the plugin");
    }
  });

  // `delivered` decides which results are dropped first: it is set only by an answer that
  // carries the stored outcome, a stored failure's included, never by a refusal.
  test("a refused pinned retry leaves the result unread; a repeated answer marks it read", async () => {
    const target = await connectWith("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    const finish = async (requestKey: string, answer: Record<string, unknown>) => {
      const received = frameOf(target);
      const call = bridge.sendWithParams(
        "run_script",
        undefined,
        { code: "1", requestKey },
        "target"
      );
      const { requestId: id } = await received;
      target.send(JSON.stringify({ type: "run_script", requestId: id, ...answer }));
      await call;
      const record = (bridge.jobs as any).jobs.get(id);
      record.delivered = undefined;
      return record;
    };
    const ok = await finish("ok", { data: 1 });
    const bad = await finish("bad", { error: "boom" });
    const retry = (requestKey: string, code = "1", session?: string) =>
      bridge.sendWithParams(
        "run_script",
        undefined,
        { code, requestKey },
        "target",
        undefined,
        { kind: "local" },
        session === undefined ? {} : { exact: true, session }
      );
    // Other parameters: refused, so the stored result was not shown.
    expect((await retry("ok", "2")).error).toContain("different parameters");
    expect(ok.delivered).toBeFalsy();
    ok.session = "earlier";
    await expect(retry("ok", "1", "s1")).rejects.toThrow("another plugin session");
    expect(ok.delivered).toBeFalsy();
    ok.session = "s1";
    expect((await retry("ok")).data).toMatchObject({ duplicate: true });
    expect(ok.delivered).toBe(true);
    expect((await retry("bad")).error).toContain("boom");
    expect(bad.delivered).toBe(true);
  });

  // A dropped result's job still answers a keyed retry: it ran, so nothing is sent again.
  test("a keyed retry of a job whose result was dropped is told so, and nothing is sent", async () => {
    const target = await connectWith("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    const received = frameOf(target);
    const call = bridge.sendWithParams(
      "run_script",
      undefined,
      { code: "1", requestKey: "k" },
      "target"
    );
    const { requestId: id } = await received;
    target.send(JSON.stringify({ type: "run_script", requestId: id, data: { ok: true } }));
    await call;
    (bridge.jobs as any).dropResult((bridge.jobs as any).jobs.get(id));
    const frames: Array<{ type?: string }> = [];
    target.on("message", (d) => frames.push(JSON.parse(d.toString())));
    const retry = await bridge.sendWithParams(
      "run_script",
      undefined,
      { code: "1", requestKey: "k" },
      "target"
    );
    expect(retry.data).toMatchObject({
      state: "done",
      jobId: id,
      resultDropped: true,
      duplicate: true,
    });
    const got = await bridge.handleLocal("get_job", { jobId: id });
    expect((got.data as { message?: string }).message).toContain("no longer kept");
    await settled();
    expect(frames.some((f) => f.type === "run_script")).toBe(false);
  });

  // A script that failed may have made layers first, and the ids went with the dropped result.
  test("a direct answer keeps 120 unread results whole", async () => {
    const target = await connectWith("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    for (let i = 0; i < 120; i++) {
      const jobId = `unread-${i}`;
      bridge.jobs.create({
        jobId,
        tool: "run_script",
        fileKey: "target",
        fileName: "T",
        paramsHash: "h",
        preview: "p",
      });
      bridge.jobs.settle(jobId, { type: "run_script", requestId: jobId, data: i });
    }
    const received = frameOf(target);
    const call = bridge.sendWithParams("run_script", undefined, { code: "1" }, "target");
    const { requestId: id } = await received;
    target.send(JSON.stringify({ type: "run_script", requestId: id, data: { ok: true } }));
    expect((await call).data).toEqual({ ok: true });
    expect(bridge.jobs.get("unread-0")!.response).toBeDefined();
  });

  test("a keyed retry of a failed job says to inspect the file before running it again", async () => {
    const target = await connectWith("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    const send = () =>
      bridge.sendWithParams("run_script", undefined, { code: "1", requestKey: "k" }, "target");
    const received = frameOf(target);
    const call = send();
    const { requestId: id } = await received;
    target.send(JSON.stringify({ type: "run_script", requestId: id, error: "boom" }));
    await call;
    const kept = (await send()).error!;
    expect(kept).toContain("boom");
    expect(kept).toContain("edits it made before it ended remain");
    expect(kept.indexOf("new requestKey")).toBeGreaterThan(kept.indexOf("inspect the file"));
    (bridge.jobs as any).dropResult((bridge.jobs as any).jobs.get(id));
    const dropped = (await send()).error!;
    expect(dropped).toContain("boom");
    expect(dropped).toContain("no longer kept");
    expect(dropped.indexOf("new requestKey")).toBeGreaterThan(dropped.indexOf("inspect the file"));
  });

  // A ceiling only means the relay stopped waiting: the script may hold a layer and write to it
  // later, so an inspection now proves nothing until the plugin that runs it has ended.
  test("a keyed retry of a job a ceiling ended says to end the old run first", async () => {
    const target = await connectWith("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    const send = () =>
      bridge.sendWithParams("run_script", undefined, { code: "1", requestKey: "k" }, "target");
    const received = frameOf(target);
    send().catch(() => {});
    const { requestId: id } = await received;
    bridge.jobs.fail(id, "failed", "exceeded 15 minutes.");
    const retry = (await send()).error!;
    expect(retry).toContain("may still be running");
    const order = ["relaunching the plugin", "inspect the file", "new requestKey"];
    const at = order.map((words) => retry.indexOf(words));
    expect(at.every((n) => n > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  const ENDS_FIRST = /may still be running it: .*relaunching the plugin.*inspect the file/;

  // The relay takes a job back for five minutes only; its script can run on after that.
  test("a lost job's retry and get_job say to end the old run before inspecting", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1", "k");
    const retry = await bridge
      .sendWithParams("run_script", undefined, { code: "1", requestKey: "k" }, "target")
      .catch((e: Error) => ({ error: e.message }));
    expect(retry.error).toMatch(ENDS_FIRST);
    const got = (await bridge.handleLocal("get_job", { jobId: id })).data as { message?: string };
    expect(got.message).toMatch(ENDS_FIRST);
    // So does a job this relay never knew (a restarted leader), by id and by key.
    const unknown = (await bridge.handleLocal("get_job", { jobId: "req-x" })).data as {
      reason?: string;
    };
    expect(unknown.reason).toMatch(ENDS_FIRST);
    const none = (await bridge.handleLocal("get_job", { requestKey: "other" }, "target")).data as {
      message?: string;
    };
    expect(none.message).toMatch(ENDS_FIRST);
  });

  test("a queued job past its cap with no start reported may be running: end it first", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    const next = await connectWith("fileKey=target&session=s1&durable=1");
    sentAnHourAgo(id);
    next.send(helloAt(id, 1));
    await until(() => bridge.jobs.get(id)!.state === "failed");
    expect(bridge.jobs.get(id)!.reason).toContain("Waited in the queue");
    expect(bridge.jobs.get(id)!.reason).toMatch(ENDS_FIRST);
  });

  // Relaunching the plugin for a script that is known to be over could cut off the next one.
  test("once a ceiling's job answers late, nothing says to relaunch the plugin", async () => {
    const target = await connectWith("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    const send = () =>
      bridge.sendWithParams("run_script", undefined, { code: "1", requestKey: "k" }, "target");
    const received = frameOf(target);
    send().catch(() => {});
    const { requestId: id } = await received;
    // The ceiling's own check, as its timer would run it.
    (bridge.jobs as any).jobs.get(id).startedAt -= HARD_CEILING_MS;
    (bridge.jobs as any).jobs.get(id).createdAt -= HARD_CEILING_MS;
    (bridge as any).pending.get(id).checkCeiling();
    expect(bridge.jobs.get(id)!.state).toBe("failed");
    expect((await send()).error).toMatch(ENDS_FIRST);
    target.send(JSON.stringify({ type: "run_script", requestId: id, data: { ok: true } }));
    await until(() => (bridge.jobs as any).jobs.get(id).endedAt !== undefined);
    const retry = (await send()).error!;
    expect(bridge.jobs.get(id)!.state).toBe("failed");
    expect(retry).not.toContain("relaunch");
    expect(retry).toContain("has since ended");
    expect(retry.indexOf("new requestKey")).toBeGreaterThan(retry.indexOf("inspect the file"));
    const got = (await bridge.handleLocal("get_job", { jobId: id })).data as { reason?: string };
    expect(got.reason).not.toContain("relaunch");
    expect("endedAt" in got).toBe(false);
  });

  test("an answer that itself arrives past the cap says the script ended", async () => {
    const target = await connectWith("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    const received = frameOf(target);
    const call = bridge
      .sendWithParams("run_script", undefined, { code: "1", requestKey: "k" }, "target")
      .catch((e: Error) => e);
    const { requestId: id } = await received;
    sentAnHourAgo(id);
    target.send(JSON.stringify({ type: "run_script", requestId: id, data: { ok: true } }));
    const err = (await call) as Error;
    expect(err.message).toContain("60-minute limit");
    expect(err.message).not.toContain("relaunch");
    const retry = await bridge.sendWithParams(
      "run_script",
      undefined,
      { code: "1", requestKey: "k" },
      "target"
    );
    expect(retry.error).not.toContain("relaunch");
  });

  /** Turn a job into its 30-minute tombstone, as the sweep does. */
  function expireRecord(bridge: any, id: string): void {
    const record = bridge.jobs.jobs.get(id);
    record.finishedAt = Date.now() - RETENTION_MS - 1;
    bridge.jobs.sweep();
    expect(bridge.jobs.get(id).state).toBe("expired");
  }

  // The record's 30 minutes say nothing about the script: with no end heard, the same key must
  // not start a second copy beside it.
  test("an expired key whose run never reported its end is refused, not run again", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1", "k");
    (bridge as any).expireLost(id);
    expireRecord(bridge, id);
    const next = await connectWith("fileKey=target&session=s1&durable=1");
    const frames: any[] = [];
    next.on("message", (raw: Buffer) => frames.push(JSON.parse(String(raw))));
    const send = (requestKey: string) =>
      bridge.sendWithParams("run_script", undefined, { code: "1", requestKey }, "target");
    const retry = await send("k");
    expect(retry.error).toMatch(ENDS_FIRST);
    expect(retry.error).toContain("Nothing was sent to Figma");
    expect(retry.error!.indexOf("new requestKey")).toBeGreaterThan(
      retry.error!.indexOf("inspect the file")
    );
    await settled();
    expect(frames.filter((f) => f.type === "run_script")).toHaveLength(0);
    // Looked up by key and by id, it gets the same warning.
    const byKey = (
      await bridge.handleLocal("get_job", { requestKey: "k", fileKey: "target" }, "target")
    ).data as { state: string; message?: string };
    expect(byKey.state).toBe("none");
    expect(byKey.message).toMatch(ENDS_FIRST);
    const byId = (await bridge.handleLocal("get_job", { jobId: id })).data as { message?: string };
    expect(byId.message).toMatch(ENDS_FIRST);
    // Once the run itself answers, the script is over: the key is kept for 30 minutes from then.
    next.send(answer(id, { data: "late" }));
    await until(() => (bridge.jobs as any).jobs.get(id).endedAt !== undefined);
    const after = await send("k");
    expect(after.error).toContain("Nothing was sent to Figma");
    expect(after.error).toContain("It had ended");
    expect(frames.filter((f) => f.type === "run_script")).toHaveLength(0);
    (bridge.jobs as any).jobs.get(id).endedAt -= RETENTION_MS;
    send("k").catch(() => {});
    await until(() => frames.some((f) => f.type === "run_script"));
  });

  // A revised script re-sent under the old key: a new key alone would start it beside the first.
  test("a key used with other parameters, or by another tool, warns while its job may run", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1", "k");
    const other = (type: string, params: Record<string, unknown>) =>
      bridge.sendWithParams(type, undefined, { ...params, requestKey: "k" }, "target");
    const revised = async () => (await other("run_script", { code: "2" })).error!;
    const tool = async () => (await other("render_diagram", { diagram: {} })).error!;
    for (const error of [await revised(), await tool()]) {
      expect(error).toMatch(ENDS_FIRST);
      expect(error.indexOf("new requestKey")).toBeGreaterThan(error.indexOf("inspect the file"));
    }
    // Still running: the next version waits for it.
    const next = await connectWith("fileKey=target&session=s1&durable=1");
    next.send(hello(id));
    await until(() => bridge.jobs.get(id)!.state === "running");
    expect(await revised()).toContain("still running");
    // Ended: nothing to wait for.
    next.send(answer(id, { data: "ok" }));
    await until(() => bridge.jobs.get(id)!.state === "done");
    expect(await revised()).not.toMatch(/still running|relaunching/);
  });

  test("an expired search runs again: it changes nothing", async () => {
    const target = await connectWith("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    const frames: any[] = [];
    target.on("message", (raw: Buffer) => frames.push(JSON.parse(String(raw))));
    const send = () =>
      bridge
        .sendWithParams(
          "search_design_system",
          undefined,
          { query: "x", requestKey: "k" },
          "target"
        )
        .catch(() => {});
    void send();
    await until(() => frames.length === 1);
    bridge.jobs.fail(frames[0].requestId, "failed", "exceeded 15 minutes.");
    expireRecord(bridge, frames[0].requestId);
    void send();
    await until(() => frames.length === 2);
  });

  // Run A drops, run B takes its key, and A comes back under a new key with a late answer.
  test("a lost job's late answer leaves no advice to relaunch, also after a re-key", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1", "k");
    const b = await connectWith("fileKey=target&session=s2&durable=1");
    b.send(JSON.stringify({ type: "relay-hello", running: [] }));
    await until(() => bridge.jobs.get(id)!.reason === RELAUNCHED_REASON);
    (bridge as any).expireLost(id);
    (bridge as any).rememberRekeyed("target", "s1");
    const a = await connectWith("fileKey=target-2&session=s1&durable=1");
    a.send(answer(id, { data: "late" }));
    await until(() => (bridge.jobs as any).jobs.get(id).endedAt !== undefined);
    const got = (await bridge.handleLocal("get_job", { jobId: id })).data as {
      state: string;
      reason?: string;
      message?: string;
    };
    expect(got.state).toBe("lost");
    for (const text of [got.reason, got.message]) {
      expect(text).toBeDefined();
      expect(text).not.toMatch(/relaunch|close the other window|reconnects within/);
    }
    expect(got.message).toContain("has since ended");
    const retry = await bridge.sendWithParams(
      "run_script",
      undefined,
      { code: "1", requestKey: "k" },
      "target-2"
    );
    expect(retry.error).not.toMatch(/relaunching|relaunch the plugin|reconnects within/);
    expect(retry.error).toContain("has since ended");
  });

  const cancelJob = async (bridge: any, jobId: string) =>
    (await bridge.handleLocal("cancel_job", { jobId })).data as { state: string; message: string };

  test("cancel_job on a job a ceiling ended says it may still run, until it answers", async () => {
    const target = await connectWith("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    const cancels: any[] = [];
    target.on("message", (raw: Buffer) => {
      const frame = JSON.parse(String(raw));
      if (frame.type === "cancel_job") cancels.push(frame);
    });
    const received = frameOf(target);
    bridge.sendWithParams("run_script", undefined, { code: "1" }, "target").catch(() => {});
    const { requestId: id } = await received;
    (bridge.jobs as any).jobs.get(id).startedAt -= HARD_CEILING_MS;
    (bridge.jobs as any).jobs.get(id).createdAt -= HARD_CEILING_MS;
    (bridge as any).pending.get(id).checkCeiling();
    await until(() => cancels.length === 1);
    const open = await cancelJob(bridge, id);
    expect(open.state).toBe("failed");
    expect(open.message).not.toContain("nothing to cancel");
    expect(open.message).toContain("A cancel has been sent");
    expect(open.message).toMatch(ENDS_FIRST);
    target.send(answer(id, { data: "late" }));
    await until(() => (bridge.jobs as any).jobs.get(id).endedAt !== undefined);
    expect((await cancelJob(bridge, id)).message).toContain("there is nothing to cancel");
  });

  // The connection is still listed, but its socket is closing: nothing goes out on it.
  test("cancel_job never claims a cancel its socket refused", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    (bridge as any).expireLost(id);
    await connectWith("fileKey=target&session=s1&durable=1");
    const ws = (bridge as any).connections.get("target").ws;
    Object.defineProperty(ws, "readyState", {
      get: () => WebSocket.CLOSING,
      configurable: true,
    });
    expect((await cancelJob(bridge, id)).message).toContain("No cancel could be sent");
    expect((bridge as any).expiredLost.get(id).cancel).toBeUndefined();
    // Open, but the write fails.
    delete ws.readyState;
    const send = ws.send;
    ws.send = (_frame: string, done: (err?: Error) => void) => done(new Error("write failed"));
    expect((await cancelJob(bridge, id)).message).toContain("No cancel could be sent");
    expect((bridge as any).expiredLost.get(id).cancel).toBeUndefined();
    ws.send = send;
    expect((await cancelJob(bridge, id)).message).toContain("A cancel has been sent");
  });

  test("cancel_job on a given-up job says so when its cancel may still go out", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    (bridge as any).expireLost(id);
    const back = await connectWith("fileKey=target&session=s1&durable=1");
    const ws = (bridge as any).connections.get("target").ws;
    ws.send = () => {};
    const asked = cancelJob(bridge, id);
    await settled();
    back.terminate();
    const { message } = await asked;
    expect(message).toContain("may have reached it");
    expect(message).not.toContain("No cancel could be sent");
    expect(message).not.toContain("has been sent");
  });

  // It reported in, then left again before its cap: no cancel ever went out.
  test("a cap reason never claims a cancel", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    (bridge.jobs as any).jobs.get(id).progress = { queuePosition: 1 };
    (bridge as any).expireLost(id);
    const next = await connectWith("fileKey=target&session=s1&durable=1");
    next.send(JSON.stringify({ type: "relay-progress", jobId: id, progress: { done: 1 } }));
    await until(() => (bridge as any).expiredLost.get(id)?.worked === true);
    next.close();
    await until(() => (bridge as any).connections.size === 0);
    (bridge as any).expiredCapDue(id);
    const reason = bridge.jobs.get(id)!.reason!;
    expect(bridge.jobs.get(id)!.state).toBe("failed");
    expect(reason).toContain("had started");
    expect(reason).not.toContain("asked to stop");
    expect(reason).toMatch(ENDS_FIRST);
  });

  test("a disconnect tells an edit's caller it may still finish, and a read's nothing more", async () => {
    const target = await connectWith("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    const failed = (type: string) =>
      bridge.sendWithParams(type, undefined, {}, "target").catch((e: Error) => e.message);
    const edit = failed("create_frame");
    const read = failed("get_selection");
    await settled();
    target.close();
    expect(await edit).toContain("may still finish");
    expect(await edit).toContain("Before retrying");
    // A read can run before an edit under way ends, and a copy can answer under the same key.
    expect(await edit).toContain("make sure it has ended");
    expect(await edit).toContain("not a copy");
    expect(await read).toMatch(/^Plugin disconnected: [^.]*$/);
  });

  test("cancel_job on a lost job says no cancel was sent while its run is away", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    const away = await cancelJob(bridge, id);
    expect(away.state).toBe("lost");
    expect(away.message).toContain("No cancel could be sent");
    expect(away.message).toMatch(ENDS_FIRST);
    // Past the recovery window its run is back: it is asked to stop.
    (bridge as any).expireLost(id);
    const next = await connectWith("fileKey=target&session=s1&durable=1");
    const cancelled = new Promise<any>((resolve) =>
      next.on("message", (raw: Buffer) => {
        const frame = JSON.parse(String(raw));
        if (frame.type === "cancel_job") resolve(frame);
      })
    );
    const back = await cancelJob(bridge, id);
    expect(back.message).toContain("A cancel has been sent");
    expect((await cancelled).params.jobId).toBe(id);
  });

  // get_job is already waiting when the result lands: it is handed over, so it is read.
  test("a result a waiting get_job receives never drops an unread one", async () => {
    const bridge = leader.getBridge();
    const make = (jobId: string) =>
      bridge.jobs.create({
        jobId,
        tool: "run_script",
        fileKey: "target",
        fileName: "T",
        paramsHash: "h",
        preview: "p",
      });
    for (let i = 0; i < 120; i++) {
      make(`unread-${i}`);
      const requestId = `unread-${i}`;
      bridge.jobs.settle(requestId, { type: "run_script", requestId, data: i });
    }
    make("waited");
    const got = bridge.handleLocal("get_job", { jobId: "waited", waitMs: 5_000 });
    await settled();
    bridge.jobs.settle("waited", { type: "run_script", requestId: "waited", data: "mine" });
    expect((await got).data).toMatchObject({ state: "done", data: "mine" });
    expect(bridge.jobs.get("unread-0")!.response).toBeDefined();
  });

  test("a keyed retry of a call that never started just says to use a new key", async () => {
    const target = await connectWith("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    const send = () =>
      bridge.sendWithParams("run_script", undefined, { code: "1", requestKey: "k" }, "target");
    const received = frameOf(target);
    const call = send();
    const { requestId: id } = await received;
    target.send(
      JSON.stringify({
        type: "run_script",
        requestId: id,
        error: "Not run: x. Nothing was changed.",
        code: "not-started",
      })
    );
    await call;
    const check = async () => {
      const retry = (await send()).error!;
      expect(retry).toContain("Nothing was changed.");
      expect(retry).toContain("Use a new requestKey to run it again.");
      expect(retry).not.toContain("inspect the file");
    };
    await check();
    // Still so once only its small record is left.
    (bridge.jobs as any).dropResult((bridge.jobs as any).jobs.get(id));
    await check();
  });

  // A socket of another run (an older plugin's, which sends no session) shares the file key: its
  // answer speaks for its own call, never for the capped job's run.
  test("a sessionless socket's refusal leaves a capped job's cancel retries and reason alone", async () => {
    try {
      const { target, id, bridge } = await cappedJob();
      target.close();
      await until(() => !(bridge as any).connections.has("target"));
      const other = await connectWith("fileKey=target&durable=1");
      other.send(
        JSON.stringify({
          type: "run_script",
          requestId: id,
          error: "Not run: x",
          code: "not-started",
        })
      );
      await settled();
      expect((bridge as any).expiredLost.has(id)).toBe(true);
      expect(bridge.jobs.get(id)!.reason).toContain("ran for");
    } finally {
      setSystemTime();
    }
  });

  // Its word on an expired job is not the job's run's word: no cap check is armed from it.
  test("a sessionless socket's progress does not arm an expired job's cap check", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    (bridge as any).expireLost(id);
    expect((bridge as any).expiredLost.get(id)?.timer).toBeUndefined();
    const other = await connectWith("fileKey=target&durable=1");
    other.send(JSON.stringify({ type: "relay-progress", jobId: id, progress: { done: 1 } }));
    await settled();
    expect((bridge as any).expiredLost.get(id)?.timer).toBeUndefined();
    expect((bridge as any).expiredLost.get(id)?.worked).toBeUndefined();
  });

  test("a pre-start refusal after the ceiling ended the job corrects its reason", async () => {
    const target = await connectWith("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    const received = frameOf(target);
    bridge.sendWithParams("run_script", undefined, { code: "1" }, "target").catch(() => {});
    const { requestId: id } = await received;
    const frames: Array<{ type?: string }> = [];
    target.on("message", (d) => frames.push(JSON.parse(d.toString())));
    setSystemTime(Date.now() + ABSOLUTE_CEILING_MS + 1_000);
    try {
      (bridge as any).pending.get(id).rescheduleCeiling(0);
      await until(() => bridge.jobs.get(id)!.state === "failed");
      expect(bridge.jobs.get(id)!.reason).toContain("ran for");
      await until(() => frames.some((f) => f.type === "cancel_job"));
      const refusal =
        "Not run: the relay's deadline passed while Figma prepared the call (its snapshot or fonts), so its work never started. Nothing was changed. Check the file, then retry.";
      target.send(
        JSON.stringify({ type: "run_script", requestId: id, error: refusal, code: "not-started" })
      );
      await until(() => bridge.jobs.get(id)!.reason?.startsWith("Not run") === true);
      const job = bridge.jobs.get(id)!;
      expect(job.state).toBe("failed");
      expect(job.response?.error).toBe(refusal);
      expect((bridge as any).expiredLost.has(id)).toBe(false);
    } finally {
      setSystemTime();
    }
  });

  // Its run said it had started before the cap: the cap's check must not call it queued.
  test("an expired job last seen queued that reported work before its cap is not called queued", async () => {
    const target = await connectWith("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    const received = frameOf(target);
    bridge.sendWithParams("run_script", undefined, { code: "1" }, "target").catch(() => {});
    const { requestId: id } = await received;
    target.send(
      JSON.stringify({ type: "relay-progress", jobId: id, progress: { queuePosition: 1 } })
    );
    await until(() => bridge.jobs.get(id)!.state === "queued");
    await closeAndWaitLost(target, id);
    (bridge as any).expireLost(id);
    const back = await connectWith("fileKey=target&session=s1&durable=1");
    back.send(JSON.stringify({ type: "relay-progress", jobId: id, progress: { done: 1 } }));
    await until(() => (bridge as any).expiredLost.get(id)?.timer !== undefined);
    setSystemTime(Date.now() + ABSOLUTE_CEILING_MS + 1_000);
    try {
      (bridge as any).expiredCapDue(id);
      const job = bridge.jobs.get(id)!;
      expect(job.state).toBe("failed");
      expect(job.reason).not.toContain("Waited in the queue");
    } finally {
      setSystemTime();
    }
  });

  // The plugin refused to start it (its cap's start deadline passed): that answer is the truth,
  // so the relay must not claim it ran for an hour.
  test("a queued job's pre-start refusal after the cap keeps its own words", async () => {
    const target = await connectWith("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    const received = frameOf(target);
    const call = bridge.sendWithParams("run_script", undefined, { code: "1" }, "target");
    call.catch(() => {});
    const request = await received;
    const id = request.requestId;
    target.send(
      JSON.stringify({ type: "relay-progress", jobId: id, progress: { queuePosition: 1 } })
    );
    await until(() => bridge.jobs.get(id)!.state === "queued");
    setSystemTime(Date.now() + ABSOLUTE_CEILING_MS + 1_000);
    try {
      target.send(
        JSON.stringify({
          type: "run_script",
          requestId: id,
          error: "Not run: its deadline passed before it started.",
          code: "not-started",
        })
      );
      await until(() => bridge.jobs.get(id)!.state !== "queued");
      const job = bridge.jobs.get(id)!;
      expect(job.state).toBe("failed");
      expect(JSON.stringify(job)).toContain("Not run");
      expect(JSON.stringify(job)).not.toContain("ran for");
    } finally {
      setSystemTime();
    }
  });

  test("a queued job moved by work reported after its cap ends with no made-up running time", async () => {
    const a = await connectWith("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    const received = frameOf(a);
    bridge.sendWithParams("run_script", undefined, { code: "1" }, "target").catch(() => {});
    const { requestId: id } = await received;
    a.send(JSON.stringify({ type: "relay-progress", jobId: id, progress: { queuePosition: 1 } }));
    await until(() => bridge.jobs.get(id)!.state === "queued");
    const wsA = (bridge as any).connections.get("target").ws;
    Object.defineProperty(wsA, "readyState", { get: () => WebSocket.CLOSING });
    wsA.close = () => {};
    const b = await connectWith("fileKey=target&session=s1&durable=1");
    const frames: Array<{ type?: string }> = [];
    b.on("message", (d) => frames.push(JSON.parse(d.toString())));
    setSystemTime(Date.now() + ABSOLUTE_CEILING_MS + 1_000);
    try {
      b.send(JSON.stringify({ type: "relay-progress", jobId: id, progress: { done: 5 } }));
      await until(() => !["queued", "running", "stalled"].includes(bridge.jobs.get(id)!.state));
      const job = bridge.jobs.get(id)!;
      expect(job.state).toBe("failed");
      expect(job.reason).not.toContain("ran for 0 minutes");
      expect(job.reason).toContain("60-minute limit");
      await until(() => frames.some((f) => f.type === "cancel_job"));
    } finally {
      setSystemTime();
    }
  });

  // A new run's hello can't tell a relaunch from a copy in another window: the old run's job is
  // marked, but stays its run's to take back; the new run can't.
  test("a new run whose hello beats the old socket's close leaves the old run's job to that run", async () => {
    // The old run's socket never completes a close, so its close event can't arrive first.
    await connectSilent("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    bridge.sendWithParams("run_script", undefined, { code: "1" }, "target").catch(() => {});
    await until(() => (bridge as any).pending.size > 0);
    const id = [...(bridge as any).pending.keys()][0] as string;
    // Its socket is closing but its close event has not arrived, so the new run replaces it.
    Object.defineProperty((bridge as any).connections.get("target").ws, "readyState", {
      get: () => WebSocket.CLOSING,
    });
    const next = await connectWith("fileKey=target&session=s2&durable=1");
    next.send(JSON.stringify({ type: "relay-hello", running: [] }));
    await until(() => bridge.jobs.get(id)!.state !== "running");
    const job = bridge.jobs.get(id)!;
    expect(job.state).toBe("lost");
    expect(job.reason).toBe(RELAUNCHED_REASON);
    expect((bridge as any).pending.has(id)).toBe(false);
    expect(lostOf().has(id)).toBe(true);
    // The new run can't take it back.
    next.send(hello(id));
    await settled();
    expect(bridge.jobs.get(id)!.state).toBe("lost");
  });

  // A job belongs to its plugin session: while its socket is still closing, a replacement under
  // the same key (here an older plugin with no session) must never receive its cancel.
  test("a cancel never reaches another plugin session that took the job's key", async () => {
    // The old socket never completes a close, so its job stays pending on it.
    await connectSilent("fileKey=target&session=s1&durable=1");
    const bridge = leader.getBridge();
    bridge.sendWithParams("run_script", undefined, { code: "1" }, "target").catch(() => {});
    await until(() => (bridge as any).pending.size > 0);
    const id = [...(bridge as any).pending.keys()][0] as string;
    // Closing, but its close event has not arrived: replacing it must not close it again.
    const oldWs = (bridge as any).connections.get("target").ws;
    Object.defineProperty(oldWs, "readyState", { get: () => WebSocket.CLOSING });
    oldWs.close = () => {};
    const replacement = await connectWith("fileKey=target&durable=1");
    const frames: Array<{ type?: string }> = [];
    replacement.on("message", (d) => frames.push(JSON.parse(d.toString())));
    await settled();
    expect((bridge as any).pending.has(id)).toBe(true);
    await bridge.handleLocal("cancel_job", { jobId: id }, "target");
    await settled();
    expect(frames.some((frame) => frame.type === "cancel_job")).toBe(false);
  }, 15_000);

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

  // A relaunch and a copy in another window look the same: the job says so at once, but stays
  // its own run's to take back; the new run's answer can't settle it.
  test("a new run's empty hello marks the file's lost jobs but leaves them to their run", async () => {
    const { id, bridge } = await lostOn("fileKey=target&session=s1&durable=1");
    const next = await connectWith("fileKey=target&session=s2&durable=1");
    next.send(JSON.stringify({ type: "relay-hello", running: [] }));
    await until(() => bridge.jobs.get(id)!.reason === RELAUNCHED_REASON);
    expect(RELAUNCHED_REASON).toContain("close the other window or relaunch the plugin in it");
    expect(RELAUNCHED_REASON).toContain("may still finish if that window reconnects");
    expect(lostOf().has(id)).toBe(true);
    next.send(answer(id, { data: "not mine" }));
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

  // The five minutes hold by the clock, not by whether the cleanup timer has run yet (a machine
  // that slept wakes with both due).
  test("past its five minutes, nothing takes a lost job back, even before the cleanup timer", async () => {
    const frames: Array<[string, (id: string) => string]> = [
      ["answer", (id) => answer(id, { data: "too late" })],
      ["hello", (id) => hello(id)],
      [
        "progress",
        (id) => JSON.stringify({ type: "relay-progress", jobId: id, progress: { done: 1 } }),
      ],
    ];
    for (const [name, frame] of frames) {
      const { target, id } = await startJob(`late-${name}`);
      await closeAndWaitLost(target, id);
      try {
        setSystemTime(Date.now() + LOST_PENDING_RETENTION_MS + 1_000);
        const next = await connect(`late-${name}`);
        next.send(frame(id));
        await settled();
        expect(leader.getBridge().jobs.get(id)!.state).toBe("lost");
        expect(lostOf().has(id)).toBe(false);
      } finally {
        setSystemTime();
      }
    }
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

describe("call history", () => {
  let dir: string;
  let path: string;
  let history: CallHistory;
  let tracked: Leader;
  let files: WebSocket[];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "relay-bridge-history-"));
    path = join(dir, "history.jsonl");
    history = new CallHistory(path, { version: "0.0.0-test" });
    tracked = new Leader(0, { history });
    files = [];
    await tracked.start();
  });
  afterEach(() => {
    files.forEach((socket) => socket.terminate());
    tracked.stop();
    setSystemTime();
    rmSync(dir, { recursive: true, force: true });
  });

  async function plugin(fileKey: string): Promise<WebSocket> {
    const socket = new WebSocket(`ws://127.0.0.1:${tracked.address()!.port}/ws?fileKey=${fileKey}`);
    files.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    return socket;
  }
  function nextFrame(socket: WebSocket): Promise<BridgeRequest> {
    return new Promise((resolve) =>
      socket.once("message", (data) => resolve(JSON.parse(data.toString())))
    );
  }
  function stored(): Array<Record<string, unknown>> {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line));
  }

  test("a quick call is logged once, with its error kind", async () => {
    const target = await plugin("target");
    const received = nextFrame(target);
    const result = tracked.getBridge().sendWithParams("get_node", ["1:1"], undefined, "target");
    const request = await received;
    target.send(
      JSON.stringify({
        type: "get_node",
        requestId: request.requestId,
        error: "Node not found: 1:1",
      })
    );
    expect((await result).error).toBe("Node not found: 1:1");
    const again = nextFrame(target);
    const ok = tracked.getBridge().sendWithParams("get_node", ["1:1"], undefined, "target");
    target.send(JSON.stringify({ ...(await again), data: { id: "1:1" } }));
    await ok;
    expect(stored()).toMatchObject([
      { tool: "get_node", errorKind: "plugin", version: "0.0.0-test" },
      { tool: "get_node" },
    ]);
    expect(stored()[1].errorKind).toBeUndefined();
    expect(history.summary(0)).toMatchObject([
      { tool: "get_node", calls: 2, errors: { plugin: 1 }, duplicates: 0, answeredRunning: 0 },
    ]);
  });

  test("a call with no plugin is logged as not connected", async () => {
    await expect(
      tracked.getBridge().sendWithParams("get_node", ["1:1"], undefined, "target")
    ).rejects.toThrow("No plugin connected");
    expect(stored()).toMatchObject([{ tool: "get_node", errorKind: "not-connected" }]);
  });

  test("a job answered running is logged once, when it settles", async () => {
    const target = await plugin("target");
    const received = nextFrame(target);
    const t0 = 1_800_000_000_000;
    setSystemTime(new Date(t0));
    await withManualTimers(async (fire) => {
      const result = tracked
        .getBridge()
        .sendWithParams("run_script", undefined, { code: "1" }, "target");
      const request = await received;
      setSystemTime(new Date(t0 + WAIT_LIMIT_MS));
      fire(WAIT_LIMIT_MS);
      expect((await result).data).toMatchObject({ state: "running" });
      // Answered `running`: counted apart, not as a 170 s success.
      expect(stored()).toEqual([
        { at: t0, tool: "run_script", ms: WAIT_LIMIT_MS, running: true, version: "0.0.0-test" },
      ]);
      expect(history.summary(0)[0]).toMatchObject({ calls: 0, answeredRunning: 1 });

      setSystemTime(new Date(t0 + 400_000));
      target.send(
        JSON.stringify({
          type: "run_script",
          requestId: request.requestId,
          error: "TypeError: x is not a function",
        })
      );
      expect((await tracked.getBridge().jobs.waitFor(request.requestId, 2000)).state).toBe(
        "failed"
      );
      // The job's real outcome and duration, from the call's start.
      expect(stored()).toEqual([
        { at: t0, tool: "run_script", ms: WAIT_LIMIT_MS, running: true, version: "0.0.0-test" },
        { at: t0, tool: "run_script", ms: 400_000, errorKind: "plugin", version: "0.0.0-test" },
      ]);
      expect(history.summary(0)[0]).toMatchObject({
        calls: 1,
        errors: { plugin: 1 },
        medianMs: 400_000,
        slowestMs: 400_000,
        answeredRunning: 1,
      });
    });
  });

  test("a job answered running and then lost is logged once, as not connected", async () => {
    const target = await plugin("target");
    const received = nextFrame(target);
    await withManualTimers(async (fire) => {
      const result = tracked
        .getBridge()
        .sendWithParams("run_script", undefined, { code: "1" }, "target");
      const request = await received;
      fire(WAIT_LIMIT_MS);
      await result;
      const closed = new Promise<void>((resolve) => target.once("close", () => resolve()));
      target.close();
      await closed;
      for (let i = 0; i < 50 && stored().length < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(tracked.getBridge().jobs.get(request.requestId)!.state).toBe("lost");
      expect(stored().map((e) => e.errorKind ?? (e.running ? "running" : "ok"))).toEqual([
        "running",
        "not-connected",
      ]);
      // The closing line says the job was lost, and the file is gone: the dashboard still counts it.
      expect(stored()[1].lost).toBe(true);
      expect(stored()[0].lost).toBeUndefined();
      expect(history.summary(0)[0]).toMatchObject({ calls: 1, lost: 1 });
      expect(tracked.status().reliability.jobs.lost).toBe(1);
    });
  });

  test("a job lost before the wait limit is recorded as lost, and status counts it", async () => {
    const target = await plugin("target");
    const received = nextFrame(target);
    const result = tracked
      .getBridge()
      .sendWithParams("run_script", undefined, { code: "1" }, "target")
      .catch((err: Error) => err);
    await received;
    const closed = new Promise<void>((resolve) => target.once("close", () => resolve()));
    target.close();
    await closed;
    expect(((await result) as Error).message).toContain("Plugin disconnected");
    expect(stored()).toMatchObject([
      { tool: "run_script", errorKind: "not-connected", lost: true },
    ]);
    expect(history.summary(0)[0]).toMatchObject({ calls: 1, lost: 1 });
    // No file is connected any more; the job is still held and still lost.
    expect(tracked.status().files).toHaveLength(0);
    expect(tracked.status().reliability.jobs).toEqual({
      running: 0,
      queued: 0,
      stalled: 0,
      lost: 1,
    });
  });

  test("a job answered running that hits the ceiling is logged once, as a timeout", async () => {
    const target = await plugin("target");
    const received = nextFrame(target);
    await withManualTimers(async (fire) => {
      const result = tracked
        .getBridge()
        .sendWithParams("run_script", undefined, { code: "1" }, "target");
      const request = await received;
      fire(WAIT_LIMIT_MS);
      await result;
      fire(HARD_CEILING_MS);
      expect(tracked.getBridge().jobs.get(request.requestId)!.state).toBe("failed");
      const script = stored().filter((e) => e.tool === "run_script");
      expect(script.map((e) => e.errorKind ?? (e.running ? "running" : "ok"))).toEqual([
        "running",
        "timeout",
      ]);
      // The plugin's late answer after the ceiling adds nothing.
      target.send(JSON.stringify({ type: "run_script", requestId: request.requestId, data: 1 }));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(stored().filter((e) => e.tool === "run_script")).toHaveLength(2);
    });
  });

  test("the ceiling's own cancel_job is recorded nowhere; only the original tool is", async () => {
    const target = await plugin("target");
    const received = nextFrame(target);
    await withManualTimers(async (fire) => {
      const result = tracked
        .getBridge()
        .sendWithParams("run_script", undefined, { code: "1" }, "target");
      await received;
      fire(WAIT_LIMIT_MS);
      await result;
      const cancel = nextFrame(target);
      fire(HARD_CEILING_MS);
      const cancelRequest = await cancel;
      expect(cancelRequest.type).toBe("cancel_job");
      target.send(
        JSON.stringify({
          type: "cancel_job",
          requestId: cancelRequest.requestId,
          data: { outcome: "cancelled" },
        })
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(stored().map((e) => e.tool)).toEqual(["run_script", "run_script"]);
      expect(
        tracked
          .getBridge()
          .getActivity()
          .recent()
          .map((e) => e.tool)
      ).not.toContain("cancel_job");
    });
  });

  test("a requestKey duplicate is counted as a duplicate, not a call", async () => {
    const target = await plugin("target");
    const first = nextFrame(target);
    const p1 = tracked
      .getBridge()
      .sendWithParams("run_script", undefined, { code: "1", requestKey: "k" }, "target");
    const request = await first;
    target.send(JSON.stringify({ type: "run_script", requestId: request.requestId, data: 1 }));
    await p1;
    const dup = await tracked
      .getBridge()
      .sendWithParams("run_script", undefined, { code: "1", requestKey: "k" }, "target");
    expect(dup.data).toMatchObject({ duplicate: true });
    const clash = await tracked
      .getBridge()
      .sendWithParams("run_script", undefined, { code: "2", requestKey: "k" }, "target");
    expect(clash.error).toContain("with different parameters");
    expect(stored()).toMatchObject([
      { tool: "run_script" },
      { tool: "run_script", duplicate: true },
      { tool: "run_script", errorKind: "validation" },
    ]);
    expect(history.summary(0)).toMatchObject([
      { tool: "run_script", calls: 2, duplicates: 1, errors: { validation: 1 } },
    ]);
  });

  test("an /rpc validation failure is logged as validation", async () => {
    const res = await fetch(`http://127.0.0.1:${tracked.address()!.port}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tool: "create_frame", params: { width: "x" } }),
    });
    expect(res.status).toBe(400);
    expect(stored()).toMatchObject([{ tool: "create_frame", errorKind: "validation", ms: 0 }]);
  });

  test("a plugin error stays the plugin's, even when it reads like the relay's", async () => {
    const target = await plugin("target");
    for (const error of [
      "Invalid fill",
      "Font load timed out",
      "No plugin connected, says the script",
    ]) {
      const received = nextFrame(target);
      const result = tracked.getBridge().sendWithParams("get_node", ["1:1"], undefined, "target");
      target.send(JSON.stringify({ ...(await received), error }));
      expect((await result).error).toBe(error);
    }
    // A job answered running whose script throws relay-like words later.
    const received = nextFrame(target);
    await withManualTimers(async (fire) => {
      const result = tracked
        .getBridge()
        .sendWithParams("run_script", undefined, { code: "1" }, "target");
      const request = await received;
      fire(WAIT_LIMIT_MS);
      await result;
      target.send(JSON.stringify({ ...request, error: "Error: image fetch timed out" }));
      await tracked.getBridge().jobs.waitFor(request.requestId, 2000);
    });
    expect(
      stored()
        .filter((e) => !e.running)
        .map((e) => e.errorKind)
    ).toEqual(["plugin", "plugin", "plugin", "plugin"]);
  });

  test("the relay's own errors carry their kind", async () => {
    // Several files and no fileKey: the caller must choose.
    const a = await plugin("a");
    await plugin("b");
    await expect(tracked.getBridge().sendWithParams("get_node", ["1:1"])).rejects.toThrow(
      "Multiple files connected"
    );
    // A relay- key for a document that isn't open.
    await expect(
      tracked.getBridge().sendWithParams("get_node", ["1:1"], undefined, "relay-gone")
    ).rejects.toThrow("That file is not open in Figma");
    // An untracked call that never hears back.
    const received = nextFrame(a);
    await withManualTimers(async (fire) => {
      const caught = tracked
        .getBridge()
        .sendWithParams("get_node", ["1:1"], undefined, "a")
        .catch((err: Error) => err);
      await received;
      fire(REQUEST_TIMEOUT_MS);
      await caught;
    });
    // The relay shuts down under a waiting call.
    const pending = nextFrame(a);
    const closing = tracked
      .getBridge()
      .sendWithParams("get_node", ["1:1"], undefined, "a")
      .catch((err: Error) => err);
    await pending;
    tracked.getBridge().close();
    expect(((await closing) as Error).message).toContain("Bridge closed");
    expect(stored().map((e) => e.errorKind)).toEqual([
      "validation",
      "not-connected",
      "timeout",
      "not-connected",
    ]);
  });

  test("an /rpc call with a huge or non-string tool name is stored bounded", async () => {
    const url = `http://127.0.0.1:${tracked.address()!.port}/rpc`;
    for (const tool of ["x".repeat(10_000), 42]) {
      await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tool, params: {} }),
      });
    }
    const tools = stored().map((e) => e.tool);
    expect(tools).toHaveLength(2);
    expect(tools).toEqual(["unknown", "unknown"]);
    // A real tool name keeps its own name.
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tool: "get_selection", params: {} }),
    });
    expect(stored().map((e) => e.tool)).toEqual(["unknown", "unknown", "get_selection"]);
  });

  test("the leader exposes its history; one without a history writes nothing", () => {
    expect(tracked.getHistory()).toBe(history);
    expect(new Leader(0).getHistory()).toBeNull();
  });
});
