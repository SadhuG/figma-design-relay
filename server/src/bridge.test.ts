import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Leader } from "./leader.js";
import { Node } from "./node.js";
import { EventEmitter } from "node:events";
import {
  Bridge,
  DEPARTED_TTL_MS,
  DepartedFiles,
  MAX_DEPARTED,
  MAX_FIRST_SEEN,
  REKEY_HOLD_MS,
  MAX_REKEYED_SESSIONS,
  REQUEST_TIMEOUT_MS,
  connectionDecision,
  decideHold,
  isWindowKey,
  leftOpenAt,
  markLeftOpen,
  matchFile,
  relaunchCandidates,
  timeoutMessage,
} from "./bridge.js";
import { Follower } from "./follower.js";
import net from "node:net";
import { WebSocket } from "ws";
import type { BridgeRequest } from "./types.js";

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
    socket.once("error", reject);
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

  test("a timed-out call rejects with timeoutMessage", async () => {
    const target = await connect("target");
    const received = new Promise<BridgeRequest>((resolve) =>
      target.once("message", (data) => resolve(JSON.parse(data.toString())))
    );
    await withManualRequestTimeout(async (fire) => {
      const result = leader
        .getBridge()
        .sendWithParams("run_script", undefined, { code: "1" }, "target");
      const caught = result.catch((err: Error) => err);
      const request = await received;
      fire();
      const err = await caught;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(timeoutMessage("run_script", request.requestId));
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
        socket.once("error", reject);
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
  const bridge = new Bridge(undefined, 2);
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
    const bridge = new Bridge(undefined, cap);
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
  const bridge = new Bridge(undefined, 8);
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
    expect(connectionDecision({ session: "s1", open: true }, "s1")).toBe("replace");
  });
  test("probes another session on an open socket", () => {
    expect(connectionDecision({ session: "s1", open: true }, "s2")).toBe("rekey");
  });
  test("replaces another session whose socket is no longer open", () => {
    expect(connectionDecision({ session: "s1", open: false }, "s2")).toBe("replace");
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

const PENDING = JSON.stringify({ type: "relay-pending" });

/** The socket's next message other than relay-pending, which a held newcomer is sent first. */
function nextAfterPending(socket: WebSocket): Promise<string> {
  return new Promise((resolve) => {
    const listener = (data: unknown) => {
      const text = String(data);
      if (text === PENDING) return;
      socket.off("message", listener);
      resolve(text);
    };
    socket.on("message", listener);
  });
}

describe("duplicate file keys", () => {
  test("a live duplicate with another session is told to re-key and never listed", async () => {
    const first = await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    const second = await connectWith("fileKey=dup&fileName=B&session=s2&durable=1");
    const message = await nextAfterPending(second);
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
  // Registered for teardown at once, so a failed handshake still closes it.
  silent.push(socket);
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
  const giveUp = Date.now() + 2000;
  while (leader.getBridge().listConnectedFiles().length === 0) {
    if (Date.now() > giveUp) throw new Error("The bridge never listed the hand-rolled socket.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  // Swallow later frames (the ping) without replying.
  socket.on("data", () => {});
  return socket;
}

describe("the rekey probe", () => {
  const open = (socket: WebSocket) =>
    new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });

  // Every hold decision rests on when the key's socket first stopped being OPEN. Node's ws
  // calls the socket's own close() when a peer's close frame arrives, so wrapping close() and
  // terminate() stamps both; Bun's never does, and goes straight to CLOSED with 'close', which
  // the fallback stamps. Only the first departure counts.
  test("a plugin socket is stamped the first time it stops being OPEN, by either side", async () => {
    const bridge = leader.getBridge() as any; // internals, reached past TypeScript
    await connectWith("fileKey=ours&fileName=O&session=s1&durable=1");
    const ours = bridge.connections.get("ours").ws as WebSocket;
    const peer = await connectWith("fileKey=peers&fileName=P&session=s2&durable=1");
    const theirs = bridge.connections.get("peers").ws as WebSocket;
    expect(leftOpenAt(ours)).toBeUndefined();
    expect(leftOpenAt(theirs)).toBeUndefined();

    const before = performance.now();
    ours.close();
    const stamped = leftOpenAt(ours);
    expect(stamped).toBeGreaterThanOrEqual(before);
    ours.terminate(); // A later departure does not move it.
    expect(leftOpenAt(ours)).toBe(stamped);

    const sent = performance.now();
    const gone = new Promise<void>((resolve) => theirs.once("close", () => resolve()));
    peer.close();
    await gone;
    expect(leftOpenAt(theirs)).toBeGreaterThanOrEqual(sent);

    // The stamp can be set by hand (tests, and runtimes without the hooks), first one wins.
    const loose = new EventEmitter() as unknown as WebSocket;
    markLeftOpen(loose, 5);
    markLeftOpen(loose, 9);
    expect(leftOpenAt(loose)).toBe(5);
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
    // Held while probing: the old entry, with its own session, is still the listed one.
    expect(leader.getBridge().listConnectedFiles(true)).toMatchObject([
      { fileKey: "dup", session: "s1" },
    ]);
    await new Promise<void>((resolve) => old.once("close", () => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Told it was held, and nothing else.
    expect(received).toEqual([PENDING]);
    expect(fresh.readyState).toBe(WebSocket.OPEN);
    const target = new Promise<string>((resolve) =>
      fresh.once("message", (data) => resolve(data.toString()))
    );
    const result = leader.getBridge().send("get_node", ["1:1"], "dup");
    const request = JSON.parse(await target);
    fresh.send(JSON.stringify({ ...request, data: "ok" }));
    expect((await result).data).toBe("ok");
  }, 10_000);

  test("closing the bridge also closes a newcomer still held by a probe", async () => {
    await connectSilent("fileKey=dup&fileName=A&session=s1&durable=1");
    const fresh = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=A&session=s2&durable=1`
    );
    sockets.push(fresh);
    await open(fresh);
    const closed = new Promise<boolean>((resolve) => {
      fresh.once("close", () => resolve(true));
      setTimeout(() => resolve(false), 1000);
    });
    leader.getBridge().close();
    expect(await closed).toBe(true);
  });

  // Shutdown cancels a hold outright: during a re-hold on a silent reconnect, close() clears the
  // probe's timer and takes its listeners off the incumbent at once, rather than leaving them
  // until the peer closes or the deadline passes, and the newcomer is never filed.
  test("closing the bridge cancels a re-hold's probe at once", async () => {
    const bridge = leader.getBridge() as any; // internals, reached past TypeScript
    await connectWith("fileKey=other&fileName=O&session=s9&durable=1");
    const plain = bridge.connections.get("other").ws as WebSocket;
    await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    const arrived = Date.now();
    const fresh = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=B&session=s2&durable=1&relayStatus=1`
    );
    sockets.push(fresh);
    await open(fresh);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await connectSilent("fileKey=dup&fileName=A&session=s1&durable=1");
    const silentReplacement = bridge.connections.get("dup").ws as WebSocket;
    const counts = (ws: WebSocket) =>
      ["pong", "message", "close", "error"].map((event) => ws.listenerCount(event));
    // Wait for the re-hold's probe to attach to the silent reconnect.
    const giveUp = Date.now() + 1000;
    while (silentReplacement.listenerCount("pong") === plain.listenerCount("pong")) {
      if (Date.now() > giveUp) throw new Error("The re-hold never probed the reconnect.");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // Node's ws leaves a server-side close CLOSING until the peer answers, and this peer never
    // does; Bun's ends it at once, so that pending handshake is forced here.
    silentReplacement.close = () => {
      Object.defineProperty(silentReplacement, "readyState", {
        configurable: true,
        get: () => WebSocket.CLOSING,
      });
    };
    const resumed = spyOn(bridge, "handleConnection");
    bridge.close();
    // At once, in the same tick: the probe's listeners are gone.
    expect(counts(silentReplacement)).toEqual(counts(plain));
    // And nothing from the hold runs later: the newcomer is never filed.
    await new Promise((resolve) =>
      setTimeout(resolve, REKEY_HOLD_MS + 300 - (Date.now() - arrived))
    );
    expect(resumed).not.toHaveBeenCalled();
    expect(bridge.connections.size).toBe(0);
  }, 10_000);

  // A newcomer that leaves mid-probe must not take the hold's cancel handle with it: the probe
  // of the incumbent is still running, and shutdown must still be able to stop it.
  test("closing the bridge cancels a probe whose newcomer already left", async () => {
    const bridge = leader.getBridge() as any; // internals, reached past TypeScript
    await connectWith("fileKey=other&fileName=O&session=s9&durable=1");
    const plain = bridge.connections.get("other").ws as WebSocket;
    await connectSilent("fileKey=dup&fileName=A&session=s1&durable=1");
    const incumbent = bridge.connections.get("dup").ws as WebSocket;
    const arrived = Date.now();
    const fresh = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=B&session=s2&durable=1`
    );
    sockets.push(fresh);
    await open(fresh);
    const counts = (ws: WebSocket) =>
      ["pong", "message", "close", "error"].map((event) => ws.listenerCount(event));
    const giveUp = Date.now() + 1000;
    while (incumbent.listenerCount("pong") === plain.listenerCount("pong")) {
      if (Date.now() > giveUp) throw new Error("The hold never probed the incumbent.");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // The newcomer leaves while the probe of the silent incumbent is still running.
    const left = new Promise<void>((resolve) => fresh.once("close", () => resolve()));
    fresh.close();
    await left;
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Node's ws leaves a server-side close CLOSING until the peer answers, and this peer never
    // does; Bun's ends it at once, so that pending handshake is forced here.
    incumbent.close = () => {
      Object.defineProperty(incumbent, "readyState", {
        configurable: true,
        get: () => WebSocket.CLOSING,
      });
    };
    const resumed = spyOn(bridge, "handleConnection");
    const dropped = spyOn(bridge, "dropConnection");
    bridge.close();
    expect(counts(incumbent)).toEqual(counts(plain));
    // Nothing from the hold runs later, past the probe's own timeout.
    await new Promise((resolve) =>
      setTimeout(resolve, REKEY_HOLD_MS + 300 - (Date.now() - arrived))
    );
    expect(resumed).not.toHaveBeenCalled();
    // The other file's own close handler drops it; the hold never touches the incumbent.
    expect(dropped.mock.calls.filter((call) => call[1] === incumbent)).toEqual([]);
  }, 10_000);

  // The real order: ws answers the probe's ping with an automatic pong, then the incumbent's own
  // ping handler closes it. The close comes just after the answer, not before. (Node's ws can
  // deliver it within the same moment; 20 ms later makes the order the same on every runtime.)
  test("an incumbent that closes right after its automatic pong loses the key to the relaunch", async () => {
    const first = await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    first.once("ping", () => setTimeout(() => first.close(), 20));
    const received: string[] = [];
    const fresh = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=A&session=s2&durable=1`
    );
    sockets.push(fresh);
    fresh.on("message", (data) => received.push(data.toString()));
    await open(fresh);
    const giveUp = Date.now() + 3000;
    while (leader.getBridge().listConnectedFiles(true)[0]?.session !== "s2") {
      if (Date.now() > giveUp || fresh.readyState !== WebSocket.OPEN) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(received).not.toContain(JSON.stringify({ type: "relay-rekey" }));
    expect(fresh.readyState).toBe(WebSocket.OPEN);
    expect(leader.getBridge().listConnectedFiles(true)).toMatchObject([
      { fileKey: "dup", session: "s2", durable: true },
    ]);
  });

  // A quick relaunch: the old window answers, then takes half a second to go. The newcomer is
  // held for the whole relaunch window, so it still keeps the durable key.
  test("an incumbent that closes 500 ms after answering leaves the durable key to the relaunch", async () => {
    const first = await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    first.once("ping", () => setTimeout(() => first.close(), 500));
    const received: string[] = [];
    const fresh = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=A&session=s2&durable=1`
    );
    sockets.push(fresh);
    fresh.on("message", (data) => received.push(data.toString()));
    await open(fresh);
    const giveUp = Date.now() + 4000;
    while (leader.getBridge().listConnectedFiles(true)[0]?.session !== "s2") {
      if (Date.now() > giveUp || fresh.readyState !== WebSocket.OPEN) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(received).not.toContain(JSON.stringify({ type: "relay-rekey" }));
    expect(leader.getBridge().listConnectedFiles(true)).toMatchObject([
      { fileKey: "dup", session: "s2", durable: true },
    ]);
  }, 10_000);

  // Each incumbent reconnect starts a new hold of the same newcomer; its socket's listeners must
  // be installed once, not once per hold (11 holds tripped MaxListenersExceededWarning).
  test("many incumbent reconnects during a hold keep the newcomer's listeners bounded", async () => {
    await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    const fresh = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=B&session=s2&durable=1`
    );
    sockets.push(fresh);
    const pendings: string[] = [];
    fresh.on("message", (data) => {
      if (String(data) === PENDING) pendings.push(String(data));
    });
    await open(fresh);
    /** Waits (bounded) until `count` relay-pending frames have arrived, then checks exactly that. */
    const pendingsReach = async (count: number) => {
      const giveUp = Date.now() + 1000;
      while (pendings.length < count && Date.now() < giveUp) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(pendings.length).toBe(count);
    };
    // The first hold's frame can arrive after open: count it before any reconnect.
    await pendingsReach(1);
    const held = (
      leader.getBridge() as unknown as { held: Set<{ candidates: Array<{ ws: WebSocket }> }> }
    ).held;
    const newcomer = [...held][0]?.candidates[0].ws;
    expect(newcomer).toBeDefined();
    const start = {
      close: newcomer.listenerCount("close"),
      error: newcomer.listenerCount("error"),
    };
    for (let i = 1; i <= 12; i++) {
      await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
      // This reconnect has started the newcomer's next hold.
      await pendingsReach(1 + i);
    }
    expect(newcomer.listenerCount("close")).toBe(start.close);
    expect(newcomer.listenerCount("error")).toBe(start.error);
  }, 20_000);

  // A reconnect mid-hold holds the newcomer again, but against the same deadline: the relaunch
  // window runs from the newcomer's arrival, not from each reconnect.
  test("a reconnect 1 s into a hold still ends it about 2 s after the newcomer arrived", async () => {
    await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    const arrived = Date.now();
    const fresh = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=B&session=s2&durable=1`
    );
    sockets.push(fresh);
    const rekeyed = nextAfterPending(fresh);
    await open(fresh);
    await new Promise((resolve) => setTimeout(resolve, 1000 - (Date.now() - arrived)));
    await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    expect(JSON.parse(await rekeyed)).toEqual({ type: "relay-rekey" });
    const held = Date.now() - arrived;
    expect(held).toBeGreaterThanOrEqual(REKEY_HOLD_MS - 100);
    // Restarted at the reconnect, it would end near 3 s.
    expect(held).toBeLessThan(REKEY_HOLD_MS + 500);
  }, 10_000);

  // A late reconnect must not stretch the hold. The incumbent comes back at 1.75 s on a socket
  // that never pongs: a fresh 2 s probe would run to 3.75 s, find it silent, and hand the durable
  // key to the newcomer. The re-hold keeps the original deadline, and an incumbent still open at
  // that deadline keeps the key.
  test("a late reconnect whose pong never comes still re-keys the newcomer at the original deadline", async () => {
    await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    const arrived = Date.now();
    const messages: string[] = [];
    const fresh = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=B&session=s2&durable=1&relayStatus=1`
    );
    sockets.push(fresh);
    const rekeyed = new Promise<number>((resolve) =>
      fresh.on("message", (data) => {
        messages.push(data.toString());
        if (JSON.parse(data.toString()).type === "relay-rekey") resolve(Date.now() - arrived);
      })
    );
    await open(fresh);
    await new Promise((resolve) => setTimeout(resolve, 1750 - (Date.now() - arrived)));
    await connectSilent("fileKey=dup&fileName=A&session=s1&durable=1");
    const held = await Promise.race([
      rekeyed,
      new Promise<number>((resolve) => setTimeout(() => resolve(-1), 6000)),
    ]);
    expect(messages.map((m) => JSON.parse(m).type)).not.toContain("relay-status");
    expect(held).toBeGreaterThanOrEqual(REKEY_HOLD_MS - 100);
    expect(held).toBeLessThan(REKEY_HOLD_MS + 300);
    // The reconnected incumbent keeps the durable key.
    expect(leader.getBridge().listConnectedFiles(true)).toMatchObject([
      { fileKey: "dup", session: "s1" },
    ]);
  }, 15_000);

  // The boundary itself. The original answers the probe, then is replaced at 1.5 s by its own
  // reconnect, but its close handshake never finishes, so it is still CLOSING when the 2 s
  // deadline arrives. The replacement is open at that moment, so the newcomer is a second copy.
  // A fresh probe at the deadline would leave a gap for the replacement to close in; here it
  // closes the instant it is pinged, which drives that gap deterministically. (Bun's ws ends a
  // server-side close at once, so the pending handshake is forced through readyState, as in the
  // CLOSING test below.)
  test("a replacement still open at the deadline re-keys the newcomer, even if it closes right after", async () => {
    await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    // Bridge internals, reached past TypeScript: the server side of each plugin socket.
    const original = (leader.getBridge() as any).connections.get("dup").ws as WebSocket;
    original.close = () => {
      Object.defineProperty(original, "readyState", {
        configurable: true,
        get: () => WebSocket.CLOSING,
      });
    };
    const arrived = Date.now();
    const messages: string[] = [];
    const fresh = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=B&session=s2&durable=1&relayStatus=1`
    );
    sockets.push(fresh);
    const settled = new Promise<void>((resolve) =>
      fresh.on("message", (data) => {
        messages.push(data.toString());
        const type = JSON.parse(data.toString()).type;
        if (type === "relay-rekey" || type === "relay-status") resolve();
      })
    );
    await open(fresh);
    await new Promise((resolve) => setTimeout(resolve, 1500 - (Date.now() - arrived)));
    await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    const replacement = (leader.getBridge() as any).connections.get("dup").ws as WebSocket;
    expect(replacement).not.toBe(original);
    replacement.ping = () => replacement.terminate();
    await Promise.race([settled, new Promise((resolve) => setTimeout(resolve, 5000))]);
    const types = messages.map((m) => JSON.parse(m).type);
    expect(types).not.toContain("relay-status");
    expect(types.at(-1)).toBe("relay-rekey");
  }, 15_000);

  // The pong side of the boundary. The original's pong is handled exactly at the deadline,
  // while it is still open (an answer at the deadline counts; one after it does not, see
  // decideHold), and the original closes straight afterwards. Both facts are on the right
  // side of the deadline, so the newcomer is re-keyed. The pong and the close are driven by
  // hand, a few microtasks apart, with the clock set at and just past the deadline.
  test("a pong handled at the deadline re-keys the newcomer, even if the original closes right after", async () => {
    await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    // Bridge internals, reached past TypeScript: the server side of the original socket.
    const original = (leader.getBridge() as any).connections.get("dup").ws as WebSocket;
    // Hold deadlines run on the monotonic clock.
    const realNow = performance.now.bind(performance);
    const clock = spyOn(performance, "now");
    clock.mockImplementation(realNow);
    original.ping = () => {
      // The probe's ping. Answer it later, by hand, just before the probe's own timer.
      setTimeout(async () => {
        const holds = (leader.getBridge() as any).held as Map<WebSocket, { deadline: number }>;
        const deadline = [...holds.values()][0].deadline;
        clock.mockImplementation(() => deadline);
        original.emit("pong", Buffer.alloc(0));
        for (let i = 0; i < 20; i++) await Promise.resolve();
        clock.mockImplementation(() => deadline + 1);
        Object.defineProperty(original, "readyState", {
          configurable: true,
          get: () => WebSocket.CLOSED,
        });
        original.emit("close", 1006, Buffer.alloc(0));
        clock.mockImplementation(realNow);
      }, REKEY_HOLD_MS - 50);
    };
    const messages: string[] = [];
    const fresh = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=B&session=s2&durable=1&relayStatus=1`
    );
    sockets.push(fresh);
    const settled = new Promise<void>((resolve) =>
      fresh.on("message", (data) => {
        messages.push(data.toString());
        const type = JSON.parse(data.toString()).type;
        if (type === "relay-rekey" || type === "relay-status") resolve();
      })
    );
    try {
      await open(fresh);
      await Promise.race([settled, new Promise((resolve) => setTimeout(resolve, 5000))]);
    } finally {
      clock.mockRestore();
    }
    const types = messages.map((m) => JSON.parse(m).type);
    expect(types).not.toContain("relay-status");
    expect(types.at(-1)).toBe("relay-rekey");
  }, 15_000);

  // A busy event loop can run a close that happened after the deadline before the hold's own
  // timer. The hold is settled first, against the key as it stood at the deadline, when the
  // incumbent was open: the newcomer is re-keyed and never filed. The close is hand-emitted
  // with the monotonic clock moved past the deadline, before the hold's timer fires, so the
  // order is the same on every runtime.
  async function closeAfterDeadlineBeforeTimer(reconnectSilently: boolean) {
    const bridge = leader.getBridge() as any; // internals, reached past TypeScript
    await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    const arrived = Date.now();
    const messages: string[] = [];
    const fresh = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=B&session=s2&durable=1&relayStatus=1`
    );
    sockets.push(fresh);
    const settled = new Promise<void>((resolve) =>
      fresh.on("message", (data) => {
        messages.push(data.toString());
        const type = JSON.parse(data.toString()).type;
        if (type === "relay-rekey" || type === "relay-status") resolve();
      })
    );
    await open(fresh);
    if (reconnectSilently) {
      // The same plugin run reconnects on a socket that never pongs: a re-hold probes it.
      await new Promise((resolve) => setTimeout(resolve, 300 - (Date.now() - arrived)));
      await connectSilent("fileKey=dup&fileName=A&session=s1&durable=1");
    }
    const incumbent = bridge.connections.get("dup").ws as WebSocket;
    let listedCopy = false;
    const watch = setInterval(() => {
      const sessions = bridge.listConnectedFiles(true).map((f: { session?: string }) => f.session);
      if (sessions.includes("s2")) listedCopy = true;
    }, 10);
    await new Promise((resolve) => setTimeout(resolve, 1950 - (Date.now() - arrived)));
    const realNow = performance.now.bind(performance);
    const clock = spyOn(performance, "now").mockImplementation(() => realNow() + 150);
    try {
      Object.defineProperty(incumbent, "readyState", {
        configurable: true,
        get: () => WebSocket.CLOSED,
      });
      incumbent.emit("close", 1000, Buffer.alloc(0));
    } finally {
      clock.mockRestore();
    }
    try {
      await Promise.race([settled, new Promise((resolve) => setTimeout(resolve, 5000))]);
    } finally {
      clearInterval(watch);
    }
    const types = messages.map((m) => JSON.parse(m).type);
    expect(types).not.toContain("relay-status");
    expect(types.at(-1)).toBe("relay-rekey");
    expect(listedCopy).toBe(false);
  }

  test("a close after the deadline, run before the post-pong wait's timer, still re-keys the newcomer", async () => {
    await closeAfterDeadlineBeforeTimer(false);
  }, 15_000);

  test("a close after the deadline, run before a silent re-hold's timer, still re-keys the newcomer", async () => {
    await closeAfterDeadlineBeforeTimer(true);
  }, 15_000);

  // One fact decides every hold: when the key's socket first left OPEN, against the deadline.
  // Which close callback runs first must not matter. The departure is stamped by hand (the
  // stamp Node's ws gets from the peer's close frame), the socket forced CLOSING, and the
  // monotonic clock moved where the case needs it.
  async function departureAroundDeadline(leftAfterDeadline: boolean) {
    const bridge = leader.getBridge() as any; // internals, reached past TypeScript
    await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    const incumbent = bridge.connections.get("dup").ws as WebSocket;
    const arrived = Date.now();
    const messages: string[] = [];
    const fresh = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=B&session=s2&durable=1&relayStatus=1`
    );
    sockets.push(fresh);
    const settled = new Promise<void>((resolve) =>
      fresh.on("message", (data) => {
        messages.push(data.toString());
        const type = JSON.parse(data.toString()).type;
        if (type === "relay-rekey" || type === "relay-status") resolve();
      })
    );
    await open(fresh);
    const forceClosing = () =>
      Object.defineProperty(incumbent, "readyState", {
        configurable: true,
        get: () => WebSocket.CLOSING,
      });
    const realNow = performance.now.bind(performance);
    if (leftAfterDeadline) {
      // (a) The peer's close frame lands about 55 ms after the deadline, leaving the socket
      // CLOSING, and the hold's own timer runs after that.
      await new Promise((resolve) => setTimeout(resolve, 1950 - (Date.now() - arrived)));
      markLeftOpen(incumbent, realNow() + 105);
      forceClosing();
    } else {
      // (b) The socket starts closing about 290 ms before the deadline and finishes its
      // handshake after it; that final close runs before the hold's own timer.
      await new Promise((resolve) => setTimeout(resolve, 1710 - (Date.now() - arrived)));
      markLeftOpen(incumbent);
      forceClosing();
      await new Promise((resolve) => setTimeout(resolve, 1950 - (Date.now() - arrived)));
      const clock = spyOn(performance, "now").mockImplementation(() => realNow() + 150);
      try {
        Object.defineProperty(incumbent, "readyState", {
          configurable: true,
          get: () => WebSocket.CLOSED,
        });
        incumbent.emit("close", 1000, Buffer.alloc(0));
      } finally {
        clock.mockRestore();
      }
    }
    await Promise.race([settled, new Promise((resolve) => setTimeout(resolve, 5000))]);
    const types = messages.map((m) => JSON.parse(m).type);
    const listed = bridge
      .listConnectedFiles(true)
      .some((f: { session?: string }) => f.session === "s2");
    return { types, listed };
  }

  test("a socket that leaves OPEN after the deadline was open then: the copy is re-keyed", async () => {
    const { types, listed } = await departureAroundDeadline(true);
    expect(types).not.toContain("relay-status");
    expect(types.at(-1)).toBe("relay-rekey");
    expect(listed).toBe(false);
  }, 15_000);

  test("a socket that left OPEN before the deadline was gone then: the newcomer is filed", async () => {
    const { types, listed } = await departureAroundDeadline(false);
    expect(types).not.toContain("relay-rekey");
    expect(types.at(-1)).toBe("relay-status");
    expect(listed).toBe(true);
  }, 15_000);

  // Two copies held on one key, both past their deadlines when one event arrives (the clock is
  // moved past both, before either hold's timer runs). One flush settles them in deadline
  // order against the key as it stood before the event; settling one never starts another.
  async function twoOverdueCopies(event: "close" | "heartbeat" | "close-after-leaving") {
    const bridge = leader.getBridge() as any; // internals, reached past TypeScript
    await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    const incumbent = bridge.connections.get("dup").ws as WebSocket;
    const arrived = Date.now();
    const copy = (session: string) => {
      const socket = new WebSocket(
        `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=B&session=${session}&durable=1&relayStatus=1`
      );
      sockets.push(socket);
      const types: string[] = [];
      const decided = new Promise<void>((resolve) =>
        socket.on("message", (data) => {
          const type = JSON.parse(data.toString()).type;
          types.push(type);
          if (type === "relay-rekey" || type === "relay-status") resolve();
        })
      );
      return { socket, types, decided };
    };
    const copies = [copy("s2")];
    await open(copies[0].socket);
    await new Promise((resolve) => setTimeout(resolve, 50));
    copies.push(copy("s3"));
    await open(copies[1].socket);
    // Both holds are in place: the incumbent answered both probes.
    const giveUp = Date.now() + 1000;
    while (bridge.held.size < 2) {
      if (Date.now() > giveUp) throw new Error("Both copies were never held.");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    if (event === "close-after-leaving") {
      // The incumbent left OPEN before both deadlines, and its close lands after them.
      await new Promise((resolve) => setTimeout(resolve, 1500 - (Date.now() - arrived)));
      markLeftOpen(incumbent);
      Object.defineProperty(incumbent, "readyState", {
        configurable: true,
        get: () => WebSocket.CLOSING,
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 1900 - (Date.now() - arrived)));
    const realNow = performance.now.bind(performance);
    const clock = spyOn(performance, "now").mockImplementation(() => realNow() + 400);
    try {
      if (event === "heartbeat") {
        // The incumbent missed a heartbeat; the tick drops it.
        bridge.connections.get("dup").isAlive = false;
        bridge.heartbeat();
      } else {
        markLeftOpen(incumbent);
        Object.defineProperty(incumbent, "readyState", {
          configurable: true,
          get: () => WebSocket.CLOSED,
        });
        incumbent.emit("close", 1000, Buffer.alloc(0));
      }
    } finally {
      clock.mockRestore();
    }
    await Promise.race([
      Promise.all(copies.map((c) => c.decided)),
      new Promise((resolve) => setTimeout(resolve, 5000)),
    ]);
    const sessions = bridge
      .listConnectedFiles(true)
      .map((f: { session?: string }) => f.session) as string[];
    return { first: copies[0].types, second: copies[1].types, sessions };
  }

  for (const event of ["close", "heartbeat"] as const) {
    test(`two overdue copies are both re-keyed when the incumbent leaves after the deadline (${event})`, async () => {
      const { first, second, sessions } = await twoOverdueCopies(event);
      expect(first.at(-1)).toBe("relay-rekey");
      expect(second.at(-1)).toBe("relay-rekey");
      expect([...first, ...second]).not.toContain("relay-status");
      expect(sessions).not.toContain("s2");
      expect(sessions).not.toContain("s3");
    }, 15_000);
  }

  test("two overdue copies of a departed incumbent: the earlier deadline takes the key, the later is re-keyed", async () => {
    const { first, second, sessions } = await twoOverdueCopies("close-after-leaving");
    expect(first.at(-1)).toBe("relay-status");
    expect(second.at(-1)).toBe("relay-rekey");
    expect(second).not.toContain("relay-status");
    expect(sessions).toContain("s2");
    expect(sessions).not.toContain("s3");
  }, 15_000);

  // A held newcomer is told it is held, so its panel does not call it Live on a timer. Here the
  // incumbent reconnects mid-hold, which holds the newcomer a second time: it is told each time,
  // and never listed until it is re-keyed.
  test("a held newcomer gets relay-pending and is never listed, even when the incumbent reconnects mid-hold", async () => {
    const first = await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    const messages: string[] = [];
    const fresh = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=B&session=s2&durable=1`
    );
    sockets.push(fresh);
    const rekeyed = new Promise<void>((resolve) =>
      fresh.on("message", (data) => {
        messages.push(data.toString());
        if (JSON.parse(data.toString()).type === "relay-rekey") resolve();
      })
    );
    await open(fresh);
    let listedNewcomer = false;
    const watch = setInterval(() => {
      const sessions = leader
        .getBridge()
        .listConnectedFiles(true)
        .map((f) => f.session);
      if (sessions.includes("s2")) listedNewcomer = true;
    }, 10);
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      // The same plugin run reconnects: it replaces its own old socket, ending the first hold.
      await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
      await Promise.race([rekeyed, new Promise((resolve) => setTimeout(resolve, 6000))]);
    } finally {
      clearInterval(watch);
    }
    expect(first.readyState).not.toBe(WebSocket.OPEN);
    expect(listedNewcomer).toBe(false);
    const types = messages.map((m) => JSON.parse(m).type);
    expect(types[0]).toBe("relay-pending");
    expect(types.filter((t) => t === "relay-pending").length).toBeGreaterThanOrEqual(2);
    expect(types.at(-1)).toBe("relay-rekey");
    expect(types).not.toContain("relay-status");
  }, 15_000);

  test("an incumbent that stays open keeps the key and its requests; the newcomer re-keys after the window", async () => {
    const first = await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    first.on("message", (raw) => {
      const request = JSON.parse(raw.toString());
      first.send(JSON.stringify({ ...request, data: "from the incumbent" }));
    });
    const started = Date.now();
    const fresh = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=B&session=s2&durable=1`
    );
    sockets.push(fresh);
    const rekeyed = nextAfterPending(fresh);
    await open(fresh);
    // While the newcomer is held, the key still answers from the incumbent.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const resp = await leader.getBridge().send("get_node", ["1:1"], "dup");
    expect(resp.data).toBe("from the incumbent");
    expect(JSON.parse(await rekeyed)).toEqual({ type: "relay-rekey" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(REKEY_HOLD_MS - 100);
    expect(leader.getBridge().listConnectedFiles(true)).toMatchObject([
      { fileKey: "dup", session: "s1" },
    ]);
  }, 10_000);

  // An incumbent that answers the probe and closes in the same breath is not a live duplicate.
  test("an incumbent closing as it answers the probe lets the relaunch keep its key", async () => {
    await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    // The incumbent's close frame comes in right behind its pong: ws then calls the socket's
    // own close(), which records when it left OPEN, just after it answered.
    const incumbent = (
      leader.getBridge() as unknown as { connections: Map<string, { ws: WebSocket }> }
    ).connections.get("dup")!.ws;
    incumbent.once("pong", () => incumbent.close());
    const received: string[] = [];
    const fresh = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=A&session=s2&durable=1`
    );
    sockets.push(fresh);
    fresh.on("message", (data) => received.push(data.toString()));
    await open(fresh);
    const giveUp = Date.now() + 2000;
    while (leader.getBridge().listConnectedFiles(true)[0]?.session !== "s2") {
      if (Date.now() > giveUp || fresh.readyState !== WebSocket.OPEN) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(received).not.toContain(JSON.stringify({ type: "relay-rekey" }));
    expect(leader.getBridge().listConnectedFiles(true)).toMatchObject([
      { fileKey: "dup", session: "s2" },
    ]);
  });

  test("a live duplicate that answers the probe is re-keyed", async () => {
    const first = await connectWith("fileKey=dup&fileName=A&session=s1&durable=1");
    const second = await connectWith("fileKey=dup&fileName=B&session=s2&durable=1");
    const message = await nextAfterPending(second);
    expect(JSON.parse(message)).toEqual({ type: "relay-rekey" });
    expect(first.readyState).toBe(WebSocket.OPEN);
    expect(
      leader
        .getBridge()
        .listConnectedFiles()
        .map((f) => f.fileName)
    ).toEqual(["A"]);
  });

  test("a duplicate that arrives while the heartbeat's pong is pending still probes the original", async () => {
    const original = await connectSilent("fileKey=dup&fileName=A&session=s1&durable=1");
    // The heartbeat marks the original unanswered and pings it; its pong is held back.
    leader.getBridge().heartbeat();
    const received: string[] = [];
    const fresh = new WebSocket(
      `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=dup&fileName=B&session=s2&durable=1`
    );
    sockets.push(fresh);
    fresh.on("message", (data) => received.push(data.toString()));
    await open(fresh);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The original answers now: an unsolicited, masked, empty pong.
    original.write(Buffer.from([0x8a, 0x80, 0, 0, 0, 0]));
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 3000);
      fresh.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    expect(received.map((text) => JSON.parse(text))).toEqual([
      { type: "relay-pending" },
      { type: "relay-rekey" },
    ]);
    expect(original.destroyed).toBe(false);
    expect(leader.getBridge().listConnectedFiles()).toEqual([
      { fileKey: "dup", fileName: "A", durable: true },
    ]);
  }, 10_000);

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

/** A plugin socket the test drives by hand: no network, every event fired explicitly. */
class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  sent: string[] = [];
  /** A log shared by several sockets: every frame sent to any of them, in order. */
  log?: Array<{ ws: FakeSocket; type: string }>;
  /** Runs as a frame is sent, before it counts as sent: a stall while it is delivered. */
  onSend?: (type: string) => void;
  send(data: unknown, done?: (err?: Error) => void): void {
    const type = JSON.parse(String(data)).type as string;
    this.onSend?.(type);
    this.sent.push(String(data));
    this.log?.push({ ws: this, type });
    done?.();
  }
  /** Ours, or (as Node's ws does on a peer's close frame) the peer's: the socket is CLOSING. */
  close(): void {
    if (this.readyState === WebSocket.OPEN) this.readyState = WebSocket.CLOSING;
  }
  terminate(): void {
    if (this.readyState !== WebSocket.CLOSED) this.readyState = WebSocket.CLOSING;
  }
  /** A live plugin (a filed copy) answers a probe at once; an incumbent under test does not. */
  answersPings = false;
  ping(): void {
    if (this.answersPings) this.emit("pong", Buffer.alloc(0));
  }
  /** The close callback: the socket is CLOSED and says so. */
  finish(): void {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit("close", 1000, Buffer.alloc(0));
  }
  /** The newcomer's verdict: the last relay-rekey or relay-status it was sent. */
  get outcome(): string | undefined {
    return this.sent
      .map((text) => JSON.parse(text).type as string)
      .filter((type) => type === "relay-rekey" || type === "relay-status")
      .at(-1);
  }
}

/**
 * A hand-driven event loop for the bridge: the monotonic clock is the test's, every
 * setTimeout the bridge makes is queued (late by `lateness(due)` ms, as a busy loop would run
 * it), and test events run at the times given. Each callback runs alone, then its microtasks
 * drain, as on a real loop.
 */
function handDriven(lateness: (due: number) => number = () => 0) {
  let clock = 10_000;
  let seq = 0;
  type Entry = {
    at: number;
    seq: number;
    run: () => void;
    timer?: boolean;
    cleared?: boolean;
    done?: boolean;
  };
  const queue: Entry[] = [];
  const ids = new Map<object, Entry>();
  let step = 0;
  /** Each timer the bridge set that has run: the step it ran as, and the clock then. */
  const timersRan: Array<{ step: number; at: number }> = [];
  const spies = [
    spyOn(performance, "now").mockImplementation(() => clock),
    spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => {
      const due = clock + Number(ms ?? 0);
      const entry: Entry = { at: due + lateness(due), seq: seq++, run, timer: true };
      queue.push(entry);
      const id = {};
      ids.set(id, entry);
      return id;
    }) as unknown as typeof setTimeout),
    spyOn(globalThis, "clearTimeout").mockImplementation(((id: object) => {
      const entry = ids.get(id);
      if (entry) entry.cleared = true;
    }) as unknown as typeof clearTimeout),
    spyOn(console, "error").mockImplementation(() => {}),
  ];
  const drain = () => new Promise<void>((resolve) => setImmediate(resolve));
  return {
    now: () => clock,
    /** Move the clock forward (never back), inside a callback. */
    advance(to: number) {
      clock = Math.max(clock, to);
    },
    at(time: number, run: () => void) {
      queue.push({ at: time, seq: seq++, run });
    },
    /** The step running now (each queued callback is one step, counted from 1). */
    step: () => step,
    timersRan,
    /** Whether a timer the bridge set is still due to run (not cleared, not run yet). */
    isLive(id: unknown): boolean {
      const entry = ids.get(id as object);
      return entry !== undefined && !entry.cleared && !entry.done;
    },
    /** Run everything queued, in time order; `check` runs after each step settles. */
    async run(check: () => void = () => {}) {
      await drain();
      check();
      for (;;) {
        const next = queue
          .filter((entry) => !entry.cleared && !entry.done)
          .sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
        if (!next) return;
        next.done = true;
        clock = Math.max(clock, next.at);
        step++;
        if (next.timer) timersRan.push({ step, at: clock });
        next.run();
        await drain();
        check();
      }
    },
    restore() {
      spies.forEach((spy) => spy.mockRestore());
    },
  };
}

/** A plugin connecting on the hand-driven bridge under key "k", asking for relay-status. */
function handConnect(bridge: Bridge, ws: FakeSocket, session: string): void {
  (bridge as any).handleConnection(ws, "k", session, undefined, true, { session, durable: true });
}

describe("hold decisions, driven by hand", () => {
  // Finding: the incumbent left OPEN 283 ms before the first deadline, and both deadlines
  // passed before the first hold's timer ran. The earlier copy must take the key and the
  // later be re-keyed, whichever hold's timer happens to run first.
  test("two overdue copies, first hold's timer first: the earlier copy takes the key", async () => {
    const a1 = 10_010;
    const a2 = 10_060;
    const d1 = a1 + REKEY_HOLD_MS;
    const d2 = a2 + REKEY_HOLD_MS;
    // Every timer runs late: the first deadline's after the second deadline has passed.
    const loop = handDriven((due) => (due <= d1 + 1 ? d2 + 10 - due : 20));
    const bridge = new Bridge();
    try {
      const incumbent = new FakeSocket();
      handConnect(bridge, incumbent, "s1");
      const first = new FakeSocket();
      const second = new FakeSocket();
      loop.at(a1, () => handConnect(bridge, first, "s2"));
      loop.at(a2, () => handConnect(bridge, second, "s3"));
      loop.at(a2 + 5, () => incumbent.emit("pong", Buffer.alloc(0)));
      loop.at(d1 - 283, () => incumbent.close());
      loop.at(d2 + 200, () => incumbent.finish());
      await loop.run();
      expect(first.outcome).toBe("relay-status");
      expect(second.outcome).toBe("relay-rekey");
      expect((bridge as any).connections.get("k")?.ws).toBe(first);
    } finally {
      bridge.close();
      loop.restore();
    }
  });

  // Finding: a pong and a close frame in one read. The pong came 59 ms before the deadline;
  // a busy callback delayed the close frame to 55 ms after it. The incumbent answered and was
  // still open at the deadline, so the copy is re-keyed, whichever handler ran last.
  test("a pong and a close in one read are decided by when each happened", async () => {
    const loop = handDriven();
    const bridge = new Bridge();
    try {
      const incumbent = new FakeSocket();
      handConnect(bridge, incumbent, "s1");
      const copy = new FakeSocket();
      const arrived = 10_010;
      const deadline = arrived + REKEY_HOLD_MS;
      loop.at(arrived, () => handConnect(bridge, copy, "s2"));
      loop.at(deadline - 59, () => {
        incumbent.emit("pong", Buffer.alloc(0));
        loop.advance(deadline + 55);
        incumbent.close(); // ws calls the socket's own close() on the peer's close frame
      });
      loop.at(deadline + 80, () => incumbent.finish());
      await loop.run();
      expect(copy.outcome).toBe("relay-rekey");
      expect((bridge as any).connections.get("k")?.ws).not.toBe(copy);
    } finally {
      bridge.close();
      loop.restore();
    }
  });

  // Finding: the incumbent's socket was CLOSING (it had left OPEN) when its own plugin's
  // reconnect arrived, before the hold's deadline. The reconnect is the incumbent, back: it
  // takes the key, the hold moves to it, and the copy is re-keyed. The copy must never be
  // filed or sent relay-status on the way.
  test("a same-session reconnect while the incumbent is CLOSING takes the key from the copy", async () => {
    const loop = handDriven();
    const bridge = new Bridge();
    try {
      const incumbent = new FakeSocket();
      handConnect(bridge, incumbent, "s1");
      const copy = new FakeSocket();
      const reconnect = new FakeSocket();
      loop.at(10_010, () => handConnect(bridge, copy, "s2"));
      loop.at(10_500, () => incumbent.close());
      loop.at(10_600, () => handConnect(bridge, reconnect, "s1"));
      loop.at(10_700, () => incumbent.finish());
      await loop.run();
      expect(copy.outcome).toBe("relay-rekey");
      expect(copy.sent.map((text) => JSON.parse(text).type)).not.toContain("relay-status");
      expect(reconnect.outcome).toBe("relay-status");
      expect((bridge as any).connections.get("k")?.ws).toBe(reconnect);
    } finally {
      bridge.close();
      loop.restore();
    }
  });

  // Finding: a held relaunch's panel retried. Its second socket (same newcomer session) came
  // while the first's close was still on its way, and each became a hold: at the deadline the
  // stale first socket was filed and the live retry re-keyed. The retry now takes the stale
  // socket's place in the one hold, against the first arrival's deadline; the stale socket is
  // neither filed nor told anything.
  test("a held newcomer's retry replaces its stale socket in the hold", async () => {
    const loop = handDriven();
    const bridge = new Bridge();
    try {
      const incumbent = new FakeSocket();
      handConnect(bridge, incumbent, "s1");
      const stale = new FakeSocket();
      const retry = new FakeSocket();
      const arrived = 10_010;
      const deadline = arrived + REKEY_HOLD_MS;
      let decidedAt: number | undefined;
      loop.at(arrived, () => handConnect(bridge, stale, "s2"));
      loop.at(10_800, () => handConnect(bridge, retry, "s2"));
      retry.send = (data: unknown, done?: (err?: Error) => void) => {
        if (String(data).includes("relay-status")) decidedAt ??= loop.now();
        FakeSocket.prototype.send.call(retry, data, done);
      };
      loop.at(13_000, () => stale.finish());
      await loop.run();
      expect(stale.outcome).toBeUndefined();
      expect(retry.outcome).toBe("relay-status");
      expect(decidedAt).toBe(deadline);
      expect((bridge as any).connections.get("k")?.ws).toBe(retry);
      expect((bridge as any).held.size).toBe(0);
    } finally {
      bridge.close();
      loop.restore();
    }
  });

  // Finding: a one-shot timer fired 0.02 ms before its monotonic deadline, so the hold was not
  // yet due, survived the flush with no timer left, and the newcomer sat on relay-pending. A
  // hold that survives its timer's flush gets a new timer for the time left (at least 1 ms).
  test("a hold timer firing just before the deadline is re-armed, and the hold is decided", async () => {
    const loop = handDriven(() => -0.02);
    const bridge = new Bridge();
    try {
      const incumbent = new FakeSocket();
      handConnect(bridge, incumbent, "s1");
      const copy = new FakeSocket();
      loop.at(10_010, () => handConnect(bridge, copy, "s2"));
      await loop.run();
      // The incumbent never answered: the newcomer is a relaunch.
      expect(copy.outcome).toBe("relay-status");
      expect((bridge as any).connections.get("k")?.ws).toBe(copy);
      expect((bridge as any).held.size).toBe(0);
    } finally {
      bridge.close();
      loop.restore();
    }
  });

  // Finding: the answer was stamped after the response parser had run, so a message that
  // arrived 10 ms before the deadline, whose parsing stalled past it, counted as late. The
  // answer is stamped when the message (or pong) reaches the socket, before any decoding.
  test("an answer is stamped when it arrives, before the response parser runs", async () => {
    const loop = handDriven();
    const bridge = new Bridge();
    try {
      const incumbent = new FakeSocket();
      handConnect(bridge, incumbent, "s1");
      const copy = new FakeSocket();
      const arrived = 10_010;
      const deadline = arrived + REKEY_HOLD_MS;
      loop.at(arrived, () => handConnect(bridge, copy, "s2"));
      loop.at(deadline - 10, () =>
        incumbent.emit("message", {
          toString() {
            loop.advance(deadline + 50); // a parser stall
            return "{}";
          },
        })
      );
      await loop.run();
      expect(copy.outcome).toBe("relay-rekey");
      expect((bridge as any).connections.get("k")?.ws).toBe(incumbent);
    } finally {
      bridge.close();
      loop.restore();
    }
  });

  // The same for a pong: its stamp is taken before any other pong handler runs.
  test("a pong is stamped before the heartbeat's pong handler runs", async () => {
    const loop = handDriven();
    const bridge = new Bridge();
    try {
      const incumbent = new FakeSocket();
      handConnect(bridge, incumbent, "s1");
      const copy = new FakeSocket();
      const arrived = 10_010;
      const deadline = arrived + REKEY_HOLD_MS;
      loop.at(arrived, () => {
        handConnect(bridge, copy, "s2");
        // Stall the heartbeat's pong handler: the listener installed just before the hold's.
        const listeners = incumbent.listeners("pong") as Array<(...args: unknown[]) => void>;
        const heartbeat = listeners.at(-2)!;
        incumbent.removeAllListeners("pong");
        for (const listener of listeners) {
          incumbent.on(
            "pong",
            listener === heartbeat
              ? (...args: unknown[]) => {
                  loop.advance(deadline + 50);
                  heartbeat(...args);
                }
              : listener
          );
        }
      });
      loop.at(deadline - 10, () => incumbent.emit("pong", Buffer.alloc(0)));
      await loop.run();
      expect(copy.outcome).toBe("relay-rekey");
      expect((bridge as any).connections.get("k")?.ws).toBe(incumbent);
    } finally {
      bridge.close();
      loop.restore();
    }
  });

  // Finding (round 29, 1a): the incumbent was CLOSING and the earlier copy had gone when the
  // incumbent's reconnect arrived between the two deadlines. Settling the earlier hold dropped
  // the incumbent from the registry, the reconnect lost its same-session priority, and the
  // later copy took the key before its own deadline. The reconnect's priority is judged by the
  // key's holder as it was when the reconnect arrived.
  test("a reconnect between two deadlines keeps the key after the earlier, gone copy settles", async () => {
    const reconnectAt = 12_030;
    const loop = handDriven((due) => (due < reconnectAt ? reconnectAt - due + 50 : 0));
    const bridge = new Bridge();
    try {
      const incumbent = new FakeSocket();
      handConnect(bridge, incumbent, "s1");
      const first = new FakeSocket();
      const later = new FakeSocket();
      const reconnect = new FakeSocket();
      loop.at(10_010, () => handConnect(bridge, first, "s2"));
      loop.at(10_060, () => handConnect(bridge, later, "s3"));
      loop.at(10_500, () => incumbent.close());
      loop.at(11_000, () => {
        first.close();
        first.finish();
      });
      loop.at(reconnectAt, () => handConnect(bridge, reconnect, "s1"));
      loop.at(reconnectAt + 100, () => incumbent.finish());
      await loop.run();
      expect(later.outcome).toBe("relay-rekey");
      expect(later.sent.map((text) => JSON.parse(text).type)).not.toContain("relay-status");
      expect(reconnect.outcome).toBe("relay-status");
      expect((bridge as any).connections.get("k")?.ws).toBe(reconnect);
    } finally {
      bridge.close();
      loop.restore();
    }
  });

  // Finding (round 29, 1b): the earlier copy was rightly re-keyed when the reconnect arrived
  // between the deadlines, but sending that re-key stalled past the later deadline, and the
  // settlement went on to decide the later hold too. A connection settles only the holds due
  // when it arrived, however long settling takes.
  test("a stall while settling cannot settle a hold that was not due when the reconnect came", async () => {
    const reconnectAt = 12_030;
    const loop = handDriven((due) => (due < reconnectAt ? reconnectAt - due + 50 : 0));
    const bridge = new Bridge();
    try {
      const incumbent = new FakeSocket();
      handConnect(bridge, incumbent, "s1");
      const first = new FakeSocket();
      const later = new FakeSocket();
      const reconnect = new FakeSocket();
      first.send = (data: unknown, done?: (err?: Error) => void) => {
        if (String(data).includes("relay-rekey")) loop.advance(12_100); // past the later deadline
        FakeSocket.prototype.send.call(first, data, done);
      };
      loop.at(10_010, () => handConnect(bridge, first, "s2"));
      loop.at(10_060, () => handConnect(bridge, later, "s3"));
      loop.at(10_100, () => incumbent.emit("pong", Buffer.alloc(0)));
      loop.at(12_020, () => incumbent.close()); // alive at the first deadline, gone by the later
      loop.at(reconnectAt, () => handConnect(bridge, reconnect, "s1"));
      loop.at(reconnectAt + 200, () => incumbent.finish());
      await loop.run();
      expect(first.outcome).toBe("relay-rekey");
      expect(later.outcome).toBe("relay-rekey");
      expect(later.sent.map((text) => JSON.parse(text).type)).not.toContain("relay-status");
      expect((bridge as any).connections.get("k")?.ws).toBe(reconnect);
    } finally {
      bridge.close();
      loop.restore();
    }
  });

  // Finding (round 29, 2): the incumbent answered on time and began closing just after the
  // deadline, so the hold was a re-key. The held session's newer socket arrived before the
  // timer ran: the settlement sent relay-rekey to the obsolete socket, and the retry then got
  // relay-status and the durable key. The retry joins the hold before anything is settled, so
  // the re-key reaches it.
  test("an overdue retry joins its hold before settling, and is re-keyed", async () => {
    const deadline = 10_010 + REKEY_HOLD_MS;
    const loop = handDriven((due) => (due < deadline + 100 ? deadline + 100 - due : 0));
    const bridge = new Bridge();
    try {
      const incumbent = new FakeSocket();
      handConnect(bridge, incumbent, "s1");
      const stale = new FakeSocket();
      const retry = new FakeSocket();
      loop.at(10_010, () => handConnect(bridge, stale, "s2"));
      loop.at(10_100, () => incumbent.emit("pong", Buffer.alloc(0)));
      loop.at(deadline + 5, () => incumbent.close());
      loop.at(deadline + 10, () => handConnect(bridge, retry, "s2"));
      await loop.run();
      expect(retry.outcome).toBe("relay-rekey");
      expect(retry.sent.map((text) => JSON.parse(text).type)).not.toContain("relay-status");
      expect(stale.outcome).toBeUndefined();
      expect((bridge as any).connections.get("k")?.ws).toBe(incumbent);
    } finally {
      bridge.close();
      loop.restore();
    }
  });

  // The same, but the hold's timer settled it before the retry came: the retry inherits the
  // re-key, and never falls through to relay-status for the durable key.
  test("a retry after its hold was re-keyed is re-keyed too", async () => {
    const deadline = 10_010 + REKEY_HOLD_MS;
    const loop = handDriven();
    const bridge = new Bridge();
    try {
      const incumbent = new FakeSocket();
      handConnect(bridge, incumbent, "s1");
      const stale = new FakeSocket();
      const retry = new FakeSocket();
      loop.at(10_010, () => handConnect(bridge, stale, "s2"));
      loop.at(10_100, () => incumbent.emit("pong", Buffer.alloc(0)));
      loop.at(deadline + 5, () => incumbent.close());
      loop.at(deadline + 50, () => handConnect(bridge, retry, "s2"));
      loop.at(deadline + 100, () => incumbent.finish());
      await loop.run();
      expect(stale.outcome).toBe("relay-rekey");
      expect(retry.outcome).toBe("relay-rekey");
      expect(retry.sent.map((text) => JSON.parse(text).type)).not.toContain("relay-status");
      expect((bridge as any).connections.get("k")).toBeUndefined();
    } finally {
      bridge.close();
      loop.restore();
    }
  });

  // Finding (round 29, 3): the panel's older upgrade was delayed until its newer socket was
  // held; it then replaced the newer socket in the hold (which closed it) and disconnected, so
  // the key ended with no holder. Every same-session socket is kept as a candidate: the
  // newest one still open represents the newcomer, so the live newer socket takes over.
  test("a delayed older upgrade that joins the hold and leaves cannot strand the key", async () => {
    const loop = handDriven();
    const bridge = new Bridge();
    try {
      const incumbent = new FakeSocket();
      handConnect(bridge, incumbent, "s1");
      const newer = new FakeSocket();
      const older = new FakeSocket();
      loop.at(10_010, () => handConnect(bridge, newer, "s2"));
      loop.at(10_500, () => handConnect(bridge, older, "s2"));
      loop.at(10_600, () => {
        older.close();
        older.finish();
      });
      await loop.run();
      // The incumbent never answered: the newcomer is a relaunch, and its live socket files.
      expect(newer.outcome).toBe("relay-status");
      expect(older.outcome).toBeUndefined();
      expect(newer.readyState).toBe(WebSocket.OPEN);
      expect((bridge as any).connections.get("k")?.ws).toBe(newer);
    } finally {
      bridge.close();
      loop.restore();
    }
  });

  test("the re-keyed session memory is bounded, forgetting the oldest first", () => {
    const bridge = new Bridge();
    try {
      for (let i = 0; i < MAX_REKEYED_SESSIONS + 10; i++) {
        (bridge as any).rememberRekeyed("k", `s${i}`);
      }
      const remembered: Set<string> = (bridge as any).rekeyedSessions;
      expect(remembered.size).toBe(MAX_REKEYED_SESSIONS);
      expect(remembered.has("k\ns0")).toBe(false);
      expect(remembered.has(`k\ns${MAX_REKEYED_SESSIONS + 9}`)).toBe(true);
    } finally {
      bridge.close();
    }
  });

  /** A small seeded generator (mulberry32), so a failing iteration can be replayed. */
  function seeded(seed: number): () => number {
    let state = seed | 0;
    return () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const RANDOM_SEED = 20261205;
  const RANDOM_ITERATIONS = 5000;

  /**
   * How the incumbent's plugin behaves during the holds:
   * - "plain": it stays on its socket (which may answer, and may leave).
   * - "rehold": it reconnects mid-hold while its old socket is still OPEN.
   * - "closing-early": its old socket leaves OPEN (CLOSING), then it reconnects before any
   *   deadline, while the old socket is still CLOSING.
   * - "closing-late": the same, but it reconnects only after every deadline has passed.
   * - "closing-between": two copies; its reconnect arrives between their deadlines, before
   *   any hold timer has run, and the earlier copy may have gone by then. Its old socket may
   *   answer, and may leave, before the reconnect.
   */
  type Plugin = "plain" | "rehold" | "closing-early" | "closing-late" | "closing-between";
  const PLUGINS: Plugin[] = ["plain", "rehold", "closing-early", "closing-late", "closing-between"];
  /**
   * How copy 0's panel retries, on a second socket of the same session:
   * - "early": a newer socket, well before the deadline, while the first's close is on its way.
   * - "overdue": a newer socket after copy 0's deadline, before or after its timer has run.
   * - "out-of-order": a delayed older upgrade, arriving after the first socket and then
   *   leaving, before anything is decided.
   */
  type Retry = "none" | "early" | "overdue" | "out-of-order";

  // Whatever order the callbacks run in, each copy's outcome and the key's final holder follow
  // the model below. The callbacks: hold timers late by up to 400 ms or early by up to 1 ms;
  // the answer (a pong, or a message whose parsing stalls up to 100 ms), the departure and the
  // close callback at random times, sometimes an answer and a close frame in one read; one or
  // two copies; copy 0's panel retrying (`Retry`); and sometimes a stall of up to 300 ms
  // while a decision is delivered to a copy.
  //
  // The model:
  // - The incumbent-session reconnect wins. A reconnect before any hold is decided takes the
  //   key, even while the old socket is CLOSING ("rehold", "closing-early"): every hold moves
  //   to it as a re-hold and is decided by decideHold against the reconnect's facts. A
  //   reconnect after every deadline ("closing-late") arrives once the holds are decided
  //   against the old socket's facts: it takes the key if no copy was filed, and is otherwise
  //   held against the filed copy, which answers, and re-keyed. A reconnect between two
  //   deadlines ("closing-between") settles only the earlier hold, by the old socket's facts:
  //   if that copy is still there and is filed, it has the key and the reconnect is re-keyed;
  //   otherwise the reconnect takes the key, and the later copy is re-keyed, however long
  //   delivering the earlier decision stalls.
  // - The latest same-session newcomer socket represents the newcomer: the newest still open.
  //   An early or overdue retry gets copy 0's decision, by copy 0's original deadline; the
  //   stale socket is told nothing, unless the decision reached it before the retry arrived,
  //   and then the retry inherits it. A delayed older upgrade that leaves is told nothing, and
  //   the first socket gets the decision.
  // - Holds are decided by decideHold in deadline order, and a copy is filed only over the
  //   holds' incumbent: once one copy has the key, a later "file" is a re-key.
  // After every step, every registered hold has a live timer. At the end no hold is left; if
  // any participant's socket is still open, exactly one is, and it holds the key; and no
  // newcomer session was sent relay-status after one of its sockets was sent relay-rekey.
  test(`randomised callback orders always match the hold model (seed ${RANDOM_SEED}, ${RANDOM_ITERATIONS} runs)`, async () => {
    for (let run = 0; run < RANDOM_ITERATIONS; run++) {
      const seed = RANDOM_SEED + run;
      const random = seeded(seed);
      const between = (low: number, high: number) => low + random() * (high - low);
      // Hold timers that could otherwise run before this (due before it, or up to 1 ms after
      // it and early) run no earlier than it ("closing-between").
      let timersNotBefore = 0;
      const loop = handDriven((due) =>
        due < timersNotBefore + 1
          ? timersNotBefore - due + random() * 400
          : random() < 0.2
            ? -random()
            : random() * 400
      );
      const bridge = new Bridge();
      try {
        const incumbent = new FakeSocket();
        handConnect(bridge, incumbent, "s1");
        const plugin = PLUGINS[Math.floor(random() * PLUGINS.length)];
        const midway = plugin === "closing-between";
        const twoCopies = midway || random() < 0.5;
        const retryRoll = random();
        // An overdue retry is modelled with the plain incumbent only.
        const retried: Retry = midway
          ? "none"
          : retryRoll < 0.4
            ? "none"
            : retryRoll < 0.55
              ? "early"
              : retryRoll < 0.85 && plugin === "plain"
                ? "overdue"
                : "out-of-order";
        const arrivals = [between(10_001, 10_100)];
        if (twoCopies) arrivals.push(between(arrivals[0] + 1, arrivals[0] + 100));
        const copies = arrivals.map(() => new FakeSocket());
        const deadlines: number[] = [];
        arrivals.forEach((at, k) =>
          loop.at(at, () => {
            deadlines[k] = loop.now() + REKEY_HOLD_MS;
            handConnect(bridge, copies[k], `c${k}`);
          })
        );
        const firstDeadline = arrivals[0] + REKEY_HOLD_MS;
        const lastDeadline = arrivals.at(-1)! + REKEY_HOLD_MS;
        let from = arrivals.at(-1)!;
        // Copy 0's panel retrying: same session, another socket.
        const retry = new FakeSocket();
        const older = new FakeSocket();
        const representatives =
          retried === "early" || retried === "overdue" ? [retry, ...copies.slice(1)] : copies;
        let retryStep = Infinity;
        if (retried === "early" || retried === "overdue") {
          const retryAt =
            retried === "early"
              ? between(arrivals[0] + 1, firstDeadline - 500)
              : between(firstDeadline, firstDeadline + 300);
          // An early retry comes before anything can be decided; an overdue one may not.
          if (retried === "early") from = Math.max(from, retryAt);
          loop.at(retryAt, () => {
            retryStep = loop.step();
            handConnect(bridge, retry, "c0");
          });
          // The stale socket's close, still on its way when the retry arrives.
          loop.at(between(retryAt, retryAt + 400), () => copies[0].finish());
        } else if (retried === "out-of-order") {
          const olderAt = between(arrivals[0] + 1, firstDeadline - 600);
          const goneAt = between(olderAt + 1, olderAt + 300);
          from = Math.max(from, goneAt);
          loop.at(olderAt, () => handConnect(bridge, older, "c0"));
          loop.at(goneAt, () => {
            older.close();
            older.finish();
          });
        }
        const newcomers = [...copies, retry, older];
        const session = (ws: FakeSocket) => (copies[1] === ws ? "c1" : "c0");
        const log: Array<{ ws: FakeSocket; type: string }> = [];
        const sendStall = random() < 0.3 ? between(0, 300) : 0;
        for (const ws of newcomers) {
          // A filed copy is a live plugin: it answers a later newcomer's probe.
          ws.answersPings = true;
          ws.log = log;
          ws.onSend = (type) => {
            if (type === "relay-rekey" || type === "relay-status") {
              loop.advance(loop.now() + sendStall);
            }
          };
        }

        const reconnect = new FakeSocket();
        let reconnectAt: number | undefined;
        if (plugin === "rehold") {
          reconnectAt = between(from + 1, firstDeadline - 1);
        } else if (plugin === "closing-early") {
          reconnectAt = between(from + 2, firstDeadline - 1);
          loop.at(between(from + 1, reconnectAt), () => incumbent.close());
        } else if (plugin === "closing-late") {
          reconnectAt = between(lastDeadline + 1, lastDeadline + 600);
        } else if (midway) {
          reconnectAt = between(firstDeadline, lastDeadline);
          timersNotBefore = reconnectAt;
        }
        // "closing-between": the earlier copy has sometimes gone before the reconnect.
        const firstGone = midway && random() < 0.5;
        if (firstGone) {
          loop.at(between(from + 1, firstDeadline - 1), () => {
            copies[0].close();
            copies[0].finish();
          });
        }
        if (reconnectAt !== undefined) {
          const at = reconnectAt;
          loop.at(at, () => handConnect(bridge, reconnect, "s1"));
          // The old socket's own close callback, whenever it comes after the reconnect.
          loop.at(between(at, at + 400), () => incumbent.finish());
        }
        // The socket whose facts decide the holds: the one the copies are held against when
        // they are decided.
        const target = plugin === "rehold" || plugin === "closing-early" ? reconnect : incumbent;
        if (target === reconnect) from = reconnectAt!;
        const late = plugin === "closing-late";
        // The old socket's own events all come before its reconnect, when it has one.
        const before = late || midway ? reconnectAt! : undefined;
        const leaveAt = late
          ? between(from + 1, before!)
          : random() < 0.3
            ? undefined
            : between(from + 1, before ?? lastDeadline + 400);
        const byMessage = random() < 0.4;
        const stall = between(0, 100);
        // A quarter of answers come within a stall before a deadline, where a late stamp counts.
        const aimed = [firstDeadline, lastDeadline][Math.floor(random() * 2)];
        const answerBy = before === undefined ? lastDeadline + 400 : (leaveAt ?? before);
        const aimedBefore = Math.min(aimed, answerBy);
        const canAim = aimed - stall > from + 1 && aimedBefore > aimed - stall;
        const answerAt =
          random() < 0.3
            ? undefined
            : random() < 0.25 && canAim
              ? between(aimed - stall, aimedBefore)
              : between(from + 1, answerBy);
        let answeredAt: number | undefined;
        const answer = () => {
          answeredAt ??= loop.now();
          if (!byMessage) return void target.emit("pong", Buffer.alloc(0));
          // The response parser stalls on this message; the answer is its arrival.
          const now = loop.now();
          target.emit("message", {
            toString() {
              loop.advance(now + stall);
              return "{}";
            },
          });
        };
        // ws calls the socket's own close() when the peer's close frame arrives.
        const leave = () => target.close();
        const oneRead = answerAt !== undefined && leaveAt !== undefined && random() < 0.3;
        if (oneRead) {
          // One read carries both frames; a busy callback spreads them over the gap.
          const [first, second] = answerAt! < leaveAt! ? [answer, leave] : [leave, answer];
          loop.at(Math.min(answerAt!, leaveAt!), () => {
            first();
            loop.advance(Math.max(answerAt!, leaveAt!));
            second();
          });
        } else {
          if (answerAt !== undefined) loop.at(answerAt, answer);
          if (leaveAt !== undefined) loop.at(leaveAt, leave);
        }
        // The old socket's close callback: a drop, so a flush of the key.
        let finished: { step: number; at: number } | undefined;
        if (leaveAt !== undefined && before === undefined) {
          loop.at(between(leaveAt, leaveAt + 400), () => {
            finished = { step: loop.step(), at: loop.now() };
            target.finish();
          });
        }
        const name = (ws: unknown) =>
          ws === undefined
            ? "nobody"
            : ws === incumbent
              ? "incumbent"
              : ws === reconnect
                ? "reconnect"
                : ws === retry
                  ? "c0-retry"
                  : ws === older
                    ? "c0-older"
                    : `c${copies.indexOf(ws as FakeSocket)}`;
        const scenario = {
          seed,
          plugin,
          twoCopies,
          retried,
          firstGone,
          sendStall,
          answerAt,
          byMessage,
          leaveAt,
          reconnectAt,
          oneRead,
        };
        await loop.run(() => {
          const held = [...(bridge as any).held];
          expect({
            ...scenario,
            at: loop.now(),
            withoutTimer: held.filter((hold) => !loop.isLive(hold.timer)).length,
          }).toEqual({ ...scenario, at: loop.now(), withoutTimer: 0 });
        });

        const verdict = (decision: "rekey" | "file") =>
          decision === "file" ? "relay-status" : "relay-rekey";
        const decide = (k: number) =>
          decideHold({
            deadline: deadlines[k],
            firstHold: target === incumbent,
            answeredAt,
            leftOpenAt: leftOpenAt(target as unknown as WebSocket),
          });
        let filed: FakeSocket | undefined;
        let expected: Array<string | undefined>;
        let expectedHolder: FakeSocket | undefined;
        let reconnectOutcome: string | undefined;
        if (midway) {
          // Only the earlier hold is settled when the reconnect comes; the later one moves to it.
          const first = decide(0);
          if (!firstGone && first === "file") filed = copies[0];
          expected = [firstGone ? undefined : verdict(first), "relay-rekey"];
          expectedHolder = filed ?? reconnect;
          reconnectOutcome = filed ? "relay-rekey" : "relay-status";
        } else {
          expected = representatives.map((copy, k) => {
            if (decide(k) === "file" && !filed) {
              filed = copy;
              return "relay-status";
            }
            return "relay-rekey";
          });
          expectedHolder = filed ?? (late ? reconnect : leaveAt !== undefined ? undefined : target);
          reconnectOutcome =
            reconnectAt === undefined ? undefined : late && filed ? "relay-rekey" : "relay-status";
        }
        // An overdue retry's stale socket hears copy 0's decision only if a flush of the key
        // settled that hold before the retry arrived: a hold timer or the old socket's drop,
        // at a moment when the hold's outcome was fixed (due, or the old socket had left).
        const left = leftOpenAt(incumbent as unknown as WebSocket);
        const settledBeforeRetry = [...loop.timersRan, ...(finished ? [finished] : [])].some(
          ({ step, at }) =>
            step < retryStep && (at >= deadlines[0] || (left !== undefined && left <= at))
        );
        const staleHeard = retried === "overdue" && settledBeforeRetry ? expected[0] : undefined;
        const holder = (bridge as any).connections.get("k")?.ws;
        const participants = [incumbent, ...newcomers, reconnect].filter(
          (ws) =>
            (ws !== reconnect || reconnectAt !== undefined) &&
            (ws !== retry || representatives[0] === retry) &&
            (ws !== older || retried === "out-of-order")
        );
        const open = participants.filter((ws) => ws.readyState === WebSocket.OPEN);
        // No newcomer session is sent relay-status after relay-rekey.
        const rekeyedFirst = (["c0", "c1"] as const).filter((own) => {
          const sent = log.filter((entry) => session(entry.ws) === own).map((e) => e.type);
          const rekeyAt = sent.indexOf("relay-rekey");
          return rekeyAt >= 0 && sent.indexOf("relay-status", rekeyAt) >= 0;
        });
        expect({
          ...scenario,
          outcomes: representatives.map((copy) => copy.outcome),
          stale:
            retried === "early" || retried === "overdue"
              ? copies[0].outcome
              : retried === "out-of-order"
                ? older.outcome
                : undefined,
          reconnect: reconnect.outcome,
          holder: name(holder),
          held: (bridge as any).held.size,
          oneOpenHolder: open.length === 0 || (open.length === 1 && open[0] === holder),
          statusAfterRekey: rekeyedFirst,
        }).toEqual({
          ...scenario,
          outcomes: expected,
          stale: staleHeard,
          reconnect: reconnectOutcome,
          holder: name(expectedHolder),
          held: 0,
          oneOpenHolder: true,
          statusAfterRekey: [],
        });
      } finally {
        bridge.close();
        loop.restore();
      }
    }
  }, 120_000);
});
