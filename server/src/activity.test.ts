import { beforeEach, describe, expect, test } from "bun:test";
import { ActivityLog, FollowerRegistry, readInstance, type FinishHow } from "./activity.js";

let now: number;
beforeEach(() => void (now = 1_000));
const clock = () => now;
const local = { kind: "local" } as const;

describe("the recent calls", () => {
  test("newest first, each with its duration, origin and result", () => {
    const log = new ActivityLog(200, clock);
    const first = log.start("get_node", local, { fileKey: "k", fileName: "Screen" });
    now += 40;
    first();
    first("a late timeout");
    const origin = { kind: "follower", instance: "4242" } as const;
    log.start("get_selection", origin, null)("No plugin connected.");
    log.start("run_script", local, null)(undefined, { running: true });
    const call = { startedAt: 1_040, durationMs: 0, fileKey: null, fileName: null };
    expect(log.recent()).toEqual([
      { ...call, id: 3, tool: "run_script", origin: local, ok: true, running: true },
      { ...call, id: 2, tool: "get_selection", origin, ok: false, error: "No plugin connected." },
      {
        ...{ id: 1, tool: "get_node", fileKey: "k", fileName: "Screen", origin: local },
        ...{ startedAt: 1_000, durationMs: 40, ok: true },
      },
    ]);
  });

  test("keep only the newest, and cut long errors short", () => {
    const log = new ActivityLog(3);
    for (let i = 0; i < 5; i++) log.start(`tool_${i}`, local, null)("x".repeat(5_000));
    expect(log.recent().map(({ tool }) => tool)).toEqual(["tool_4", "tool_3", "tool_2"]);
    expect(log.recent()[0].error).toBe(`${"x".repeat(299)}…`);
  });
});

describe("what a call adds to the history", () => {
  const cancelled = { cancelled: true };
  const running = { running: true };
  // [name, how the call ends, how its job then ends (null: never), the lines, bar time and tool]
  test.each<[string, [string?, FinishHow?], Array<[string?, FinishHow?]>, object[]]>([
    ["a quick call: one line", [], [], [{}]],
    [
      "the relay's error: its kind",
      ["x", { errorKind: "not-connected" }],
      [],
      [{ errorKind: "not-connected" }],
    ],
    // A user script's own words must not pass for the relay's.
    [
      "any other error: the plugin's",
      ["Plugin disconnected, it said"],
      [],
      [{ errorKind: "plugin" }],
    ],
    [
      "a duplicate: neither a call nor an error",
      ["failed", { duplicate: true }],
      [],
      [{ duplicate: true }],
    ],
    ["a cancelled call: neither too", ["Cancelled.", cancelled], [], [cancelled]],
    [
      "a running one: again, once, when its job ends",
      [undefined, running],
      [["Error: value is required"], []],
      [running, { ms: 200, errorKind: "plugin" }],
    ],
    [
      "a running one, cancelled",
      [undefined, running],
      [["Cancelled.", cancelled]],
      [running, { ms: 200, ...cancelled }],
    ],
    ["a job's end, when the call had already ended", ["x"], [[]], [{ errorKind: "plugin" }]],
  ])("%s", (_name, end, jobEnds, lines) => {
    const appended: object[] = [];
    const log = new ActivityLog(200, clock, { append: (entry) => appended.push(entry) });
    const finish = log.start("run_script", local, null);
    now += 170;
    finish(...end);
    finish("late");
    now += 30;
    for (const jobEnd of jobEnds) finish.jobEnded(...jobEnd);
    const line = { at: 1_000, tool: "run_script", ms: 170 };
    expect(appended).toEqual(lines.map((more) => ({ ...line, ...more })));
    expect(log.recent()).toHaveLength(1);
  });
});

describe("followers", () => {
  const instances = (registry: FollowerRegistry) => registry.active().map((f) => f.instance);

  test("are counted by their calls, and forgotten after a minute's silence", () => {
    const registry = new FollowerRegistry(clock);
    registry.touch(null, true);
    registry.touch("4242", false);
    registry.touch("4242", true);
    registry.touch("5151", true);
    now += 59_999;
    registry.touch("5151", false);
    now += 2;
    expect(registry.active()).toEqual([{ instance: "5151", lastSeen: now - 2, calls: 1 }]);
    // One that comes back after that starts again.
    registry.touch("4242", false);
    expect(registry.active()).toContainEqual({ instance: "4242", lastSeen: now, calls: 0 });
  });

  test("never pass 256: the one silent longest goes first", () => {
    const registry = new FollowerRegistry(clock);
    for (let i = 0; i < 256; i++) registry.touch(String(i), true);
    now += 1;
    registry.touch("0", true);
    registry.touch("256", false);
    expect(instances(registry)).toHaveLength(256);
    expect(instances(registry)).not.toContain("1");
    expect(registry.active().find(({ instance }) => instance === "0")?.calls).toBe(2);
    expect(instances(registry)).toContain("256");
  });

  test("name themselves by process id, and nothing else", () => {
    expect(readInstance("4242")).toBe("4242");
    for (const header of ["abc", "", "12345678901", ["4242"], undefined]) {
      expect(readInstance(header)).toBeNull();
    }
  });
});
