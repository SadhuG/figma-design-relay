import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { CallHistory } from "./history.js";
import http from "node:http";
import { INSTANCE_HEADER, INSTANCE_ID } from "./activity.js";
import { Follower } from "./follower.js";
import { Leader } from "./leader.js";
import { VERSION } from "./version.js";

/**
 * The /rpc endpoint executes arbitrary Plugin API code via run_script, so the
 * two guards below are load-bearing: nothing off this machine may reach it, and
 * no web page the user happens to visit may drive it from their browser.
 */
describe("Leader listener", () => {
  let leader: Leader;
  let origin: string;

  beforeAll(async () => {
    leader = new Leader(0);
    await leader.start();
    const address = leader.address();
    if (address === null) throw new Error("leader did not bind");
    origin = `http://127.0.0.1:${address.port}`;
  });

  afterAll(() => {
    leader.stop();
  });

  test("binds the loopback interface, not every interface", () => {
    expect(leader.address()?.address).toBe("127.0.0.1");
  });

  test("answers a follower's well-formed /rpc call", async () => {
    const res = await fetch(`${origin}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tool: "list_files" }),
    });
    expect(res.status).toBe(200);
    // `data` keeps its shape; the departures ride beside it for Code Connect's filter.
    expect(await res.json()).toEqual({ data: [], serverVersion: VERSION, departedKeys: [] });
  });

  test("refuses an /rpc process_image call instead of forwarding it to the plugin", async () => {
    const res = await fetch(`${origin}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tool: "process_image", params: { source: { path: "a.png" } } }),
    });
    expect(res.status).toBe(400);
    const { error } = (await res.json()) as { error: string };
    expect(error).toContain("runs in the MCP server process");
    expect(error).toContain("MCP stdio");
    expect(error).not.toContain("No plugin connected");
  });

  test("rejects an /rpc call that carries an Origin header", async () => {
    const res = await fetch(`${origin}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ tool: "list_files" }),
    });
    expect(res.status).toBe(403);
  });

  test("rejects an /rpc call whose content type a browser form could forge", async () => {
    const res = await fetch(`${origin}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      body: JSON.stringify({ tool: "list_files" }),
    });
    expect(res.status).toBe(415);
  });

  test("sends no CORS headers that would let a browser read a reply", async () => {
    const res = await fetch(`${origin}/ping`);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("an /rpc body split inside a multi-byte character reaches the plugin intact", async () => {
    const port = leader.address()!.port;
    const plugin = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=cjk`);
    await new Promise<void>((resolve, reject) => {
      plugin.onopen = () => resolve();
      plugin.onerror = () => reject(new Error("plugin socket failed to open"));
    });
    const received = new Promise<Record<string, any>>((resolve) => {
      plugin.onmessage = (event) => {
        const frame = JSON.parse(String(event.data));
        plugin.send(JSON.stringify({ type: frame.type, requestId: frame.requestId, data: {} }));
        resolve(frame);
      };
    });
    try {
      const text = "漢字のテキスト";
      const body = Buffer.from(
        JSON.stringify({
          tool: "set_text_content",
          nodeIds: ["1:1"],
          params: { text },
          fileKey: "cjk",
        })
      );
      // Split inside 漢 (three bytes in UTF-8), sent as two writes.
      const cut = body.indexOf(Buffer.from(text)) + 1;
      const reply = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port,
            path: "/rpc",
            method: "POST",
            headers: { "Content-Type": "application/json" },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          }
        );
        req.on("error", reject);
        req.flushHeaders();
        req.write(body.subarray(0, cut));
        setTimeout(() => req.end(body.subarray(cut)), 50);
      });
      expect(reply).toBe(200);
      expect((await received).params.text).toBe(text);
    } finally {
      plugin.close();
    }
  });
});

/**
 * Since phase 6 the plugin runs in FigJam and Slides too, and which tools work
 * depends on the editor — so list_files says which editor each file is open in.
 */
describe("list_files reports the editor", () => {
  let leader: Leader;
  let port: number;

  beforeAll(async () => {
    leader = new Leader(0);
    await leader.start();
    const address = leader.address();
    if (address === null) throw new Error("leader did not bind");
    port = address.port;
  });

  afterAll(() => {
    leader.stop();
  });

  const connect = (query: string): Promise<WebSocket> =>
    new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?${query}`);
      socket.onopen = () => resolve(socket);
      socket.onerror = () => reject(new Error("plugin socket failed to open"));
    });

  const listFiles = async (): Promise<unknown> => {
    const res = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tool: "list_files" }),
    });
    return ((await res.json()) as { data: unknown }).data;
  };

  // The server registers the socket on the upgrade, a tick after the client's
  // open event, and drops a closed one just as lazily — so poll for the file
  // this test connected, never a count another test's socket could satisfy.
  const waitForFile = async (fileKey: string): Promise<Record<string, unknown>> => {
    for (let attempt = 0; attempt < 50; attempt++) {
      const files = (await listFiles()) as Array<Record<string, unknown>>;
      const file = files.find((entry) => entry.fileKey === fileKey);
      if (file) return file;
      await Bun.sleep(10);
    }
    throw new Error(`expected ${fileKey} to be connected`);
  };

  test("carries the editorType the plugin connected with", async () => {
    const socket = await connect("fileKey=board&fileName=Board&editorType=figjam");
    try {
      expect(await waitForFile("board")).toEqual({
        fileKey: "board",
        fileName: "Board",
        editorType: "figjam",
      });
    } finally {
      socket.close();
    }
  });

  test("omits an editorType it does not recognise", async () => {
    const socket = await connect("fileKey=odd&fileName=Odd&editorType=bogus");
    try {
      expect(await waitForFile("odd")).toEqual({ fileKey: "odd", fileName: "Odd" });
    } finally {
      socket.close();
    }
  });
});

describe("follower tracking", () => {
  let leader: Leader;
  let base: string;

  beforeAll(async () => {
    leader = new Leader(0);
    await leader.start();
    base = `http://127.0.0.1:${leader.address()!.port}`;
  });

  afterAll(() => {
    leader.stop();
  });

  test("remembers a follower by its instance header on /ping and /rpc", async () => {
    await fetch(`${base}/ping`, { headers: { [INSTANCE_HEADER]: "4242" } });
    await fetch(`${base}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [INSTANCE_HEADER]: "4242" },
      body: JSON.stringify({ tool: "list_files" }),
    });
    await fetch(`${base}/ping`);
    expect(leader.getFollowers().active()).toContainEqual({
      instance: "4242",
      lastSeen: expect.any(Number),
      calls: 1,
    });
  });

  test("logs a follower's tool call under that follower", async () => {
    await fetch(`${base}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [INSTANCE_HEADER]: "5151" },
      body: JSON.stringify({ tool: "get_node", nodeIds: ["1:1"], fileKey: "missing" }),
    });
    expect(leader.getBridge().getActivity().recent()[0]).toMatchObject({
      tool: "get_node",
      origin: { kind: "follower", instance: "5151" },
      ok: false,
    });
  });

  test("a Follower sends this process's id", async () => {
    expect(await new Follower(base).ping()).toBe(true);
    expect(
      leader
        .getFollowers()
        .active()
        .map((f) => f.instance)
    ).toContain(INSTANCE_ID);
  });
});

describe("Leader status reliability", () => {
  test("without a history, the windows are empty and the job counts are zero", () => {
    const bare = new Leader(0);
    expect(bare.status().reliability).toEqual({
      session: [],
      week: [],
      jobs: { running: 0, queued: 0, stalled: 0, lost: 0 },
    });
  });

  test("with a history: both windows, the job counts of connected files, and a write error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-status-history-"));
    try {
      // A file where the history's folder should be, so every write fails.
      const blocker = join(dir, "blocker");
      writeFileSync(blocker, "x");
      const history = new CallHistory(join(blocker, "history.jsonl"));
      const tracked = new Leader(0, { history });
      await tracked.start();
      const port = tracked.address()!.port;
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=f1`);
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      try {
        const jobs = tracked.getBridge().jobs;
        const job = (jobId: string) => ({
          jobId,
          tool: "run_script",
          fileKey: "f1",
          fileName: "F",
          paramsHash: jobId,
          preview: jobId,
        });
        jobs.create(job("a"));
        jobs.create(job("b"));
        jobs.fail("b", "lost", "gone");
        history.append({ at: Date.now(), tool: "get_node", ms: 40 });
        const { reliability } = tracked.status();
        expect(reliability.session.map((s) => s.tool)).toEqual(["get_node"]);
        expect(reliability.week[0].calls).toBe(1);
        // The only call is minutes old, so the week view says where it really starts.
        expect(typeof reliability.weekSince).toBe("number");
        expect(reliability.jobs).toEqual({ running: 1, queued: 0, stalled: 0, lost: 1 });
        expect(typeof reliability.historyError).toBe("string");
      } finally {
        socket.terminate();
        tracked.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
