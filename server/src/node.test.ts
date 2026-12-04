import { expect, spyOn, test } from "bun:test";
import { WebSocket } from "ws";
import { REQUEST_TIMEOUT_MS, timeoutMessage } from "./bridge.js";
import { Leader } from "./leader.js";
import { Node } from "./node.js";
import { registerTools } from "./tools.js";
import { RUN_SCRIPT_FONTS } from "./types.js";
import { VERSION } from "./version.js";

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
      .sendWithParams("run_script", undefined, { code: "1" }, "silent")
      .catch((err: Error) => err);
    const request = await received;
    expect(captured).toHaveLength(1);
    captured[0]();
    const err = await caught;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(timeoutMessage("run_script", request.requestId));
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
    // A follower sends a reserved key exact, so even an older leader refuses it; the current
    // one says so and lists what is open.
    expect((err as Error).message).toContain("was not sent to another file");
    expect((err as Error).message).toContain('"Real File" (fileKey: real)');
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
  const plugin = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=real&fileName=Real%20File`);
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
    await node.sendWithParams("check_layout", ["1:2"], { deep: true, maxFindings: 25 }, "real");
    const script = seen.find((r) => r.type === RUN_SCRIPT_FONTS);
    expect(script.params).toMatchObject({ code: "1", fonts, fontsOptional: true });
    const listed = seen.find((r) => r.type === "list_fonts");
    expect(listed.params).toMatchObject({ family: "int", refresh: true });
    const checked = seen.find((r) => r.type === "check_layout");
    expect(checked.nodeIds).toEqual(["1:2"]);
    expect(checked.params).toMatchObject({ deep: true, maxFindings: 25 });
  } finally {
    plugin.terminate();
    leader.stop();
  }
});
