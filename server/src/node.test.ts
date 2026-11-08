import { expect, spyOn, test } from "bun:test";
import { WebSocket } from "ws";
import { REQUEST_TIMEOUT_MS, timeoutMessage } from "./bridge.js";
import { Leader } from "./leader.js";
import { Node } from "./node.js";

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
  await new Promise<void>((resolve, reject) => {
    plugin.once("open", resolve);
    plugin.once("error", reject);
  });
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
  await new Promise<void>((resolve, reject) => {
    plugin.once("open", resolve);
    plugin.once("error", reject);
  });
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
