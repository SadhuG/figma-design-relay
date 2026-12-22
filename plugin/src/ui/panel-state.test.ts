import { describe, expect, test } from "bun:test";
import {
  AnswerRouter,
  panelTag,
  relayProgressFrame,
  jobLine,
  jobShort,
  JobProgressLog,
  SYNC_DELAY_MS,
  relayHelloFrame,
  relayFileStateFrame,
  fileStateChanged,
  AnnouncedJobs,
  stampPanelReceipt,
  UndeliveredResponses,
  ActivityLog,
  agentDisplayName,
  agentTooltip,
  chipState,
  formatSelection,
  buildLabel,
  isRelayLive,
  LIVE_FALLBACK_MS,
  relayAddress,
  relaySocketUrl,
  relayPort,
  relayRowText,
  retryDelayMs,
  workingLabel,
} from "./panel-state";

describe("formatSelection", () => {
  test("zero", () => expect(formatSelection(0)).toBe("Nothing selected"));
  test("one", () => expect(formatSelection(1)).toBe("1 node"));
  test("many", () => expect(formatSelection(3)).toBe("3 nodes"));
});

describe("relayAddress", () => {
  test("keeps the connection type, drops the path", () =>
    expect(relayAddress("ws://localhost:1994/ws")).toBe("ws://localhost:1994"));
  test("dev slot port", () =>
    expect(relayAddress("ws://localhost:1999/ws")).toBe("ws://localhost:1999"));
  test("unparseable input comes back as is", () =>
    expect(relayAddress("not a url")).toBe("not a url"));
});

describe("relayPort", () => {
  test("reads the port", () => expect(relayPort("ws://localhost:1994/ws")).toBe("1994"));
  test("unparseable input gives an empty string", () => expect(relayPort("not a url")).toBe(""));
});

describe("relayRowText", () => {
  test("connected", () =>
    expect(relayRowText("ws://localhost:1994", true)).toBe("ws://localhost:1994"));
  test("disconnected", () =>
    expect(relayRowText("ws://localhost:1994", false)).toBe("ws://localhost:1994 (no answer)"));
});

describe("retryDelayMs", () => {
  test("follows the schedule", () =>
    expect([0, 1, 2, 3, 4].map(retryDelayMs)).toEqual([1000, 2000, 5000, 10000, 30000]));
  test("stays at 30 s", () => expect(retryDelayMs(12)).toBe(30000));
});

describe("chipState", () => {
  const base = { connected: true, port: "1994", workingLabel: null, retryInSeconds: null };
  test("live", () =>
    expect(chipState(base)).toEqual({
      tone: "live",
      text: "Live on port 1994",
      short: "Live · 1994",
    }));
  test("working", () =>
    expect(chipState({ ...base, workingLabel: "Agent working" })).toEqual({
      tone: "working",
      text: "Agent working",
      short: "Agent working",
    }));
  test("lost with countdown", () =>
    expect(chipState({ ...base, connected: false, retryInSeconds: 5 })).toEqual({
      tone: "lost",
      text: "Relay lost · retry in 5 s",
      short: "Retrying…",
    }));
  test("lost mid-attempt", () =>
    expect(chipState({ ...base, connected: false, retryInSeconds: 0 }).text).toBe(
      "Relay lost · retrying…"
    ));
  test("lost beats working", () =>
    expect(
      chipState({ ...base, connected: false, workingLabel: "Agent working", retryInSeconds: null })
        .tone
    ).toBe("lost"));
});

describe("ActivityLog", () => {
  test("in-flight request counts however long it runs", () => {
    const log = new ActivityLog();
    log.start("1", null, 0);
    expect(log.activeAgents(60_000)).toEqual([null]);
  });
  test("finished request counts for 10 s, then drops", () => {
    const log = new ActivityLog();
    log.start("1", null, 0);
    log.finish("1", 1_000);
    expect(log.activeAgents(10_999)).toEqual([null]);
    expect(log.activeAgents(11_000)).toEqual([]);
  });
  test("distinct agents", () => {
    const log = new ActivityLog();
    log.start("1", "claude-code", 0);
    log.start("2", "claude-code", 0);
    log.start("3", "cursor-vscode", 0);
    expect(log.activeAgents(1)).toEqual(["claude-code", "cursor-vscode"]);
  });
  test("unknown request id is ignored", () => {
    const log = new ActivityLog();
    log.finish("nope", 0);
    expect(log.activeAgents(0)).toEqual([]);
  });
  test("clear drops in-flight requests", () => {
    const log = new ActivityLog();
    log.start("1", null, 0);
    log.clear();
    expect(log.activeAgents(1)).toEqual([]);
  });
  test("nextExpiry", () => {
    const log = new ActivityLog();
    log.start("1", null, 0);
    expect(log.nextExpiry(0)).toBeNull();
    log.finish("1", 2_000);
    expect(log.nextExpiry(5_000)).toBe(7_000);
  });
});

describe("workingLabel", () => {
  test("idle", () => expect(workingLabel([])).toBeNull());
  test("unnamed", () => expect(workingLabel([null])).toBe("Agent working"));
  test("named", () => expect(workingLabel(["Claude Code"])).toBe("Claude Code is working"));
  test("two", () => expect(workingLabel(["Claude Code", null])).toBe("2 agents working"));
});

describe("agentDisplayName", () => {
  test("known names", () => {
    expect(agentDisplayName("claude-code")).toBe("Claude Code");
    expect(agentDisplayName("cursor-vscode")).toBe("Cursor");
    expect(agentDisplayName("Visual Studio Code")).toBe("VS Code");
    expect(agentDisplayName("codex-mcp-client")).toBe("Codex");
  });
  test("an unknown name comes back as sent", () =>
    expect(agentDisplayName("my-agent")).toBe("my-agent"));
  test("no name stays null", () => expect(agentDisplayName(null)).toBeNull());
  test("feeds workingLabel", () =>
    expect(workingLabel(["claude-code"].map(agentDisplayName))).toBe("Claude Code is working"));
});

describe("agentTooltip", () => {
  test("lists two or more agents by readable name", () =>
    expect(agentTooltip(["claude-code", null])).toBe("Claude Code, Unnamed agent"));
  test("nothing to list for one agent or none", () => {
    expect(agentTooltip(["claude-code"])).toBeNull();
    expect(agentTooltip([])).toBeNull();
  });
});

test("a name that matches an Object property is shown as sent", () => {
  expect(agentDisplayName("constructor")).toBe("constructor");
  expect(agentDisplayName("toString")).toBe("toString");
});

describe("chipState edge cases", () => {
  const base = { connected: true, port: "1994", workingLabel: null, retryInSeconds: null };
  test("no readable port says just Live", () =>
    expect(chipState({ ...base, port: "" })).toEqual({
      tone: "live",
      text: "Live",
      short: "Live",
    }));
  test("before the first attempt fails, the panel is connecting, not lost", () =>
    expect(chipState({ ...base, connected: false, connecting: true })).toEqual({
      tone: "connecting",
      text: "Connecting…",
      short: "Connecting…",
    }));
});

test("connecting is ignored once connected", () => {
  const live = { connected: true, port: "1994", workingLabel: null, retryInSeconds: null };
  expect(chipState({ ...live, connecting: true }).tone).toBe("live");
  expect(chipState({ ...live, connecting: true, workingLabel: "Agent working" }).tone).toBe(
    "working"
  );
});

describe("buildLabel", () => {
  test("stable without a slot", () => expect(buildLabel(undefined, "1994")).toBe("stable"));
  test("stable with an empty slot", () => expect(buildLabel("", "1994")).toBe("stable"));
  test("dev carries slot and port", () =>
    expect(buildLabel("quick-wins", "1996")).toBe("dev:quick-wins:1996"));
});

// A leader can accept a socket only to re-key it (a second copy of an open file): the panel is
// Live once the leader has filed it, which its first relay-status frame says.
describe("isRelayLive", () => {
  test("an open socket is not Live until the leader's first relay-status", () => {
    expect(isRelayLive({ open: true, statusSeen: false, openForMs: 0 })).toBe(false);
    expect(isRelayLive({ open: true, statusSeen: false, openForMs: 2500 })).toBe(false);
    expect(isRelayLive({ open: true, statusSeen: true, openForMs: 10 })).toBe(true);
  });

  test("a leader that never sends relay-status counts as Live after the fallback", () => {
    expect(isRelayLive({ open: true, statusSeen: false, openForMs: LIVE_FALLBACK_MS })).toBe(true);
  });

  test("a closed socket is never Live", () => {
    expect(isRelayLive({ open: false, statusSeen: true, openForMs: 10_000 })).toBe(false);
  });
});

describe("relaySocketUrl", () => {
  test("carries the session id and whether the key is durable", () => {
    const base = { fileKey: "k", fileName: "F", pluginVersion: "", build: "stable" };
    const url = new URL(relaySocketUrl("ws://x/ws", { ...base, session: "s1", durable: false }));
    expect(url.searchParams.get("session")).toBe("s1");
    expect(url.searchParams.get("durable")).toBe("0");
    // The panel understands relay-settled acknowledgements, so the relay may send them.
    expect(url.searchParams.get("settledAcks")).toBe("1");
    const kept = new URL(relaySocketUrl("ws://x/ws", { ...base, session: "s1", durable: true }));
    expect(kept.searchParams.get("durable")).toBe("1");
    expect(kept.searchParams.has("keyReason")).toBe(false);
    const dup = new URL(
      relaySocketUrl("ws://x/ws", { ...base, durable: false, keyReason: "duplicate" })
    );
    expect(dup.searchParams.get("keyReason")).toBe("duplicate");
    expect(new URL(relaySocketUrl("ws://x/ws", base)).searchParams.has("session")).toBe(false);
  });

  // The relay refuses a run's older attempt that reaches it after a newer one.
  test("carries the connection attempt's number", () => {
    const base = { fileKey: "k", fileName: "F", pluginVersion: "", build: "stable" };
    const url = new URL(relaySocketUrl("ws://x/ws", { ...base, session: "s1", attempt: 7 }));
    expect(url.searchParams.get("attempt")).toBe("7");
    expect(new URL(relaySocketUrl("ws://x/ws", base)).searchParams.has("attempt")).toBe(false);
  });

  // A 0.12 leader routes by fileKey alone and cannot tell two copies holding one stored key
  // apart, so a relay- key goes in relayKey, which only a current leader reads; fileKey is a
  // session key, as 0.12 plugins sent.
  test("a relay- key rides in relayKey; a leader reading only fileKey gets a session key", () => {
    const session = "relay-mabc1234-k9x2p7q1";
    for (const [fileKey, durable] of [
      ["relay-lz0a1b2c-abcd1234", true],
      ["relay-lz0a1b2c-abcd1234-wq7r2", false],
    ] as const) {
      const url = new URL(
        relaySocketUrl("ws://x/ws", {
          fileKey,
          fileName: "F",
          pluginVersion: "",
          build: "stable",
          session,
          durable,
        })
      );
      expect(url.searchParams.get("relayKey")).toBe(fileKey);
      // What an older leader reads: a session key, never the stored one.
      expect(url.searchParams.get("fileKey")).toBe("unsaved-mabc1234-k9x2p7q1");
      expect(url.toString()).not.toContain("fileKey=relay-");
    }
  });

  test("a relay- key with no session still never goes in fileKey", () => {
    const url = new URL(
      relaySocketUrl("ws://x/ws", {
        fileKey: "relay-lz0a1b2c-abcd1234",
        fileName: "F",
        pluginVersion: "",
        build: "stable",
      })
    );
    expect(url.searchParams.get("fileKey")).toMatch(/^unsaved-[0-9a-z]{8,9}-[0-9a-z]{1,8}$/);
    expect(url.searchParams.get("relayKey")).toBe("relay-lz0a1b2c-abcd1234");
  });

  test("a Figma file key is sent as it is, with no relayKey", () => {
    const url = new URL(
      relaySocketUrl("ws://x/ws", {
        fileKey: "AbC123",
        fileName: "F",
        pluginVersion: "",
        build: "stable",
      })
    );
    expect(url.searchParams.get("fileKey")).toBe("AbC123");
    expect(url.searchParams.has("relayKey")).toBe(false);
  });

  test("carries file identity, editor, version and build", () => {
    const url = new URL(
      relaySocketUrl("ws://localhost:1996/ws", {
        fileKey: "a b",
        fileName: "Brand & Co",
        editorType: "figma",
        pluginVersion: "0.12.0",
        build: "dev:quick-wins:1996",
      })
    );
    expect(url.searchParams.get("fileKey")).toBe("a b");
    expect(url.searchParams.get("fileName")).toBe("Brand & Co");
    expect(url.searchParams.get("editorType")).toBe("figma");
    expect(url.searchParams.get("relayStatus")).toBe("1");
    expect(url.searchParams.get("pluginVersion")).toBe("0.12.0");
    expect(url.searchParams.get("build")).toBe("dev:quick-wins:1996");
  });

  test("omits pluginVersion when it is empty", () => {
    const url = new URL(
      relaySocketUrl("ws://localhost:1994/ws", {
        fileKey: "k",
        fileName: "F",
        pluginVersion: "",
        build: "stable",
      })
    );
    expect(url.searchParams.has("pluginVersion")).toBe(false);
  });
});

describe("relayProgressFrame", () => {
  test("carries the id as jobId, with no top-level requestId", () => {
    const frame = JSON.parse(relayProgressFrame("req-1", { done: 2, total: 4 }));
    expect(frame).toEqual({
      type: "relay-progress",
      jobId: "req-1",
      progress: { done: 2, total: 4 },
    });
    expect(Object.keys(frame)).not.toContain("requestId");
  });
});

describe("stampPanelReceipt", () => {
  test("adds when the panel received the request, keeping the rest", () => {
    const request = { type: "create_frame", requestId: "r1", params: { name: "a" } };
    expect(stampPanelReceipt(request, 1234)).toEqual({ ...request, panelReceivedAt: 1234 });
    expect(request).not.toHaveProperty("panelReceivedAt");
  });
});

describe("relayHelloFrame", () => {
  test("lists the running jobs by request id", () => {
    const running = [{ requestId: "req-1", type: "run_script", startedAt: 5 }];
    expect(JSON.parse(relayHelloFrame(running))).toEqual({ type: "relay-hello", running });
  });

  test("an empty list is still a hello", () => {
    expect(JSON.parse(relayHelloFrame([]))).toEqual({ type: "relay-hello", running: [] });
  });
});

describe("AnnouncedJobs", () => {
  const job = (requestId: string) => ({ requestId, type: "run_script", startedAt: 1 });

  test("a running job the hello left out is announced once, later, on the same socket", () => {
    const announced = new AnnouncedJobs<string>();
    // The hello on s1 named req-1; req-2 was forwarded on the old socket and starts after it.
    expect(announced.hello("s1", [job("req-1")])).toEqual([job("req-1")]);
    expect(announced.missing("s1", [job("req-1"), job("req-2")])).toEqual([job("req-2")]);
    expect(announced.missing("s1", [job("req-1"), job("req-2")])).toEqual([]);
  });

  test("a job announced as queued is announced again once its place in line changes", () => {
    const announced = new AnnouncedJobs<string>();
    const queued = { ...job("req-1"), queuePosition: 1 };
    announced.hello("s1", [queued]);
    expect(announced.missing("s1", [queued])).toEqual([]);
    const started = { ...job("req-1"), queuePosition: 0 };
    expect(announced.missing("s1", [started])).toEqual([started]);
    expect(announced.missing("s1", [started])).toEqual([]);
  });

  test("a request that arrived on this socket is never announced again", () => {
    const announced = new AnnouncedJobs<string>();
    announced.hello("s1", []);
    announced.arrived("s1", "req-3");
    expect(announced.missing("s1", [job("req-3")])).toEqual([]);
  });

  test("an answered request is forgotten", () => {
    const announced = new AnnouncedJobs<string>();
    announced.hello("s1", [job("req-1")]);
    announced.arrived("s1", "req-2");
    announced.answered("req-1");
    announced.answered("req-2");
    expect(announced.size).toBe(0);
  });

  test("a new socket starts over, and nothing is announced on a socket with no hello", () => {
    const announced = new AnnouncedJobs<string>();
    announced.hello("s1", [job("req-1")]);
    expect(announced.missing("s2", [job("req-1")])).toEqual([]);
    announced.hello("s2", []);
    expect(announced.missing("s2", [job("req-1")])).toEqual([job("req-1")]);
  });
});

describe("AnswerRouter", () => {
  const s1 = { name: "socket 1" };
  const s2 = { name: "socket 2" };

  test("an answer goes back only on the socket its request arrived on", () => {
    const router = new AnswerRouter<typeof s1>();
    // A 0.13 leader sends req-1 on socket 1; the socket drops; its restarted successor reuses
    // req-1 within the same second, on socket 2.
    const first = router.noteRequest({ requestId: "req-1", type: "create_frame" }, s1);
    const second = router.noteRequest({ requestId: "req-1", type: "create_frame" }, s2);
    expect(first).not.toBe(second);
    // The first call's answer arrives late, with socket 2 current: never sent there.
    expect(router.route({ requestId: "req-1", panelSeq: first }, s2)).toEqual({ to: "drop" });
    expect(router.route({ requestId: "req-1", panelSeq: second }, s2)).toEqual({
      to: "socket",
      socket: s2,
      tracked: false,
    });
  });

  test("a long job's route outlives a flood of other open requests", () => {
    const router = new AnswerRouter<typeof s1>();
    const seq = router.noteRequest({ requestId: "job", type: "run_script", startBy: 9e12 }, s1);
    for (let i = 0; i < 1500; i++) router.noteRequest({ requestId: `r${i}`, type: "get_node" }, s1);
    expect(router.route({ requestId: "job", panelSeq: seq, panelTracked: true }, s1)).toEqual({
      to: "socket",
      socket: s1,
      tracked: true,
    });
  });

  // Every tracked route is kept until its answer: on a healthy socket, a dropped route would
  // park a finished job's answer in the replay buffer, and the relay would never settle it.
  test("no tracked route is evicted, however many tracked requests are open", () => {
    const router = new AnswerRouter<typeof s1>();
    const first = router.noteRequest({ requestId: "job-0", type: "run_script", startBy: 9e12 }, s1);
    for (let i = 1; i <= 1500; i++) {
      router.noteRequest({ requestId: `job-${i}`, type: "run_script", startBy: 9e12 }, s1);
    }
    for (let i = 0; i < 1500; i++) router.noteRequest({ requestId: `r${i}`, type: "get_node" }, s1);
    expect(router.route({ requestId: "job-0", panelSeq: first, panelTracked: true }, s1)).toEqual({
      to: "socket",
      socket: s1,
      tracked: true,
    });
  });

  test("a tracked answer whose socket is gone goes on the current socket, else to the replay buffer", () => {
    const router = new AnswerRouter<typeof s1>();
    // The relay re-attached the job on socket 2 after a reconnect: its answer must reach it now,
    // not wait for another reconnect. A tracked id is the relay's own and never reused.
    const seq = router.noteRequest({ requestId: "req-9", type: "run_script", startBy: 9e12 }, s1);
    expect(router.route({ requestId: "req-9", panelSeq: seq, panelTracked: true }, s2)).toEqual({
      to: "socket",
      socket: s2,
      tracked: true,
    });
    // With no socket open, it waits in the replay buffer.
    const gone = router.noteRequest({ requestId: "req-11", type: "run_script", startBy: 9e12 }, s1);
    expect(
      router.route({ requestId: "req-11", panelSeq: gone, panelTracked: true }, undefined)
    ).toEqual({
      to: "keep",
    });
    // On its own socket, a tracked answer is sent and kept until the relay settles it.
    const again = router.noteRequest({ requestId: "req-10", type: "run_script", startBy: 1 }, s2);
    expect(router.route({ requestId: "req-10", panelSeq: again, panelTracked: true }, s2)).toEqual({
      to: "socket",
      socket: s2,
      tracked: true,
    });
  });

  // A released job may never answer: the router keeps nothing for a tracked request (its answer
  // carries the panel's own tracked flag back), so such jobs cannot pile up for the panel's life.
  test("a tracked request leaves no entry behind, answered or not", () => {
    const router = new AnswerRouter<typeof s1>();
    for (let i = 0; i < 1010; i++) {
      router.noteRequest({ requestId: `job-${i}`, type: "run_script", startBy: 9e12 }, s1);
    }
    expect(router.openCount).toBe(0);
    router.noteRequest({ requestId: "q", type: "get_node" }, s1);
    expect(router.openCount).toBe(1);
  });

  // The flag is the panel's own: a relay that sends its own `panelTracked` cannot turn a plain
  // call into a tracked one (whose answer would go on any socket).
  test("the panel's tag says tracked only for a request the relay marked with startBy", () => {
    expect(panelTag({ requestId: "a", panelTracked: true }, 7)).toEqual({
      panelSeq: 7,
      panelTracked: false,
    });
    expect(panelTag({ requestId: "b", startBy: 9e12 }, 8)).toEqual({
      panelSeq: 8,
      panelTracked: true,
    });
  });

  test("an answer it knows nothing of is dropped, and each seq routes once", () => {
    const router = new AnswerRouter<typeof s1>();
    expect(router.route({ requestId: "x", panelSeq: 99 }, s1)).toEqual({ to: "drop" });
    expect(router.route({ requestId: "x" }, s1)).toEqual({ to: "drop" });
    const seq = router.noteRequest({ requestId: "y", type: "get_node" }, s1);
    expect(router.route({ requestId: "y", panelSeq: seq }, s1).to).toBe("socket");
    expect(router.route({ requestId: "y", panelSeq: seq }, s1)).toEqual({ to: "drop" });
  });
});

describe("UndeliveredResponses", () => {
  // Whether an answer is a tracked job's comes back on the answer itself: the plugin echoes the
  // panel's own `panelTracked` tag (see panelTag), so nothing is remembered per request.
  test("keeps only the answers the plugin echoed as tracked", () => {
    const kept = new UndeliveredResponses();
    kept.keep("plain", "p", 0, false);
    kept.keep("tracked", "t", 1, true);
    expect(kept.take(2)).toEqual(["t"]);
  });

  test("a 0.13 relay's run_script (no startBy) is never kept or replayed", () => {
    // A 0.13 leader keeps no jobs, and one restarted within the same second can mint the same
    // request id again: a replayed old answer would read as the new call's result.
    const kept = new UndeliveredResponses();
    const old = { requestId: "req-101010-1", type: "run_script" };
    kept.keep(old.requestId, "old answer", 0, panelTag(old, 1).panelTracked);
    expect(kept.take(1)).toEqual([]);
    // A startBy that is not a number is no mark either.
    const odd = { requestId: "req-2", type: "run_script", startBy: "soon" };
    kept.keep(odd.requestId, "x", 2, panelTag(odd, 2).panelTracked);
    expect(kept.take(3)).toEqual([]);
  });

  test("a tracked answer stays kept after it was sent, until the relay says it settled", () => {
    // Kept before the send: a socket that died but still reads open swallows the frame.
    const kept = new UndeliveredResponses();
    kept.keep("a", "answer-a", 0, true);
    kept.keep("b", "answer-b", 1, true);
    expect(kept.take(2)).toEqual(["answer-a", "answer-b"]);
    kept.settled("a");
    expect(kept.take(3)).toEqual(["answer-b"]);
    kept.settled("nope");
    expect(kept.take(6)).toEqual(["answer-b"]);
  });

  test("untracked answers cannot push tracked ones out of the cap", () => {
    const kept = new UndeliveredResponses();
    kept.keep("t", "tracked", 0, true);
    for (let i = 0; i < 30; i++) kept.keep(`u${i}`, `u${i}`, i, false);
    expect(kept.take(40)).toEqual(["tracked"]);
  });

  // A released job that never answers leaves nothing here: only answers are kept.
  test("a request that is never answered leaves nothing behind", () => {
    const kept = new UndeliveredResponses();
    expect(kept.take(0)).toEqual([]);
    expect("noteRequest" in kept).toBe(false);
  });

  test("hands back what it kept, oldest first, on every reconnect until it expires", () => {
    // A socket that drops right after the resend may never have carried it: send again next
    // time. The relay ignores an answer for a job it has already settled.
    const kept = new UndeliveredResponses();
    kept.add("a", 0);
    kept.add("b", 1);
    expect(kept.take(2)).toEqual(["a", "b"]);
    expect(kept.take(3)).toEqual(["a", "b"]);
    // Five minutes after it was kept, a frame is dropped for good.
    expect(kept.take(300_000)).toEqual(["a", "b"]);
    expect(kept.take(300_001)).toEqual(["b"]);
    expect(kept.take(300_002)).toEqual([]);
  });

  test("keeps at most 20, dropping the oldest", () => {
    const kept = new UndeliveredResponses();
    for (let i = 0; i < 25; i++) kept.add(`r${i}`, i);
    const out = kept.take(30);
    expect(out).toHaveLength(20);
    expect(out[0]).toBe("r5");
    expect(out[19]).toBe("r24");
  });

  test("drops a response after five minutes", () => {
    const kept = new UndeliveredResponses();
    kept.add("old", 0);
    kept.add("new", 200_000);
    expect(kept.take(300_001)).toEqual(["new"]);
  });
});

describe("jobLine", () => {
  test("jobLine shows percent, agent and waiting count", () =>
    expect(jobLine({ tool: "run_script", agent: "Claude Code", percent: 45 }, 1)).toBe(
      "Script 45% · Claude Code · +1"
    ));
  test("jobLine without total shows done", () =>
    expect(jobLine({ tool: "run_script", done: 120 }, 0)).toBe("Script 120 done"));
  test("a script with fonts to load reads the same, in the line and the collapsed bar", () => {
    const job = { tool: "run_script_fonts", agent: "Claude Code", percent: 45 };
    expect(jobLine(job, 1)).toBe("Script 45% · Claude Code · +1");
    expect(jobShort(job)).toBe("Script 45%");
  });
  test("percent beats done when a total is known", () =>
    expect(jobLine({ tool: "import_html_layers", done: 3, total: 10 }, 0)).toBe("HTML 30%"));
  test("friendly tool names, unknown tools as sent", () => {
    expect(jobLine({ tool: "render_diagram" }, 0)).toBe("Diagram");
    expect(jobLine({ tool: "search_design_system" }, 0)).toBe("Search");
    expect(jobLine({ tool: "other_tool" }, 0)).toBe("Other_tool");
  });
  test("a missing agent and no waiting leave no dangling separator", () => {
    const text = jobLine({ tool: "run_script", percent: 7 }, 0);
    expect(text).toBe("Script 7%");
    expect(text).not.toMatch(/·\s*$|·\s*·/);
  });
  test("agent and tool without progress", () =>
    expect(jobLine({ tool: "run_script", agent: "Claude Code" }, 0)).toBe("Script · Claude Code"));
  test("a long agent name is cut with an ellipsis", () =>
    expect(jobLine({ tool: "run_script", agent: "Some Very Long Agent Name" }, 0)).toBe(
      "Script · Some Very …"
    ));
  test("the longest realistic line fits the chip (32 characters)", () => {
    const text = jobLine({ tool: "import_html_layers", done: 120, agent: "A Long Agent Name" }, 9);
    expect(text).toBe("HTML 120 done · A Long Age… · +9");
    expect(text.length).toBeLessThanOrEqual(32);
  });
  test("a bare job is just the tool", () =>
    expect(jobLine({ tool: "run_script" }, 0)).toBe("Script"));
});

describe("JobProgressLog", () => {
  const T0 = 1_000;
  test("shows nothing until a request is tracked and past the anti-flash delay", () => {
    const log = new JobProgressLog();
    log.start("r1", "run_script", "claude-code", T0);
    expect(log.line(T0 + 1000)).toBeNull();
    log.progress("r1", { percent: 45, queuePosition: 0 });
    expect(log.line(T0 + SYNC_DELAY_MS - 1)).toBeNull();
    expect(log.line(T0 + SYNC_DELAY_MS)?.text).toBe("Script 45% · Claude Code");
    expect(log.nextReveal(T0)).toBe(SYNC_DELAY_MS);
  });
  test("counts queued jobs as waiting and never shows one as running", () => {
    const log = new JobProgressLog();
    log.start("r1", "run_script", null, T0);
    log.progress("r1", { queuePosition: 0 });
    log.start("r2", "run_script", null, T0);
    log.progress("r2", { queuePosition: 1 });
    expect(log.line(T0 + 600)?.text).toBe("Script · +1");
  });
  test("a plugin-status running list also marks a request as a job", () => {
    const log = new JobProgressLog();
    log.start("r1", "render_diagram", null, T0);
    log.noteRunning([{ requestId: "r1", type: "render_diagram", startedAt: T0 }]);
    expect(log.line(T0 + 600)?.text).toBe("Diagram");
  });
  test("a running job the log doesn't know (re-attached after a reconnect) reappears", () => {
    const log = new JobProgressLog();
    log.start("r1", "run_script", null, T0);
    log.clear(); // the socket dropped
    log.noteRunning([
      { requestId: "r1", type: "run_script", startedAt: T0, queuePosition: 0 },
      { requestId: "r2", type: "run_script", startedAt: T0, queuePosition: 1 },
    ]);
    expect(log.line(T0 + 600)?.text).toBe("Script · +1");
    log.finish("r1");
    log.progress("r2", { queuePosition: 0 });
    expect(log.line(T0 + 600)?.text).toBe("Script");
  });
  test("noteRunning keeps what the log already knows of a job", () => {
    const log = new JobProgressLog();
    log.start("r1", "run_script", "claude-code", T0);
    log.progress("r1", { percent: 30 });
    log.noteRunning([{ requestId: "r1", type: "run_script", startedAt: T0 - 5_000 }]);
    expect(log.line(T0 + 600)?.text).toBe("Script 30% · Claude Code");
  });
  test("a new work report replaces the old counters; a queue update keeps them", () => {
    const log = new JobProgressLog();
    log.start("r1", "run_script", null, T0);
    log.progress("r1", { done: 100, total: 100 });
    log.progress("r1", { queuePosition: 0 });
    expect(log.line(T0 + 600)?.text).toBe("Script 100%");
    log.progress("r1", { done: 1 });
    expect(log.line(T0 + 600)?.text).toBe("Script 1 done");
  });
  test("finish and clear remove the job", () => {
    const log = new JobProgressLog();
    log.start("r1", "run_script", null, T0);
    log.progress("r1", {});
    log.finish("r1");
    expect(log.line(T0 + 600)).toBeNull();
    log.start("r2", "run_script", null, T0);
    log.progress("r2", {});
    log.clear();
    expect(log.line(T0 + 600)).toBeNull();
  });
  test("progress for an unknown job is ignored", () => {
    const log = new JobProgressLog();
    log.progress("ghost", { percent: 5 });
    expect(log.line(T0 + 600)).toBeNull();
  });
});

describe("chipState with a job", () => {
  const base = { connected: true, port: "1994", workingLabel: null, retryInSeconds: null };
  test("a job wins over a read's progress in the shared row", () => {
    const chip = chipState({
      ...base,
      syncingPercent: 62,
      job: { text: "Script 45%", short: "Script 45%" },
    });
    expect(chip).toEqual({ tone: "syncing", text: "Script 45%", short: "Script 45%" });
  });
  test("a lost relay still beats a job", () =>
    expect(
      chipState({
        ...base,
        connected: false,
        job: { text: "Script", short: "Script" },
      }).tone
    ).toBe("lost"));
  test("no job leaves a read's progress alone", () =>
    expect(chipState({ ...base, syncingPercent: 62, job: null }).text).toBe(
      "Reading the layer tree… 62%"
    ));
});

describe("jobShort", () => {
  test("is the collapsed bar's version", () => {
    expect(jobShort({ tool: "run_script", percent: 45 })).toBe("Script 45%");
    expect(jobShort({ tool: "run_script", done: 9 })).toBe("Script 9 done");
    expect(jobShort({ tool: "render_diagram" })).toBe("Diagram");
  });
});

test("relayFileStateFrame carries hasNotes", () => {
  expect(JSON.parse(relayFileStateFrame(true))).toEqual({
    type: "relay-file-state",
    hasNotes: true,
  });
  expect(JSON.parse(relayFileStateFrame(false))).toEqual({
    type: "relay-file-state",
    hasNotes: false,
  });
});

test("fileStateChanged sends only a known value that differs from the last one sent", () => {
  expect(fileStateChanged(undefined, undefined)).toBe(false);
  expect(fileStateChanged(undefined, false)).toBe(true);
  expect(fileStateChanged(false, false)).toBe(false);
  expect(fileStateChanged(false, true)).toBe(true);
  expect(fileStateChanged(true, undefined)).toBe(false);
});
