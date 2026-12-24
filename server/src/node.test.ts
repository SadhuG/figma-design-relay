import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { REQUEST_TIMEOUT_MS, timeoutMessage } from "./bridge.js";
import { WAIT_LIMIT_MS } from "./jobs.js";
import { FOLLOWER_RPC_TIMEOUT_MS, Follower } from "./follower.js";
import { CallHistory } from "./history.js";
import { Leader } from "./leader.js";
import { Node } from "./node.js";
import { registerTools } from "./tools.js";
import { RUN_SCRIPT_FONTS } from "./types.js";
import { VERSION } from "./version.js";

/**
 * A stand-in for a 0.14 leader: `/rpc` answers everything (its validation would strip `use` and
 * `targetNodeId`), and any other path is a bare 404, as 0.14's router does. Its list_files
 * claims this version, as the leader that answered the lookup did before the swap.
 */
async function oldLeaderAfterSwap() {
  const http = await import("node:http");
  const seen: Array<{ url: string; tool?: string }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      seen.push({ url: req.url ?? "", tool: body.tool });
      if (req.url !== "/rpc" || req.method !== "POST") {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify(
          body.tool === "list_files"
            ? {
                data: [{ fileKey: "relay-a", fileName: "A", pluginVersion: VERSION }],
                serverVersion: VERSION,
              }
            : { data: { ran: body.tool, params: body.params } }
        )
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return { port, seen, close: () => server.close() };
}

test("a guarded follower call goes on /rpc/v15, which an older leader refuses before dispatch", async () => {
  const old = await oldLeaderAfterSwap();
  try {
    const handlers = new Map<string, (args: any) => Promise<any>>();
    const follower = new Node(old.port);
    registerTools(
      { tool: (name: string, ...args: any[]) => handlers.set(name, args.at(-1)) } as any,
      follower,
      old.port
    );
    // The lookup saw a current leader; the call lands on an old one.
    const script = await handlers.get("run_script")!({ code: "return 1;", use: ["slug"] });
    expect(script.isError).toBe(true);
    expect(script.content[0].text).toContain("older than 0.15.0");
    expect(script.content[0].text).toContain("Nothing was sent");
    const image = await handlers.get("create_image")!({
      source: "data:image/png;base64,AAEC",
      targetNodeId: "1:9",
    });
    expect(image.isError).toBe(true);
    // Neither reached the old leader's /rpc, where it would have run without `use` or the target.
    const dispatched = old.seen.filter((s) => s.url === "/rpc" && s.tool !== "list_files");
    expect(dispatched).toEqual([]);
    expect(old.seen.some((s) => s.url === "/rpc/v15")).toBe(true);
  } finally {
    old.close();
  }
});

test("a follower's cursor continuation goes on /rpc/v15: an older leader refuses it, never reads afresh", async () => {
  const old = await oldLeaderAfterSwap();
  try {
    const follower = new Follower(`http://127.0.0.1:${old.port}`);
    const err = await follower
      .sendWithParams("get_document", undefined, { cursor: "eyJ9" }, "relay-a")
      .catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("Restart the other relay session");
    expect(old.seen.map((s) => s.url)).toEqual(["/rpc/v15"]);
    // Without a cursor the read is a plain one, on /rpc.
    await follower.sendWithParams("get_document", undefined, {}, "relay-a");
    expect(old.seen.map((s) => s.url)).toEqual(["/rpc/v15", "/rpc"]);
  } finally {
    old.close();
  }
});

test("side stroke weights go on /rpc/v15.2, which an older leader refuses before dispatch", async () => {
  const old = await oldLeaderAfterSwap();
  try {
    const follower = new Follower(`http://127.0.0.1:${old.port}`);
    const err = await follower
      .sendWithParams("set_stroke_properties", ["1:2"], { strokeRightWeight: 6 }, "relay-a")
      .catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("older than 0.15.2");
    expect(old.seen.map((s) => s.url)).toEqual(["/rpc/v15.2"]);
  } finally {
    old.close();
  }
});

test("a screenshot batch that overwrites goes on /rpc/v15.2 too, pinned or not", async () => {
  const old = await oldLeaderAfterSwap();
  try {
    const follower = new Follower(`http://127.0.0.1:${old.port}`);
    const items = [
      { nodeId: "1:1", outputPath: "new.png" },
      { nodeId: "1:2", outputPath: "old.png", overwrite: true },
    ];
    for (const options of [{}, { exact: true, session: "s1" }]) {
      const err = await follower
        .sendWithParams("save_screenshots", undefined, { items }, "relay-a", undefined, options)
        .catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toContain("older than 0.15.2");
    }
    expect(old.seen.map((s) => s.url)).toEqual(["/rpc/v15.2", "/rpc/v15.2"]);
  } finally {
    old.close();
  }
});

test("an unguarded follower call still uses /rpc, which every leader serves", async () => {
  const old = await oldLeaderAfterSwap();
  try {
    const follower = new Follower(`http://127.0.0.1:${old.port}`);
    await follower.sendWithParams("run_script", undefined, { code: "1" }, "relay-a");
    await follower.sendWithParams("run_script", undefined, { code: "1", use: [] }, "relay-a");
    expect(old.seen.map((s) => s.url)).toEqual(["/rpc", "/rpc"]);
  } finally {
    old.close();
  }
});

test("a current leader serves /rpc/v15 and /rpc/v15.2 like /rpc", async () => {
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  const plugin = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=v15&pluginVersion=${VERSION}`);
  await new Promise<void>((resolve, reject) => {
    plugin.once("open", resolve);
    plugin.once("error", reject);
  });
  const seen: any[] = [];
  plugin.on("message", (raw) => {
    const request = JSON.parse(raw.toString());
    seen.push(request);
    plugin.send(JSON.stringify({ ...request, data: { ok: true } }));
  });
  try {
    const follower = new Follower(`http://127.0.0.1:${port}`);
    const resp = await follower.sendWithParams(
      "run_script",
      undefined,
      { code: "return 1;", use: ["slug"] },
      "v15"
    );
    expect(resp.data).toEqual({ ok: true });
    expect(seen[0].params.use).toEqual(["slug"]);
    await follower.sendWithParams(
      "set_stroke_properties",
      ["1:2"],
      { strokeRightWeight: 6 },
      "v15"
    );
    expect(seen[1]).toMatchObject({ nodeIds: ["1:2"], params: { strokeRightWeight: 6 } });
  } finally {
    plugin.terminate();
    leader.stop();
  }
});

/**
 * Waits for the plugin socket to open. If it never does, stops the socket and everything given
 * before rethrowing, so a failed handshake leaves no leader holding a port.
 */
async function openOrStop(
  socket: WebSocket,
  ...running: Array<{ stop(): unknown } | undefined>
): Promise<void> {
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
  } catch (error) {
    socket.terminate();
    for (const item of running) item?.stop();
    throw error;
  }
}

test("failed leader attempts release their heartbeat intervals", async () => {
  const leader = new Leader(0);
  await leader.start();
  const node = new Node(leader.address()!.port);
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const active = new Set<ReturnType<typeof setInterval>>();
  const set = spyOn(globalThis, "setInterval").mockImplementation(((...args: any[]) => {
    const timer = (originalSetInterval as any)(...args);
    active.add(timer);
    return timer;
  }) as typeof setInterval);
  const clear = spyOn(globalThis, "clearInterval").mockImplementation((timer) => {
    active.delete(timer as ReturnType<typeof setInterval>);
    originalClearInterval(timer);
  });
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(node.becomeLeader()).rejects.toThrow("already in use");
    }
    node.stop();
    expect(active.size).toBe(0);
  } finally {
    set.mockRestore();
    clear.mockRestore();
    active.forEach(originalClearInterval);
    node.stop();
    leader.stop();
  }
});

test("follower sees the same timeout message", async () => {
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  const plugin = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=silent`);
  await openOrStop(plugin, leader);
  const received = new Promise<{ requestId: string }>((resolve) =>
    plugin.once("message", (data) => resolve(JSON.parse(data.toString())))
  );
  // Capture only the bridge's request timer so the test fires it by hand.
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
    const node = new Node(port); // never became leader, so it proxies over /rpc
    const caught = node
      .sendWithParams("get_node", ["1:1"], undefined, "silent")
      .catch((err: Error) => err);
    const request = await received;
    expect(captured).toHaveLength(1);
    captured[0]();
    const err = await caught;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(timeoutMessage("get_node", request.requestId));
  } finally {
    spy.mockRestore();
    plugin.terminate();
    leader.stop();
  }
});

test("a tracked call through a follower answers running", async () => {
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  const plugin = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=slow`);
  await new Promise<void>((resolve, reject) => {
    plugin.once("open", resolve);
    plugin.once("error", reject);
  });
  const received = new Promise<{ requestId: string }>((resolve) =>
    plugin.once("message", (data) => resolve(JSON.parse(data.toString())))
  );
  // Capture only the wait-limit timer so the test fires it by hand.
  const realSetTimeout = globalThis.setTimeout;
  const captured: Array<() => void> = [];
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((
    handler: () => void,
    ms?: number,
    ...rest: unknown[]
  ) => {
    if (ms === WAIT_LIMIT_MS) {
      captured.push(handler);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }
    return (realSetTimeout as any)(handler, ms, ...rest);
  }) as typeof setTimeout);
  try {
    const node = new Node(port); // never became leader, so it proxies over /rpc
    const result = node.sendWithParams("run_script", undefined, { code: "1" }, "slow");
    const request = await received;
    expect(captured).toHaveLength(1);
    captured[0]();
    const resp = await result;
    expect(resp.error).toBeUndefined();
    expect(resp.data).toMatchObject({ state: "running", jobId: request.requestId });
  } finally {
    spy.mockRestore();
    plugin.terminate();
    leader.stop();
  }
});

test("notice survives the follower hop", async () => {
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  const plugin = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=real&fileName=Real%20File`);
  await openOrStop(plugin, leader);
  plugin.once("message", (raw) => {
    const request = JSON.parse(raw.toString());
    plugin.send(JSON.stringify({ ...request, data: { shape: "unchanged" } }));
  });
  try {
    const node = new Node(port); // never became leader, so it proxies over /rpc
    const resp = await node.sendWithParams("get_node", ["1:1"], undefined, "stale-key");
    expect(resp.data).toEqual({ shape: "unchanged" });
    expect(resp.notice).toContain("Real File");
    expect(resp.notice).toContain("real");
  } finally {
    plugin.terminate();
    leader.stop();
  }
});

test("a follower is refused an unknown relay- key", async () => {
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  const plugin = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=real&fileName=Real%20File`);
  await openOrStop(plugin, leader);
  try {
    const node = new Node(port);
    const err = await node
      .sendWithParams("get_node", ["1:1"], undefined, "relay-zzz-1")
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    // The same refusal as on the leader itself, listing what is open.
    expect((err as Error).message).toContain("That file is not open in Figma");
    expect((err as Error).message).toContain("Real File (real)");
  } finally {
    plugin.terminate();
    leader.stop();
  }
});

test("a follower reports and compares against the leader's version, not its own", async () => {
  const fakeLeader = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () =>
      Response.json({
        data: [{ fileKey: "k1", fileName: "Brand", pluginVersion: "9.9.9", build: "stable" }],
        serverVersion: "9.9.9",
      }),
  });
  try {
    const handlers = new Map<string, (...args: any[]) => Promise<any>>();
    registerTools(
      { tool: (name: string, ...args: any[]) => handlers.set(name, args.at(-1)) } as any,
      { listConnectedFiles: () => undefined } as any,
      fakeLeader.port
    );
    const result = await handlers.get("list_files")!();
    const text: string = result.content[1].text;
    expect(text.split("\n")[0]).toBe("Relay server v9.9.9");
    expect(text).toContain("the leader is v9.9.9");
    expect(text).toContain("Restart the older one");
    // The plugin matches the leader, so no per-file warning.
    expect(text).not.toContain("plugin v9.9.9 but");
  } finally {
    fakeLeader.stop(true);
  }
});

// A blank fileKey names no file; it must not fall through to "the only open file".
for (const role of ["leader", "follower"] as const) {
  test(`search_design_system refuses a blank fileKey on a ${role}`, async () => {
    const probe = new Leader(0);
    await probe.start();
    const port = probe.address()!.port;
    let leader: Leader | undefined = probe;
    const node = new Node(port);
    if (role === "leader") {
      probe.stop();
      leader = undefined;
      await node.becomeLeader();
    }
    const plugin = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=only&fileName=Only`);
    await openOrStop(plugin, node, leader);
    let received = false;
    plugin.on("message", () => {
      received = true;
    });
    try {
      const handlers = new Map<string, (...args: any[]) => Promise<any>>();
      registerTools(
        { tool: (name: string, ...args: any[]) => handlers.set(name, args.at(-1)) } as any,
        node,
        port
      );
      for (const fileKey of ["", "   "]) {
        const result = await handlers.get("search_design_system")!({ query: "button", fileKey });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("fileKey is empty");
      }
      expect(received).toBe(false);
    } finally {
      plugin.terminate();
      node.stop();
      leader?.stop();
    }
  });
}

test("a real leader answers list_files with its own version", async () => {
  const leader = new Leader(0);
  await leader.start();
  try {
    const response = await fetch(`http://127.0.0.1:${leader.address()!.port}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tool: "list_files" }),
    });
    expect((await response.json()).serverVersion).toBe(VERSION);
  } finally {
    leader.stop();
  }
});

test("a follower's list_files keeps durable and names a non-durable key", async () => {
  const leader = new Leader(0);
  await leader.start();
  const socket = new WebSocket(
    `ws://127.0.0.1:${leader.address()!.port}/ws?fileKey=k1&fileName=Brand&session=s1&durable=0`
  );
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const handlers = new Map<string, (...args: any[]) => Promise<any>>();
    registerTools(
      { tool: (name: string, ...args: any[]) => handlers.set(name, args.at(-1)) } as any,
      { listConnectedFiles: () => undefined } as any,
      leader.address()!.port
    );
    const result = await handlers.get("list_files")!();
    expect(JSON.parse(result.content[0].text)).toEqual([
      { fileKey: "k1", fileName: "Brand", durable: false },
    ]);
    expect(result.content[1].text).toContain(
      "Brand (k1): key lasts only this session (the file is read-only or its id could not be saved)."
    );
  } finally {
    socket.terminate();
    leader.stop();
  }
});

test("fonts, fontsOptional, family and refresh survive the follower hop", async () => {
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  // A current plugin: the relay refuses `use` on a socket older than 0.15.0.
  const plugin = new WebSocket(
    `ws://127.0.0.1:${port}/ws?fileKey=real&fileName=Real%20File&pluginVersion=${VERSION}`
  );
  await openOrStop(plugin, leader);
  const seen: any[] = [];
  plugin.on("message", (raw) => {
    const request = JSON.parse(raw.toString());
    seen.push(request);
    plugin.send(JSON.stringify({ ...request, data: { ok: true } }));
  });
  try {
    const node = new Node(port); // never became leader, so it proxies over /rpc
    const fonts = [{ family: "Inter", style: "Bold" }];
    // A script that names fonts always travels as run_script_fonts, never as plain run_script.
    await node.sendWithParams(
      RUN_SCRIPT_FONTS,
      undefined,
      { code: "1", fonts, fontsOptional: true },
      "real"
    );
    await node.sendWithParams("list_fonts", undefined, { family: "int", refresh: true }, "real");
    await node.sendWithParams(
      "script_helpers",
      undefined,
      { action: "save", name: "slug-tools", code: "return {};" },
      "real"
    );
    await node.sendWithParams(
      "run_script",
      undefined,
      { code: "return slugify;", use: ["slug-tools"] },
      "real"
    );
    await node.sendWithParams("check_layout", ["1:2"], { deep: true, maxFindings: 25 }, "real");
    await node.sendWithParams(
      "find_free_space",
      undefined,
      { pageId: "0:1", width: 300, height: 200, nearNodeId: "1:5", prefer: "below", gap: 80 },
      "real"
    );
    const script = seen.find((r) => r.type === RUN_SCRIPT_FONTS);
    expect(script.params).toMatchObject({ code: "1", fonts, fontsOptional: true });
    const helper = seen.find((r) => r.type === "script_helpers");
    expect(helper.params).toMatchObject({ action: "save", name: "slug-tools", code: "return {};" });
    const used = seen.filter((r) => r.type === "run_script").find((r) => r.params.use);
    expect(used.params.use).toEqual(["slug-tools"]);
    const listed = seen.find((r) => r.type === "list_fonts");
    expect(listed.params).toMatchObject({ family: "int", refresh: true });
    const free = seen.find((r) => r.type === "find_free_space");
    expect(free.params).toMatchObject({
      pageId: "0:1",
      width: 300,
      height: 200,
      nearNodeId: "1:5",
      prefer: "below",
      gap: 80,
    });
    const checked = seen.find((r) => r.type === "check_layout");
    expect(checked.nodeIds).toEqual(["1:2"]);
    expect(checked.params).toMatchObject({ deep: true, maxFindings: 25 });
  } finally {
    plugin.terminate();
    leader.stop();
  }
});

test("get_job round-trips through a follower", async () => {
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  const jobs = leader.getBridge().jobs;
  jobs.create({
    jobId: "req-f",
    tool: "run_script",
    fileKey: "k",
    fileName: "K",
    paramsHash: "",
    preview: "run_script",
  });
  jobs.settle("req-f", { type: "run_script", requestId: "req-f", data: "via leader" });
  const node = new Node(port);
  node.becomeFollower();
  try {
    const found = await node.sendWithParams("get_job", undefined, { jobId: "req-f" });
    expect(found.data).toMatchObject({ state: "done", data: "via leader" });
    const lost = await node.sendWithParams("get_job", undefined, { jobId: "nope" });
    expect(lost.data).toMatchObject({ state: "lost" });
    const list = await node.sendWithParams("get_job", undefined, undefined, "k");
    expect((list.data as { jobs: Array<{ jobId: string }> }).jobs[0].jobId).toBe("req-f");
    await expect(node.sendWithParams("get_job", undefined, { waitMs: 60_001 })).rejects.toThrow();
  } finally {
    node.stop();
    leader.stop();
  }
});

test("cancel_job round-trips through a follower", async () => {
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  const jobs = leader.getBridge().jobs;
  jobs.create({
    jobId: "req-c",
    tool: "run_script",
    fileKey: "k",
    fileName: "K",
    paramsHash: "",
    preview: "run_script",
  });
  jobs.settle("req-c", { type: "run_script", requestId: "req-c", data: "done already" });
  const node = new Node(port);
  node.becomeFollower();
  try {
    const finished = await node.sendWithParams("cancel_job", undefined, { jobId: "req-c" });
    expect(finished.error).toBeUndefined();
    expect(finished.data).toMatchObject({ jobId: "req-c", state: "done" });
    const lost = await node.sendWithParams("cancel_job", undefined, { jobId: "nope" });
    expect(lost.data).toMatchObject({ state: "lost" });
    await expect(node.sendWithParams("cancel_job", undefined, {})).rejects.toThrow();
  } finally {
    node.stop();
    leader.stop();
  }
});

test("cancel_job through a follower reaches a running job's plugin", async () => {
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  const plugin = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=live`);
  await new Promise<void>((resolve, reject) => {
    plugin.once("open", resolve);
    plugin.once("error", reject);
  });
  const seen: any[] = [];
  plugin.on("message", (raw) => {
    const request = JSON.parse(raw.toString());
    seen.push(request);
    // The script never answers; the cancel is confirmed at once.
    if (request.type === "cancel_job") {
      plugin.send(
        JSON.stringify({
          type: "cancel_job",
          requestId: request.requestId,
          data: { jobId: request.params.jobId, outcome: "cancelled", message: "ok" },
        })
      );
    }
  });
  const node = new Node(port);
  node.becomeFollower();
  try {
    void leader
      .getBridge()
      .sendWithParams("run_script", undefined, { code: "1" }, "live")
      .catch(() => {});
    await new Promise((r) => setTimeout(r, 30));
    const jobId = seen.find((r) => r.type === "run_script").requestId as string;
    const resp = await node.sendWithParams("cancel_job", undefined, { jobId });
    expect(resp.error).toBeUndefined();
    expect(resp.data).toMatchObject({ jobId, state: "running", cancelRequested: true });
    expect(seen.find((r) => r.type === "cancel_job")?.params).toEqual({ jobId });
    expect(leader.getBridge().jobs.get(jobId)!.cancelRequested).toBe(true);
  } finally {
    node.stop();
    plugin.terminate();
    leader.stop();
  }
});

test("the leader node answers get_job from its own bridge", async () => {
  const node = new Node(0);
  const leader = new Leader(0);
  await leader.start();
  (node as any).leader = leader;
  (node as any)._role = 1;
  try {
    const resp = await node.sendWithParams("get_job", undefined, { jobId: "nope" });
    expect(resp.data).toMatchObject({ state: "lost" });
  } finally {
    leader.stop();
  }
});

test("follower timeout outlasts the wait limit plus the longest waitMs", () => {
  expect(FOLLOWER_RPC_TIMEOUT_MS).toBeGreaterThan(WAIT_LIMIT_MS);
  expect(FOLLOWER_RPC_TIMEOUT_MS).toBeGreaterThan(60_000);
});

test("requestKey survives the follower hop and a repeat sends nothing to the plugin", async () => {
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  const plugin = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=keyed`);
  await new Promise<void>((resolve, reject) => {
    plugin.once("open", resolve);
    plugin.once("error", reject);
  });
  const frames: Array<{ requestId: string; type: string; params?: unknown }> = [];
  plugin.on("message", (data) => {
    const frame = JSON.parse(data.toString());
    frames.push(frame);
    plugin.send(JSON.stringify({ type: frame.type, requestId: frame.requestId, data: { n: 1 } }));
  });
  try {
    const node = new Node(port); // a follower: proxies over /rpc
    const first = await node.sendWithParams(
      "run_script",
      undefined,
      { code: "1", requestKey: "k" },
      "keyed"
    );
    expect(first.data).toEqual({ n: 1 });
    const second = await node.sendWithParams(
      "run_script",
      undefined,
      { code: "1", requestKey: "k" },
      "keyed"
    );
    expect(second.data).toEqual({ n: 1, duplicate: true });
    expect(frames).toHaveLength(1);
    expect(frames[0].params).toEqual({ code: "1" });
  } finally {
    plugin.terminate();
    leader.stop();
  }
});

test("import_html_layers through a follower: images, report and text arrive; a retry is a duplicate", async () => {
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  // A current plugin: the image table is refused on a socket older than 0.15.0.
  const plugin = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=html&pluginVersion=${VERSION}`);
  await new Promise<void>((resolve, reject) => {
    plugin.once("open", resolve);
    plugin.once("error", reject);
  });
  const frames: Array<{ requestId: string; type: string; params: Record<string, any> }> = [];
  plugin.on("message", (data) => {
    const frame = JSON.parse(data.toString());
    frames.push(frame);
    plugin.send(
      JSON.stringify({ type: frame.type, requestId: frame.requestId, data: { layerCount: 3 } })
    );
  });
  const dir = await mkdtemp(path.join(tmpdir(), "relay-html-follower-"));
  const previousCwd = process.cwd();
  process.chdir(dir);
  try {
    // Long CJK text: the /rpc body arrives in many chunks, some ending inside a character.
    const text = "漢字のテキスト".repeat(40_000);
    const layers = {
      type: "FRAME",
      relaySerializer: 1,
      relaySkipped: { gradient: 1 },
      children: [
        { type: "FRAME", fills: [{ type: "IMAGE", url: "data:image/png;base64,AAEC" }] },
        { type: "FRAME", fills: [{ type: "IMAGE", url: "https://flaky.example/a.png" }] },
        { type: "TEXT", characters: text },
      ],
    };
    await writeFile(path.join(dir, "page.json"), JSON.stringify(layers));
    let online = false;
    let handler!: (args: any) => Promise<any>;
    const node = new Node(port); // a follower: proxies over /rpc
    registerTools(
      {
        tool(name: string, ...args: any[]) {
          if (name === "import_html_layers") handler = args.at(-1);
        },
      } as any,
      node,
      port,
      {
        imageRunner: { run: async () => ({}) } as any,
        fetchImage: async () => {
          if (!online) throw new Error("offline");
          return Buffer.from("remote");
        },
      }
    );

    const first = await handler({ source: "page.json", requestKey: "page" });
    expect(first.isError).toBeUndefined();
    expect(JSON.parse(first.content[0].text)).toEqual({ layerCount: 3 });
    expect(frames).toHaveLength(1);
    const sent = frames[0].params;
    expect(sent).not.toHaveProperty("relayParamsHash");
    expect(sent).not.toHaveProperty("requestKey");
    expect(sent.layers.relayImages).toEqual({ i0: "AAEC" });
    expect(sent.layers.children[0].fills).toEqual([{ type: "IMAGE", relayImageRef: "i0" }]);
    expect(sent.layers.children[1].fills).toEqual([]);
    expect(sent.layers.relaySkipped).toEqual({ gradient: 1 });
    expect(sent.layers.children[2].characters).toBe(text);
    expect(sent.relayReport).toEqual({
      skipped: { "image-not-loaded": 1 },
      notes: [expect.stringContaining("Image not loaded (https://flaky.example/a.png)")],
    });

    // The retry loads the flaky image this time; same key, same file: the first job answers.
    online = true;
    const retry = await handler({ source: "page.json", requestKey: "page" });
    expect(JSON.parse(retry.content[0].text)).toEqual({ layerCount: 3, duplicate: true });
    expect(frames).toHaveLength(1);

    // Same key, edited file: a different call.
    await writeFile(path.join(dir, "page.json"), JSON.stringify({ ...layers, name: "v2" }));
    const edited = await handler({ source: "page.json", requestKey: "page" });
    expect(edited.isError).toBe(true);
    expect(edited.content[0].text).toContain("with different parameters");
    expect(frames).toHaveLength(1);
  } finally {
    process.chdir(previousCwd);
    await rm(dir, { recursive: true, force: true });
    plugin.terminate();
    leader.stop();
  }
});

test("a keyed call is refused before it reaches a leader that predates jobs", async () => {
  // A 0.13 leader: its /ping has a version but no jobs flag, and its validation would strip
  // requestKey, so a retry could run the script twice.
  // Its /ping even claims jobs, as a newer leader's did a moment before an old one took the
  // port: only the route the keyed call travels on can tell.
  const rpcCalls: unknown[] = [];
  const old = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/ping") {
        return Response.json({ status: "ok", version: "0.13.0", jobs: true });
      }
      // A 0.13 leader's router: anything but its own routes is a 404, before any dispatch.
      if (pathname !== "/rpc") return new Response("Not found", { status: 404 });
      rpcCalls.push(await req.json());
      return Response.json({ data: { ran: true } });
    },
  });
  try {
    const node = new Node(old.port); // a follower
    const err = (await node
      .sendWithParams("run_script", undefined, { code: "1", requestKey: "k" }, "f")
      .catch((e: Error) => e)) as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("requestKey");
    expect(err.message).toContain("older");
    expect(err.message).toContain("Restart");
    expect(err.message).toContain("This attempt was not sent to Figma");
    // An earlier attempt may still be editing: no way round the key, and its end comes first.
    expect(err.message).not.toContain("without requestKey");
    expect(err.message).toMatch(/make sure that run has ended .* inspect the file before retrying/);
    // A search changes nothing, so it may go without its key.
    const search = (await node
      .sendWithParams("search_design_system", undefined, { query: "x", requestKey: "k" }, "f")
      .catch((e: Error) => e)) as Error;
    expect(search.message).toContain("send the search without requestKey");
    expect(rpcCalls).toHaveLength(0);
    // A keyed get_job is a lookup the old leader lacks: it must say so, never fall back to a list.
    const lookup = (await node
      .sendWithParams("get_job", undefined, { requestKey: "k" }, "f")
      .catch((e: Error) => e)) as Error;
    expect(lookup).toBeInstanceOf(Error);
    expect(lookup.message).toContain("can't look up a job by requestKey");
    expect(lookup.message).toContain("Restart the older relay session");
    // A 0.13 leader has no get_job at all: don't send the agent there.
    expect(lookup.message).not.toContain("call get_job");
    expect(lookup.message).not.toContain("run this get_job call twice");
    expect(rpcCalls).toHaveLength(0);
    // An unkeyed call still goes through: the old leader handles it as before.
    const plain = await node.sendWithParams("run_script", undefined, { code: "1" }, "f");
    expect(plain.data).toEqual({ ran: true });
    expect(rpcCalls).toHaveLength(1);
  } finally {
    old.stop(true);
  }
});

test("a real leader takes keyed calls on /rpc/jobs, with /rpc's browser guards", async () => {
  const leader = new Leader(0);
  await leader.start();
  const url = `http://127.0.0.1:${leader.address()!.port}/rpc/jobs`;
  try {
    const ok = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tool: "get_job", params: { jobId: "nope" } }),
    });
    expect(ok.status).toBe(200);
    expect((await ok.json()).data).toMatchObject({ state: "lost" });
    const browser = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://evil.example" },
      body: "{}",
    });
    expect(browser.status).toBe(403);
  } finally {
    leader.stop();
  }
});

test("a repeated generate_diagram key is a duplicate through a follower", async () => {
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  const plugin = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=board`);
  await new Promise<void>((resolve, reject) => {
    plugin.once("open", resolve);
    plugin.once("error", reject);
  });
  const frames: Array<{ requestId: string; type: string; params?: unknown }> = [];
  plugin.on("message", (data) => {
    const frame = JSON.parse(data.toString());
    frames.push(frame);
    plugin.send(JSON.stringify({ type: frame.type, requestId: frame.requestId, data: { n: 2 } }));
  });
  try {
    const node = new Node(port);
    const params = { diagram: { nodes: [], edges: [] }, requestKey: "d" };
    const first = await node.sendWithParams("render_diagram", undefined, params, "board");
    expect(first.data).toEqual({ n: 2 });
    const second = await node.sendWithParams("render_diagram", undefined, params, "board");
    expect(second.data).toEqual({ n: 2, duplicate: true });
    expect(frames).toHaveLength(1);
    expect(frames[0].params).toEqual({ diagram: { nodes: [], edges: [] } });
  } finally {
    plugin.terminate();
    leader.stop();
  }
});

test("a follower's create_image reuses the upload by hash and fills the target", async () => {
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  // The relay checks the plugin's version before sending a hash or a targetNodeId.
  const plugin = new WebSocket(
    `ws://127.0.0.1:${port}/ws?fileKey=relay-img&pluginVersion=${VERSION}`
  );
  await new Promise<void>((resolve, reject) => {
    plugin.once("open", resolve);
    plugin.once("error", reject);
  });
  const frames: Array<{ requestId: string; type: string; params: Record<string, unknown> }> = [];
  plugin.on("message", (data) => {
    const frame = JSON.parse(data.toString());
    frames.push(frame);
    const target = frame.params?.targetNodeId;
    plugin.send(
      JSON.stringify({
        type: frame.type,
        requestId: frame.requestId,
        data:
          typeof target === "string"
            ? { nodeId: target, nodeType: "RECTANGLE", nodeName: "Hero", imageHash: "hh" }
            : { nodeId: "9:1", imageHash: "hh" },
      })
    );
  });
  let handler!: (args: any) => Promise<any>;
  const node = new Node(port); // a follower: proxies over /rpc
  registerTools(
    {
      tool(name: string, ...args: any[]) {
        if (name === "create_image") handler = args.at(-1);
      },
    } as any,
    node,
    port
  );
  try {
    const source = "data:image/png;base64,AAEC";
    const first = await handler({ source });
    expect(first.isError).toBeUndefined();
    const second = await handler({ source, targetNodeId: "4:7", replaceFills: true });
    expect(second.isError).toBeUndefined();
    expect(JSON.parse(second.content[0].text)).toEqual({
      nodeId: "4:7",
      nodeType: "RECTANGLE",
      nodeName: "Hero",
      imageHash: "hh",
      reused: true,
    });
    expect(frames).toHaveLength(2);
    expect(typeof frames[0].params.imageBase64).toBe("string");
    expect(frames[1].params).toEqual({
      targetNodeId: "4:7",
      replaceFills: true,
      imageHash: "hh",
    });
  } finally {
    plugin.terminate();
    leader.stop();
  }
});

test("a leader records a tool call that failed before dispatch once; a follower doesn't", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "relay-node-record-"));
  try {
    const history = new CallHistory(path.join(dir, "history.jsonl"));
    const port = await new Promise<number>((resolve) => {
      const probe = new Leader(0);
      probe.start().then(() => {
        const free = probe.address()!.port;
        probe.stop();
        resolve(free);
      });
    });
    const leaderNode = new Node(port, { history });
    await leaderNode.becomeLeader();
    try {
      const handlers = new Map<string, (args: any) => Promise<any>>();
      registerTools(
        { tool: (name: string, ...args: any[]) => handlers.set(name, args.at(-1)) } as any,
        leaderNode,
        port
      );
      const result = await handlers.get("create_image")!({
        source: "a.png",
        targetNodeId: "1:2",
        x: 4,
      });
      expect(result.isError).toBe(true);
      const calls = (leaderNode as any).leader.getBridge().getActivity().recent();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ tool: "create_image", ok: false });
      const follower = new Node(port);
      expect(follower.startCall("create_image")).toBeUndefined();
    } finally {
      leaderNode.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a follower's errors say whether the relay made them: plugin answers carry no kind", async () => {
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  const plugin = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=kinds`);
  await new Promise<void>((resolve, reject) => {
    plugin.once("open", resolve);
    plugin.once("error", reject);
  });
  plugin.on("message", (data) => {
    const frame = JSON.parse(data.toString());
    // A refusal is answered; anything else makes the plugin vanish mid-call.
    if (frame.params?.name === "refuse") {
      plugin.send(JSON.stringify({ ...frame, error: "Parent 9:9 not found" }));
    } else {
      plugin.terminate();
    }
  });
  const follower = new Follower(`http://127.0.0.1:${port}`);
  try {
    const refused = await follower
      .sendWithParams("create_frame", undefined, { name: "refuse" }, "kinds")
      .catch((err) => err);
    expect(refused.message).toContain("Parent 9:9 not found");
    expect(refused.errorKind).toBeUndefined();
    const invalid = await follower
      .sendWithParams("create_frame", undefined, { width: "wide" }, "kinds")
      .catch((err) => err);
    expect(invalid.errorKind).toBe("validation");
    const lost = await follower
      .sendWithParams("create_frame", undefined, { name: "vanish" }, "kinds")
      .catch((err) => err);
    expect(lost.errorKind).toBe("not-connected");
  } finally {
    plugin.terminate();
    leader.stop();
  }
});

test("file_notes params reach the plugin through a follower; hasNotes shows in list_files", async () => {
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  const plugin = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=real&fileName=Real%20File`);
  await new Promise<void>((resolve, reject) => {
    plugin.once("open", resolve);
    plugin.once("error", reject);
  });
  const seen: any[] = [];
  plugin.on("message", (raw) => {
    const request = JSON.parse(raw.toString());
    seen.push(request);
    plugin.send(JSON.stringify({ ...request, data: { entries: [], totalChars: 0, limit: 20000 } }));
  });
  try {
    const node = new Node(port); // never became leader, so it proxies over /rpc
    await node.sendWithParams("file_notes", undefined, { action: "append", text: "done" }, "real");
    const request = seen.find((r) => r.type === "file_notes");
    expect(request.params).toEqual({ action: "append", text: "done" });
    // An older plugin sends no frame: no hasNotes field.
    const follower = new Follower(`http://127.0.0.1:${port}`);
    expect((await follower.listFiles()).files[0]).not.toHaveProperty("hasNotes");
    plugin.send(JSON.stringify({ type: "relay-file-state", hasNotes: true }));
    for (let i = 0; i < 50; i++) {
      const [file] = (await follower.listFiles()).files;
      if (file.hasNotes === true) break;
      await Bun.sleep(10);
    }
    expect((await follower.listFiles()).files[0].hasNotes).toBe(true);
    plugin.send(JSON.stringify({ type: "relay-file-state", hasNotes: false }));
    for (let i = 0; i < 50; i++) {
      if ((await follower.listFiles()).files[0].hasNotes === false) break;
      await Bun.sleep(10);
    }
    expect((await follower.listFiles()).files[0].hasNotes).toBe(false);
  } finally {
    plugin.terminate();
    leader.stop();
  }
});

test("a node that becomes leader records calls in the history it was given", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "relay-node-history-"));
  const history = new CallHistory(path.join(dir, "history.jsonl"));
  const node = new Node(0, { history });
  try {
    await node.becomeLeader();
    await expect(node.sendWithParams("get_node", ["1:1"])).rejects.toThrow("No plugin connected");
    expect(history.summary(0)).toMatchObject([
      { tool: "get_node", calls: 1, errors: { "not-connected": 1 } },
    ]);
  } finally {
    node.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
