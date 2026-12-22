import { describe, expect, test } from "bun:test";
import {
  ActivityLog,
  ERROR_TEXT_LIMIT,
  FOLLOWER_STALE_MS,
  FollowerRegistry,
  readInstance,
} from "./activity.js";
import type { HistoryInput } from "./history.js";

function clock(start = 1_000) {
  let time = start;
  return { now: () => time, advance: (ms: number) => void (time += ms) };
}

describe("ActivityLog", () => {
  test("records a finished call with its duration, newest first", () => {
    const c = clock();
    const log = new ActivityLog(200, c.now);
    const first = log.start("get_node", { kind: "local" }, { fileKey: "k", fileName: "Screen" });
    c.advance(40);
    first();
    log.start(
      "get_selection",
      { kind: "follower", instance: "4242" },
      null
    )("No plugin connected.");
    expect(log.recent()).toEqual([
      {
        id: 2,
        tool: "get_selection",
        fileKey: null,
        fileName: null,
        origin: { kind: "follower", instance: "4242" },
        startedAt: 1_040,
        durationMs: 0,
        ok: false,
        error: "No plugin connected.",
      },
      {
        id: 1,
        tool: "get_node",
        fileKey: "k",
        fileName: "Screen",
        origin: { kind: "local" },
        startedAt: 1_000,
        durationMs: 40,
        ok: true,
      },
    ]);
  });

  test("keeps only the newest entries once full", () => {
    const log = new ActivityLog(3);
    for (let i = 0; i < 5; i++) log.start(`tool_${i}`, { kind: "local" }, null)();
    expect(log.recent().map((entry) => entry.tool)).toEqual(["tool_4", "tool_3", "tool_2"]);
  });

  test("shortens long error text", () => {
    const log = new ActivityLog();
    log.start("run_script", { kind: "local" }, null)("x".repeat(5_000));
    const [entry] = log.recent();
    expect(entry.error).toHaveLength(ERROR_TEXT_LIMIT);
    expect(entry.error!.endsWith("…")).toBe(true);
  });

  test("marks a call answered running, so it does not read as finished", () => {
    const log = new ActivityLog();
    log.start("run_script", { kind: "local" }, null)(undefined, { running: true });
    log.start("run_script", { kind: "local" }, null)();
    expect(log.recent().map((entry) => entry.running)).toEqual([undefined, true]);
  });

  test("records a call once even if it is finished twice", () => {
    const log = new ActivityLog();
    const finish = log.start("get_node", { kind: "local" }, null);
    finish();
    finish("late timeout");
    expect(log.recent()).toHaveLength(1);
    expect(log.recent()[0].ok).toBe(true);
  });
});

describe("ActivityLog → call history", () => {
  function setup() {
    const c = clock();
    const appended: HistoryInput[] = [];
    const log = new ActivityLog(200, c.now, { append: (e) => appended.push(e) });
    return { c, appended, log };
  }

  test("a quick call is logged once, with its error kind", () => {
    const { c, appended, log } = setup();
    const ok = log.start("get_node", { kind: "local" }, null);
    c.advance(12);
    ok();
    ok("late");
    const failed = log.start("get_node", { kind: "local" }, null);
    c.advance(3);
    failed("Plugin disconnected: Brand (relay-1)", { errorKind: "not-connected" });
    log.start(
      "set_solid_fill",
      { kind: "follower", instance: "1" },
      null
    )("Required", {
      errorKind: "validation",
    });
    expect(appended).toEqual([
      { at: 1_000, tool: "get_node", ms: 12 },
      { at: 1_012, tool: "get_node", ms: 3, errorKind: "not-connected" },
      { at: 1_015, tool: "set_solid_fill", ms: 0, errorKind: "validation" },
    ]);
  });

  test("an error without a kind is the plugin's, whatever its text says", () => {
    const { appended, log } = setup();
    // A user script's own words must not pass for the relay's.
    log.start("run_script", { kind: "local" }, null)("Invalid fill");
    log.start("run_script", { kind: "local" }, null)("Font load timed out");
    log.start("run_script", { kind: "local" }, null)("Plugin disconnected, said the script");
    const slow = log.start("run_script", { kind: "local" }, null);
    slow(undefined, { running: true });
    slow.jobEnded("Error: value is required");
    expect(appended.filter((e) => !e.running).map((e) => e.errorKind)).toEqual([
      "plugin",
      "plugin",
      "plugin",
      "plugin",
    ]);
  });

  test("a duplicate is counted as a duplicate, not a call", () => {
    const { appended, log } = setup();
    log.start("run_script", { kind: "local" }, null)("the job failed", { duplicate: true });
    expect(appended).toEqual([{ at: 1_000, tool: "run_script", ms: 0, duplicate: true }]);
    // The dashboard's recent calls still list it.
    expect(log.recent()).toHaveLength(1);
  });

  test("a call answered running is logged again, once, when its job ends", () => {
    const { c, appended, log } = setup();
    const finish = log.start("run_script", { kind: "local" }, null);
    c.advance(170_000);
    finish(undefined, { running: true });
    expect(appended).toEqual([{ at: 1_000, tool: "run_script", ms: 170_000, running: true }]);
    c.advance(30_000);
    finish.jobEnded("Error: boom");
    finish.jobEnded();
    expect(appended).toEqual([
      { at: 1_000, tool: "run_script", ms: 170_000, running: true },
      { at: 1_000, tool: "run_script", ms: 200_000, errorKind: "plugin" },
    ]);
    // The recent-calls list keeps its one entry.
    expect(log.recent()).toHaveLength(1);
  });

  test("a job's end is ignored unless the call was answered running", () => {
    const { appended, log } = setup();
    const finish = log.start("run_script", { kind: "local" }, null);
    finish("Plugin disconnected: Brand (relay-1)", { errorKind: "not-connected" });
    finish.jobEnded();
    expect(appended).toEqual([
      { at: 1_000, tool: "run_script", ms: 0, errorKind: "not-connected" },
    ]);
  });

  test("a cancelled job is neither an error nor a success", () => {
    const { appended, log } = setup();
    const quick = log.start("run_script", { kind: "local" }, null);
    quick("Cancelled by request.", { cancelled: true });
    const slow = log.start("run_script", { kind: "local" }, null);
    slow(undefined, { running: true });
    slow.jobEnded("Cancelled by request.", { cancelled: true });
    expect(appended).toEqual([
      { at: 1_000, tool: "run_script", ms: 0, cancelled: true },
      { at: 1_000, tool: "run_script", ms: 0, running: true },
      { at: 1_000, tool: "run_script", ms: 0, cancelled: true },
    ]);
  });
});

describe("FollowerRegistry", () => {
  test("bounds distinct follower observations without dashboard reads", () => {
    const c = clock();
    const registry = new FollowerRegistry(c.now);
    for (let i = 0; i < 300; i++) registry.touch(String(i), false);
    const active = registry.active();
    expect(active).toHaveLength(256);
    expect(active.some((entry) => entry.instance === "0")).toBe(false);
    expect(active.some((entry) => entry.instance === "299")).toBe(true);
  });

  test("expires a stale returning follower on observation without a prior snapshot", () => {
    const c = clock();
    const registry = new FollowerRegistry(c.now);
    registry.touch("4242", true);
    c.advance(FOLLOWER_STALE_MS + 1);
    registry.touch("4242", false);
    expect(registry.active()).toEqual([{ instance: "4242", lastSeen: c.now(), calls: 0 }]);
  });

  test("evicts the least recently observed label and preserves refreshed call counts", () => {
    const c = clock();
    const registry = new FollowerRegistry(c.now);
    for (let i = 0; i < 256; i++) registry.touch(String(i), true);
    c.advance(1);
    registry.touch("0", true);
    registry.touch("256", false);
    const active = registry.active();
    expect(active).toHaveLength(256);
    expect(active.find((entry) => entry.instance === "0")?.calls).toBe(2);
    expect(active.some((entry) => entry.instance === "1")).toBe(false);
    expect(active.some((entry) => entry.instance === "256")).toBe(true);
  });

  test("counts calls and forgets followers silent for a minute", () => {
    const c = clock();
    const registry = new FollowerRegistry(c.now);
    registry.touch("4242", false);
    registry.touch("4242", true);
    registry.touch("5151", true);
    c.advance(FOLLOWER_STALE_MS - 1);
    registry.touch("5151", false);
    c.advance(2);
    expect(registry.active()).toEqual([
      { instance: "5151", lastSeen: 1_000 + FOLLOWER_STALE_MS - 1, calls: 1 },
    ]);
  });

  test("ignores requests without an instance", () => {
    const registry = new FollowerRegistry();
    registry.touch(null, true);
    expect(registry.active()).toEqual([]);
  });
});

describe("readInstance", () => {
  test("accepts a process id and nothing else", () => {
    expect(readInstance("4242")).toBe("4242");
    expect(readInstance("abc")).toBeNull();
    expect(readInstance("")).toBeNull();
    expect(readInstance("12345678901")).toBeNull();
    expect(readInstance(["4242"])).toBeNull();
    expect(readInstance(undefined)).toBeNull();
  });
});
