import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { PanelState } from "./panel-state";

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: any[] = [];
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send = (frame: string) => this.sent.push(JSON.parse(frame));
  close = () => {
    this.readyState = 3;
    this.onclose?.();
  };
  open = () => {
    this.readyState = 1;
    this.onopen?.();
  };
  receive = (message: object) => this.onmessage?.({ data: JSON.stringify(message) });
  /** The frames of one type sent so far. */
  frames = (type: string) => this.sent.filter((frame) => frame.type === type);
}

const realSocket = globalThis.WebSocket;
beforeEach(() => {
  jest.useFakeTimers({ now: 1_800_000_000_000 });
  FakeSocket.all = [];
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
});
afterEach(() => {
  jest.useRealTimers();
  globalThis.WebSocket = realSocket;
});
const wait = (ms: number) => jest.advanceTimersByTime(ms);

const STATUS = { fileName: "File", fileKey: "KEY", selectionCount: 0, editorType: "figma" };

/** A panel and what its last redraw showed, driven as Figma and the relay drive it. */
function start({ wsUrl = "ws://localhost:1994/ws", version = "1.2.3", slot = "" } = {}) {
  const posts: any[] = [];
  let shown: ReturnType<PanelState["view"]>;
  const panel = new PanelState(
    { wsUrl, version, slot },
    (message) => posts.push(message),
    () => (shown = panel.view())
  );
  const drive = {
    panel,
    posts,
    chip: () => shown.chip.text,
    short: () => shown.chip.short,
    shown: () => shown,
    socket: () => FakeSocket.all[FakeSocket.all.length - 1],
    plugin: (type: string, message: object = {}) => panel.onPluginMessage({ type, ...message }),
    status: (status: object = {}) =>
      drive.plugin("plugin-status", { payload: { ...STATUS, ...status } }),
    /** The relay asks for something; returns what the plugin is told. */
    request: (requestId: string, message: object = {}) => {
      drive.socket().receive({ type: "get_document", requestId, ...message });
      return posts.findLast((post) => post.type === "server-request").payload;
    },
    /** The plugin answers, echoing the panel's tag. */
    answer: ({ type, requestId, panelSeq, panelTracked }: any) =>
      drive.plugin(type, { requestId, data: 1, panelSeq, ...(panelTracked && { panelTracked }) }),
    progress: (jobId: string, progress: unknown) =>
      drive.plugin("job-progress", { jobId, progress }),
    live: (followers = 0) => {
      drive.socket().open();
      drive.socket().receive({ type: "relay-status", followers });
    },
  };
  return drive;
}
/** The same, connected and live. */
const connected = (config?: Parameters<typeof start>[0], status?: object) => {
  const drive = start(config);
  drive.status(status);
  drive.live();
  return drive;
};
const TRACKED = { startBy: 1 };

describe("connecting", () => {
  test("dials once the plugin names the file, and is Live only when the relay has filed it", () => {
    const p = start();
    p.plugin("ui-collapse-state", { payload: { collapsed: false } });
    expect(FakeSocket.all).toHaveLength(0);
    p.status();
    p.socket().open();
    expect(p.shown()).toMatchObject({ live: false, lost: false, relay: "ws://localhost:1994" });
    expect(p.chip()).toBe("Connecting…");
    p.socket().receive({ type: "relay-status" });
    expect(p.shown().live).toBe(true);
    expect([p.chip(), p.short()]).toEqual(["Live on port 1994", "Live · 1994"]);
    expect(p.posts.map(({ type }) => type)).toEqual(["relay-socket-gone", "ui-ready"]);
  });

  test("a relay that never says so counts as Live after 3 s", () => {
    const p = start();
    p.status();
    p.socket().open();
    wait(2999);
    expect(p.shown().live).toBe(false);
    wait(1);
    expect(p.shown().live).toBe(true);
  });

  test("a relay URL that can't be read is shown as it is, and Live names no port", () => {
    const p = connected({ wsUrl: "not a url" });
    expect([p.shown().relay, p.chip()]).toEqual(["not a url", "Live"]);
  });

  test("retries after 1, 2, 5, 10 and then every 30 s, counting down", () => {
    const p = connected();
    p.socket().close();
    expect(p.shown()).toMatchObject({ lost: true, relay: "ws://localhost:1994 (no answer)" });
    for (const seconds of [1, 2, 5, 10, 30, 30]) {
      const dialled = FakeSocket.all.length;
      expect([p.chip(), p.short()]).toEqual([`Relay lost · retry in ${seconds} s`, "Retrying…"]);
      wait(seconds * 1000 - 1);
      expect(p.chip()).toBe("Relay lost · retry in 1 s");
      expect(FakeSocket.all).toHaveLength(dialled);
      wait(1);
      expect(FakeSocket.all).toHaveLength(dialled + 1);
      expect(p.chip()).toBe("Relay lost · retrying…");
      p.socket().close();
    }
  });

  test("Retry now dials at once and starts the delays over", () => {
    const p = connected();
    for (const delay of [1000, 2000]) {
      p.socket().close();
      wait(delay);
    }
    p.socket().close();
    p.panel.retryNow();
    expect(FakeSocket.all).toHaveLength(4);
    p.socket().close();
    expect(p.chip()).toBe("Relay lost · retry in 1 s");
    wait(1000);
    p.live();
    p.socket().close();
    expect(p.chip()).toBe("Relay lost · retry in 1 s");
  });

  test("a handshake that hangs is given up after 5 s", () => {
    const p = start();
    p.status();
    wait(4999);
    expect(p.shown().lost).toBe(false);
    wait(1);
    expect(p.shown().lost).toBe(true);
  });

  test("a new file identity replaces the socket; a new selection does not", () => {
    const p = connected();
    const [first] = FakeSocket.all;
    p.status({ selectionCount: 2 });
    expect(FakeSocket.all).toHaveLength(1);
    p.status({ fileKey: "OTHER" });
    expect(FakeSocket.all).toHaveLength(2);
    expect([first.readyState, p.chip()]).toEqual([3, "Connecting…"]);
    first.receive({ type: "get_document", requestId: "late" });
    expect(p.posts.some(({ type }) => type === "server-request")).toBe(false);
  });

  test("a relay that finds another copy under the key has the plugin take a new one", () => {
    const p = connected();
    p.socket().receive({ type: "relay-rekey" });
    expect(p.posts.at(-1)).toEqual({ type: "relay-rekey" });
  });
});

describe("the address it dials", () => {
  const query = (config: Parameters<typeof start>[0], status: object) =>
    Object.fromEntries(new URL(connected(config, status).socket().url).searchParams);

  test("carries the file, editor, version and build", () => {
    const status = {
      fileName: "A & B",
      session: "relay-t-r",
      durable: true,
      keyReason: "readonly",
    };
    expect(query({}, status)).toEqual({
      fileKey: "KEY",
      fileName: "A & B",
      editorType: "figma",
      relayStatus: "1",
      settledAcks: "1",
      build: "stable",
      session: "relay-t-r",
      attempt: "1",
      durable: "1",
      pluginVersion: "1.2.3",
    });
  });

  test("a stored key goes in relayKey; a leader reading only fileKey gets a session key", () => {
    const config = { wsUrl: "ws://localhost:1996/ws", version: "", slot: "x" };
    const status = {
      fileKey: "relay-9",
      session: "relay-t-r",
      durable: false,
      keyReason: "duplicate",
    };
    const sent = query(config, status);
    expect(sent).toMatchObject({
      fileKey: "unsaved-t-r",
      relayKey: "relay-9",
      build: "dev:x:1996",
    });
    expect(sent).toMatchObject({ durable: "0", keyReason: "duplicate" });
    expect(sent).not.toHaveProperty("pluginVersion");
  });

  test("with no session, the session key still holds across reconnects, and attempts count up", () => {
    const p = connected({}, { fileKey: "relay-9" });
    p.socket().close();
    wait(1000);
    const [first, second] = FakeSocket.all.map(({ url }) => new URL(url).searchParams);
    expect(first.get("fileKey")).toMatch(/^unsaved-[a-z0-9]+-[a-z0-9]+$/);
    expect(second.get("fileKey")).toBe(first.get("fileKey"));
    expect([first.get("attempt"), second.get("attempt")]).toEqual(["1", "2"]);
  });
});

describe("requests and answers", () => {
  test("a request reaches the plugin with the time it came and the panel's own tag", () => {
    const p = connected();
    expect(p.request("r1", { nodeIds: ["1:1"], panelTracked: true })).toEqual({
      type: "get_document",
      requestId: "r1",
      nodeIds: ["1:1"],
      panelReceivedAt: Date.now(),
      panelSeq: 1,
      panelTracked: false,
    });
    expect(p.request("r2", TRACKED).panelTracked).toBe(true);
  });

  // A restarted older leader can mint the same id again for a new call.
  test("a plain answer goes back without the tag, and only on the socket that asked", () => {
    const p = connected();
    const [first, second] = [p.request("r1"), p.request("r2")];
    for (const reply of [first, first, { ...second, panelSeq: 99 }]) p.answer(reply);
    expect(p.socket().frames("get_document")).toEqual([
      { type: "get_document", requestId: "r1", data: 1 },
    ]);
    p.socket().close();
    wait(1000);
    p.live();
    p.answer(second);
    // One that never answers is forgotten after a thousand more.
    const lost = p.request("lost");
    for (let i = 0; i < 1000; i++) p.request("later");
    p.answer(lost);
    expect(FakeSocket.all.flatMap((socket) => socket.frames("get_document"))).toHaveLength(1);
  });

  test("a tracked answer is sent again on every reconnect until the relay settles it", () => {
    const p = connected();
    const job = p.request("j1", TRACKED);
    p.socket().close();
    p.answer(job);
    for (const settled of [false, false, true]) {
      wait(1000);
      p.live();
      expect(p.socket().sent.map(({ type }) => type)).toEqual(["relay-hello", "get_document"]);
      if (settled) p.socket().receive({ type: "relay-settled", jobId: "j1" });
      p.socket().close();
    }
    wait(1000);
    p.live();
    expect(p.socket().frames("get_document")).toEqual([]);
  });

  test("keeps the newest 20 unsettled answers, for 5 minutes", () => {
    const p = connected();
    for (let i = 0; i < 25; i++) p.answer(p.request(`j${i}`, TRACKED));
    const resent = () => {
      p.socket().close();
      wait(1000);
      p.live();
      return p
        .socket()
        .frames("get_document")
        .map(({ requestId }) => requestId);
    };
    expect(resent()).toEqual(Array.from({ length: 20 }, (_, i) => `j${i + 5}`));
    wait(298_000);
    expect(resent()).toHaveLength(20);
    wait(1);
    expect(resent()).toEqual([]);
  });

  test("progress and a release go to the relay by jobId, never as an answer", () => {
    const p = connected();
    p.request("j1", TRACKED);
    p.progress("j1", { percent: 5 });
    p.plugin("job-released", { requestId: "j1" });
    expect(p.socket().frames("relay-progress")).toEqual([
      { type: "relay-progress", jobId: "j1", progress: { percent: 5 } },
      { type: "relay-progress", jobId: "j1", progress: { released: true } },
    ]);
  });
});

describe("what a reconnected panel tells the relay", () => {
  const job = (requestId: string, more = {}) => ({
    requestId,
    type: "run_script",
    startedAt: 0,
    ...more,
  });
  const hellos = (p: ReturnType<typeof start>) =>
    p
      .socket()
      .frames("relay-hello")
      .map(({ running }) => running.map((j: any) => j.requestId));

  test("the running jobs, then ones the hello missed or whose place in line changed, once each", () => {
    const p = connected({}, { runningJobs: [job("a", { queuePosition: 1 })] });
    p.request("mine", TRACKED);
    const later = [job("a", { queuePosition: 1 }), job("b", { released: true }), job("mine")];
    p.status({ runningJobs: later });
    p.status({ runningJobs: later });
    p.status({ runningJobs: [job("a", { queuePosition: 0 }), ...later.slice(1)] });
    expect(hellos(p)).toEqual([["a"], ["b"], ["a"]]);
    p.socket().close();
    wait(1000);
    p.live();
    expect(hellos(p)).toEqual([["a", "b", "mine"]]);
  });

  test("whether the file has notes: after the hello, and only when that changes", () => {
    const p = connected({}, { hasNotes: false });
    for (const hasNotes of [false, undefined, true, true]) p.status({ hasNotes });
    expect(
      p
        .socket()
        .frames("relay-file-state")
        .map(({ hasNotes }) => hasNotes)
    ).toEqual([false, true]);
    expect(p.socket().sent[0].type).toBe("relay-hello");
  });
});

describe("the chip", () => {
  test("names the working agent, until 10 s after its last request", () => {
    const p = connected();
    const names: Array<[object, string]> = [
      [{ agent: "claude-code" }, "Claude Code is working"],
      [{ agent: "cursor-vscode" }, "Cursor is working"],
      [{ agent: "constructor" }, "constructor is working"],
      [{}, "Agent working"],
    ];
    for (const [request, text] of names) {
      const asked = p.request("r", request);
      wait(60_000);
      expect(p.chip()).toBe(text);
      p.answer(asked);
      wait(9_999);
      expect(p.chip()).toBe(text);
      wait(1);
      expect(p.chip()).toBe("Live on port 1994");
    }
  });

  test("counts several agents and lists them in its tooltip", () => {
    const p = connected();
    p.request("r1", { agent: "codex-mcp-client" });
    expect(p.shown().chipTitle).toBe("ws://localhost:1994/ws");
    p.request("r2", { agent: "codex-mcp-client" });
    p.request("r3", { agent: "Visual Studio Code" });
    p.request("r4");
    expect(p.chip()).toBe("3 agents working");
    expect(p.shown().chipTitle).toBe("Codex, VS Code, Unnamed agent");
    p.socket().close();
    expect(p.shown().chipTitle).toBe("ws://localhost:1994/ws");
  });

  test("shows the leader's followers", () => {
    const p = connected();
    p.live(1);
    expect([p.chip(), p.short()]).toEqual(["Leader · 1 follower", "Leader +1"]);
    p.live(3);
    expect(p.chip()).toBe("Leader · 3 followers");
  });

  test("a long read shows its percent after 500 ms, the lowest when there are two", () => {
    const p = connected();
    const read = p.request("r1");
    p.plugin("read-progress", { requestId: "r1", percent: 40.9 });
    p.plugin("read-progress", { requestId: "unknown", percent: 1 });
    wait(499);
    expect(p.chip()).toBe("Agent working");
    wait(1);
    expect([p.chip(), p.short()]).toEqual(["Reading the layer tree… 40%", "Syncing 40%"]);
    p.request("r2");
    p.plugin("read-progress", { requestId: "r2", percent: -5 });
    wait(500);
    expect(p.short()).toBe("Syncing 0%");
    p.plugin("read-progress", { requestId: "r2", percent: 140 });
    expect(p.short()).toBe("Syncing 40%");
    p.answer(read);
    expect(p.short()).toBe("Syncing 100%");
  });
});

describe("a job in the chip", () => {
  /** What the chip says for one job after these progress reports. */
  const line = (type: string, agent: string | undefined, ...reports: unknown[]) => {
    const p = connected();
    p.request("j", { type, agent, ...TRACKED });
    for (const report of reports) p.progress("j", report);
    wait(500);
    return [p.chip(), p.short()];
  };

  test("reads as tool, amount and agent", () => {
    expect(line("run_script", "claude-code", { percent: 44.6 })).toEqual([
      "Script 45% · Claude Code",
      "Script 45%",
    ]);
    expect(line("run_script_fonts", "a long agent name", { done: 120 })).toEqual([
      "Script 120 done · a long age…",
      "Script 120 done",
    ]);
    expect(line("import_html_layers", undefined, { done: 9, total: 8 })[0]).toBe("HTML 100%");
    expect(line("render_diagram", undefined, { stage: "x" })[0]).toBe("Diagram");
    expect(line("search_design_system", undefined, { done: 1, total: 3 })[0]).toBe("Search 33%");
    expect(line("zed", undefined, {})[0]).toBe("Zed");
  });

  test("a new count replaces the old one; a queue update keeps it", () => {
    expect(line("run_script", undefined, { done: 100, total: 100 }, { done: 1 })[0]).toBe(
      "Script 1 done"
    );
    expect(line("run_script", undefined, { percent: 30 }, { queuePosition: 0 })[0]).toBe(
      "Script 30%"
    );
    expect(line("run_script", undefined, { percent: 30 }, { percent: Number.NaN }, null)[0]).toBe(
      "Script 30%"
    );
  });

  test("a request with no progress is no job, and a queued one only counts as waiting", () => {
    const p = connected();
    p.request("a", { type: "run_script", ...TRACKED });
    wait(500);
    expect(p.chip()).toBe("Agent working");
    p.progress("a", {});
    p.request("b", TRACKED);
    p.progress("b", { queuePosition: 1 });
    p.progress("unknown", { percent: 1 });
    wait(500);
    expect([p.chip(), p.short()]).toEqual(["Script · +1", "Script"]);
    p.plugin("job-released", { requestId: "a" });
    expect(p.chip()).toBe("Agent working");
    p.progress("b", { queuePosition: 0 });
    expect(p.chip()).toBe("Get_document");
  });

  test("comes back after a reconnect from the plugin's own list, unless released", () => {
    const p = connected();
    const runningJobs = [
      { requestId: "gone", type: "run_script", startedAt: 0, released: true },
      { requestId: "a", type: "render_diagram", startedAt: 0, queuePosition: 0 },
      { requestId: "b", type: "run_script", startedAt: 0, queuePosition: 1 },
    ];
    p.status({ runningJobs });
    expect(p.chip()).toBe("Diagram · +1");
  });
});

describe("what the agent just read or drew", () => {
  test("Go to layer sends the id as typed, and nothing for an empty field", () => {
    const p = connected();
    const sent = p.posts.length;
    p.panel.jumpTo("  ");
    expect(p.posts).toHaveLength(sent);
    p.panel.jumpTo("12-345");
    expect(p.posts.at(-1)).toEqual({ type: "jump-to-node", nodeId: "12-345" });
  });

  test("Selection sent shows for 10 s after the working state, and Show in canvas zooms to it", () => {
    const p = connected({}, { selectionCount: 2, selectionIds: ["1:2", "1:1"] });
    const asked = p.request("r1");
    p.plugin("selection-sent", { requestId: "r1", nodeIds: ["1:1", "1:2"] });
    p.answer(asked);
    expect([p.chip(), p.shown().selection]).toEqual(["Agent working", "2 nodes"]);
    wait(10_000);
    expect([p.chip(), p.short()]).toEqual(["Sent to your agent", "Sent"]);
    expect(p.shown().selection).toBe("2 nodes · sent just now");
    p.panel.showNodes(p.shown().sentNodes!, false);
    expect(p.posts.at(-1)).toEqual({ type: "show-nodes", nodeIds: ["1:1", "1:2"], select: false });
    p.status({ selectionCount: 1, selectionIds: ["1:1"] });
    expect(p.shown().selection).toBe("1 node");
    p.status();
    expect(p.shown().selection).toBe("Nothing selected");
    wait(9_999);
    expect(p.chip()).toBe("Sent to your agent");
    wait(1);
    expect(p.chip()).toBe("Live on port 1994");
  });

  test("a later request pushes Sent back, but not once it is gone, though sent after its answer", () => {
    const p = connected();
    p.answer(p.request("r1"));
    p.plugin("selection-sent", { requestId: "r1" });
    wait(15_000);
    p.answer(p.request("r2"));
    wait(19_999);
    expect(p.chip()).toBe("Sent to your agent");
    wait(1);
    expect(p.chip()).toBe("Live on port 1994");
    p.answer(p.request("r3"));
    wait(10_000);
    expect(p.chip()).toBe("Live on port 1994");
  });

  test("a diagram shows for 60 s, over working, until another request or Select it", () => {
    const p = connected();
    const draw = (requestId: string) => {
      p.request(requestId);
      p.plugin("diagram-drawn", { requestId, nodeIds: ["5:5"] });
      return [p.chip(), p.short()];
    };
    expect(draw("r1")).toEqual(["Diagram drawn on this page", "Diagram drawn"]);
    p.request("r2");
    expect(p.chip()).toBe("Agent working");
    draw("r3");
    p.panel.showNodes(p.shown().diagramNodes!, true);
    expect(p.posts.at(-1)).toEqual({ type: "show-nodes", nodeIds: ["5:5"], select: true });
    expect(p.chip()).toBe("Agent working");
    draw("r4");
    wait(59_999);
    expect(p.shown().diagramNodes).toEqual(["5:5"]);
    wait(1);
    expect(p.chip()).toBe("Agent working");
  });

  test("nothing about a lost socket's requests shows on the next one", () => {
    const p = connected();
    const asked = p.request("r1");
    p.socket().close();
    wait(1000);
    p.live();
    p.plugin("selection-sent", { requestId: "r1", nodeIds: ["1:1"] });
    p.plugin("diagram-drawn", { requestId: "r1", nodeIds: ["1:1"] });
    p.answer(asked);
    expect(p.chip()).toBe("Live on port 1994");
  });
});

describe("the panel's own switches", () => {
  test("collapsing is remembered by the plugin, which can restore it", () => {
    const p = start();
    p.panel.toggleCollapsed();
    expect(p.posts.at(-1)).toEqual({ type: "set-ui-collapsed", collapsed: true });
    p.plugin("ui-collapse-state", { payload: {} });
    expect(p.panel.collapsed).toBe(false);
  });

  test("a stored theme override applies only in a dev build", () => {
    const overrides = ["", "x"].map((slot) => {
      const p = start({ slot });
      p.plugin("ui-theme-override", { payload: { override: "dark" } });
      return p.panel.override;
    });
    expect(overrides).toEqual([null, "dark"]);
  });

  test("flipping the theme overrides Figma's, or follows it again", () => {
    const p = start({ slot: "x" });
    for (const override of ["light", null] as const) {
      p.panel.flipTheme("dark");
      expect(p.posts.at(-1)).toEqual({ type: "set-theme-override", override });
    }
  });
});
