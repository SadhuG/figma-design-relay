import { describe, expect, test } from "bun:test";
import {
  relayProgressFrame,
  relayHelloFrame,
  UndeliveredResponses,
  ActivityLog,
  agentDisplayName,
  agentTooltip,
  chipState,
  formatSelection,
  buildLabel,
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

describe("relaySocketUrl", () => {
  test("carries the session id and whether the key is durable", () => {
    const base = { fileKey: "k", fileName: "F", pluginVersion: "", build: "stable" };
    const url = new URL(relaySocketUrl("ws://x/ws", { ...base, session: "s1", durable: false }));
    expect(url.searchParams.get("session")).toBe("s1");
    expect(url.searchParams.get("durable")).toBe("0");
    const kept = new URL(relaySocketUrl("ws://x/ws", { ...base, session: "s1", durable: true }));
    expect(kept.searchParams.get("durable")).toBe("1");
    expect(kept.searchParams.has("keyReason")).toBe(false);
    const dup = new URL(
      relaySocketUrl("ws://x/ws", { ...base, durable: false, keyReason: "duplicate" })
    );
    expect(dup.searchParams.get("keyReason")).toBe("duplicate");
    expect(new URL(relaySocketUrl("ws://x/ws", base)).searchParams.has("session")).toBe(false);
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

describe("relayHelloFrame", () => {
  test("lists the running jobs by request id", () => {
    const running = [{ requestId: "req-1", type: "run_script", startedAt: 5 }];
    expect(JSON.parse(relayHelloFrame(running))).toEqual({ type: "relay-hello", running });
  });

  test("an empty list is still a hello", () => {
    expect(JSON.parse(relayHelloFrame([]))).toEqual({ type: "relay-hello", running: [] });
  });
});

describe("UndeliveredResponses", () => {
  const job = (requestId: string) => ({ requestId, type: "run_script", startedAt: 0 });

  test("keeps only the answers of jobs the plugin reported running", () => {
    const kept = new UndeliveredResponses();
    kept.noteRunning([job("tracked")]);
    kept.keep("plain", "p", 0);
    kept.keep("tracked", "t", 1);
    expect(kept.take(2)).toEqual(["t"]);
  });

  test("a delivered answer's id is forgotten, so a repeat is not kept", () => {
    const kept = new UndeliveredResponses();
    kept.noteRunning([job("a")]);
    kept.delivered("a");
    kept.keep("a", "x", 0);
    expect(kept.take(1)).toEqual([]);
  });

  test("untracked answers cannot push tracked ones out of the cap", () => {
    const kept = new UndeliveredResponses();
    kept.noteRunning([job("t")]);
    kept.keep("t", "tracked", 0);
    for (let i = 0; i < 30; i++) kept.keep(`u${i}`, `u${i}`, i);
    expect(kept.take(40)).toEqual(["tracked"]);
  });

  test("hands back what it kept, oldest first, once", () => {
    const kept = new UndeliveredResponses();
    kept.add("a", 0);
    kept.add("b", 1);
    expect(kept.take(2)).toEqual(["a", "b"]);
    expect(kept.take(3)).toEqual([]);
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
