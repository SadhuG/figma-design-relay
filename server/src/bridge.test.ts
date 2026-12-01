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
  REQUEST_TIMEOUT_MS,
  matchFile,
  timeoutMessage,
} from "./bridge.js";
import { Follower } from "./follower.js";
import { WebSocket } from "ws";
import type { BridgeRequest } from "./types.js";

let leader: Leader;
let sockets: WebSocket[];
beforeEach(async () => {
  sockets = [];
  leader = new Leader(0);
  await leader.start();
});
afterEach(() => {
  sockets.forEach((socket) => socket.terminate());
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
    // The leader names the file that answered, so a follower can label and pin by it.
    expect(await res.json()).toEqual({
      data: "ok",
      fileKey: "target",
      fileName: "Unknown",
      matchedBy: "key",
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

  test("the bridge sends an unknown key to the only file and returns the notice", async () => {
    const only = await connectNamed("only", "Solo File");
    answerOnce(only, { ok: true });
    const resp = await leader.getBridge().send("get_node", ["1:1"], "stale-key");
    expect(resp.data).toEqual({ ok: true });
    expect(resp.notice).toContain("Solo File");
    expect(resp.notice).toContain("only");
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
