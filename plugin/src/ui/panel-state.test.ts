import { describe, expect, test } from "bun:test";
import {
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

// A leader can accept a socket and hold it unlisted (a duplicate key's newcomer, up to 2 s):
// the panel is Live once the leader has filed it, which its first relay-status frame says.
describe("isRelayLive", () => {
  test("an open socket is not Live until the leader's first relay-status", () => {
    expect(isRelayLive({ open: true, statusSeen: false, openForMs: 0 })).toBe(false);
    expect(isRelayLive({ open: true, statusSeen: false, openForMs: 2500 })).toBe(false);
    expect(isRelayLive({ open: true, statusSeen: true, openForMs: 10 })).toBe(true);
  });

  test("a leader that never sends relay-status counts as Live once the hold could be over", () => {
    expect(isRelayLive({ open: true, statusSeen: false, openForMs: LIVE_FALLBACK_MS })).toBe(true);
    expect(LIVE_FALLBACK_MS).toBeGreaterThan(2000);
  });

  // A current leader says when it holds the socket, and a hold can outlast the fallback (the
  // incumbent reconnecting mid-hold starts a second one): then only relay-status makes it Live.
  test("after relay-pending, only relay-status makes the panel Live", () => {
    const held = { open: true, pendingSeen: true, openForMs: 10_000 };
    expect(isRelayLive({ ...held, statusSeen: false })).toBe(false);
    expect(isRelayLive({ ...held, statusSeen: true })).toBe(true);
  });

  test("with no pending frame (an older leader), the fallback still applies", () => {
    expect(
      isRelayLive({
        open: true,
        pendingSeen: false,
        statusSeen: false,
        openForMs: LIVE_FALLBACK_MS,
      })
    ).toBe(true);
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
    const kept = new URL(relaySocketUrl("ws://x/ws", { ...base, session: "s1", durable: true }));
    expect(kept.searchParams.get("durable")).toBe("1");
    expect(kept.searchParams.has("keyReason")).toBe(false);
    const dup = new URL(
      relaySocketUrl("ws://x/ws", { ...base, durable: false, keyReason: "duplicate" })
    );
    expect(dup.searchParams.get("keyReason")).toBe("duplicate");
    expect(new URL(relaySocketUrl("ws://x/ws", base)).searchParams.has("session")).toBe(false);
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
