import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matchFile } from "./connections.js";
import { CANCEL_BUSY_MESSAGE, timeoutMessage } from "./job-messages.js";
import { CallHistory, classifyError, defaultHistoryPath, WEEK_MS } from "./history.js";
import { rpcToolLabel, validateRpc } from "./schema.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "relay-history-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function lines(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
}

describe("CallHistory", () => {
  test("appends and summarises per tool", () => {
    const path = join(dir, "nested", "history.jsonl");
    const history = new CallHistory(path, { version: "9.9.9" });
    history.append({ at: 1_000, tool: "get_node", ms: 10 });
    history.append({ at: 1_001, tool: "get_node", ms: 30 });
    history.append({ at: 1_002, tool: "get_node", ms: 20, errorKind: "plugin" });
    history.append({ at: 1_003, tool: "get_node", ms: 5, errorKind: "not-connected" });
    history.append({ at: 1_004, tool: "get_node", ms: 0, duplicate: true });
    history.append({ at: 1_005, tool: "run_script", ms: 170_000, running: true });
    history.append({ at: 1_005, tool: "run_script", ms: 400_000 });
    history.append({ at: 1_006, tool: "run_script", ms: 900, cancelled: true });

    // The folder is created on the first write; every line carries the relay version.
    expect(lines(path)[0]).toEqual({ at: 1_000, tool: "get_node", ms: 10, version: "9.9.9" });
    expect(lines(path)).toHaveLength(8);

    const stats = history.summary(0);
    const node = stats.find((s) => s.tool === "get_node")!;
    expect(node).toEqual({
      tool: "get_node",
      calls: 4,
      errors: { timeout: 0, "not-connected": 1, plugin: 1, validation: 0 },
      medianMs: 15,
      slowestMs: 30,
      duplicates: 1,
      answeredRunning: 0,
      cancelled: 0,
      lost: 0,
    });
    const script = stats.find((s) => s.tool === "run_script")!;
    expect(script).toEqual({
      tool: "run_script",
      calls: 2,
      errors: { timeout: 0, "not-connected": 0, plugin: 0, validation: 0 },
      medianMs: 400_000,
      slowestMs: 400_000,
      duplicates: 0,
      answeredRunning: 1,
      cancelled: 1,
      lost: 0,
    });
    expect(history.lastError).toBeUndefined();
  });

  test("a history file deleted while the relay runs starts the table over", () => {
    const path = join(dir, "history.jsonl");
    let now = 10_000;
    const history = new CallHistory(path, { now: () => now });
    history.append({ at: 1_000, tool: "get_node", ms: 10 });
    history.append({ at: 1_001, tool: "get_node", ms: 30 });
    expect(history.windows(0).session[0].calls).toBe(2);
    rmSync(path);
    // The dashboard's next poll sees the file gone, even within the same minute.
    now += 1;
    expect(history.windows(0).session).toEqual([]);
    history.append({ at: 2_000, tool: "get_selection", ms: 5 });
    expect(lines(path).map((line) => line.tool)).toEqual(["get_selection"]);
    expect(history.windows(0).session.map((s) => s.tool)).toEqual(["get_selection"]);
  });

  test("a history file deleted between calls is noticed by the next call too", () => {
    const path = join(dir, "history.jsonl");
    const history = new CallHistory(path);
    history.append({ at: 1_000, tool: "get_node", ms: 10 });
    rmSync(path);
    history.append({ at: 2_000, tool: "get_selection", ms: 5 });
    expect(history.summary(0).map((s) => s.tool)).toEqual(["get_selection"]);
  });

  test("a new instance reads the history back, skipping a torn line", () => {
    const path = join(dir, "history.jsonl");
    const first = new CallHistory(path);
    first.append({ at: 1, tool: "get_node", ms: 10 });
    first.append({ at: 2, tool: "get_node", ms: 20 });
    // A crash mid-write leaves half a line without its newline.
    appendFileSync(path, '{"at":3,"tool":"get_no');

    const second = new CallHistory(path);
    expect(second.summary(0)).toMatchObject([{ tool: "get_node", calls: 2, slowestMs: 20 }]);
    second.append({ at: 4, tool: "get_node", ms: 40 });
    // The next entry starts on its own line, so the torn one can't swallow it.
    expect(new CallHistory(path).summary(0)).toMatchObject([
      { tool: "get_node", calls: 3, slowestMs: 40 },
    ]);
  });

  test("skips lines that are not entries", () => {
    const path = join(dir, "history.jsonl");
    writeFileSync(
      path,
      [
        "not json",
        "[]",
        '{"tool":"get_node"}',
        '{"at":"x","tool":"get_node","ms":1}',
        '{"at":1,"tool":"get_node","ms":7}',
        "",
      ].join("\n")
    );
    expect(new CallHistory(path).summary(0)).toMatchObject([
      { tool: "get_node", calls: 1, medianMs: 7 },
    ]);
  });

  test("trims past maxBytes", () => {
    const path = join(dir, "history.jsonl");
    const history = new CallHistory(path, { maxBytes: 2_000, version: "1.0.0" });
    for (let i = 0; i < 100; i++) history.append({ at: i, tool: "get_node", ms: i });
    const size = readFileSync(path).byteLength;
    expect(size).toBeLessThanOrEqual(2_000);
    const kept = lines(path);
    // The newest entries survive, in order; the oldest went.
    expect(kept.at(-1)).toMatchObject({ at: 99 });
    expect(kept[0].at as number).toBeGreaterThan(0);
    expect(kept.map((e) => e.at)).toEqual(kept.map((_, i) => (kept[0].at as number) + i));
    // The memory copy matches the file.
    expect(history.summary(0)[0].calls).toBe(kept.length);
    expect(new CallHistory(path).summary(0)[0].calls).toBe(kept.length);
    // The rewrite went through a temp file that is gone now.
    expect(readdirSync(dir)).toEqual(["history.jsonl"]);
  });

  test("7-day window excludes older", () => {
    const now = 100 * 24 * 3_600_000;
    const history = new CallHistory(join(dir, "history.jsonl"), { now: () => now });
    history.append({ at: now - WEEK_MS - 1, tool: "get_node", ms: 999 });
    history.append({ at: now - WEEK_MS + 1, tool: "get_node", ms: 10 });
    history.append({ at: now - 1_000, tool: "get_selection", ms: 3 });
    expect(history.summary(now - WEEK_MS)).toMatchObject([
      { tool: "get_node", calls: 1, slowestMs: 10 },
      { tool: "get_selection", calls: 1 },
    ]);
    const windows = history.windows(now - 2_000);
    expect(windows.week.map((s) => s.tool)).toEqual(["get_node", "get_selection"]);
    expect(windows.session).toMatchObject([{ tool: "get_selection", calls: 1 }]);
  });

  test("a tool with no finished calls reads zero durations", () => {
    const history = new CallHistory(join(dir, "history.jsonl"));
    history.append({ at: 1, tool: "run_script", ms: 0, duplicate: true });
    expect(history.summary(0)).toEqual([
      {
        tool: "run_script",
        calls: 0,
        errors: { timeout: 0, "not-connected": 0, plugin: 0, validation: 0 },
        medianMs: 0,
        slowestMs: 0,
        duplicates: 1,
        answeredRunning: 0,
        cancelled: 0,
        lost: 0,
      },
    ]);
  });

  test("lost jobs are counted per tool and stored as lost", () => {
    const path = join(dir, "history.jsonl");
    const history = new CallHistory(path);
    history.append({ at: 1, tool: "run_script", ms: 50, errorKind: "not-connected", lost: true });
    history.append({ at: 2, tool: "run_script", ms: 60, errorKind: "not-connected" });
    expect(lines(path)[0].lost).toBe(true);
    expect(lines(path)[1].lost).toBeUndefined();
    expect(history.summary(0)[0]).toMatchObject({ calls: 2, lost: 1 });
    // Read back from disk too.
    expect(new CallHistory(path).summary(0)[0]).toMatchObject({ calls: 2, lost: 1 });
  });

  test("cancelled calls count as calls but stay out of median and slowest", () => {
    const history = new CallHistory(join(dir, "history.jsonl"));
    history.append({ at: 1, tool: "run_script", ms: 100 });
    history.append({ at: 2, tool: "run_script", ms: 300 });
    history.append({ at: 3, tool: "run_script", ms: 90_000, cancelled: true });
    expect(history.summary(0)[0]).toMatchObject({
      calls: 3,
      cancelled: 1,
      medianMs: 200,
      slowestMs: 300,
    });
  });

  test("a failing write never throws and keeps its first error", () => {
    // A regular file where the folder should be: every write fails.
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "");
    const history = new CallHistory(join(blocker, "history.jsonl"));
    expect(() => history.append({ at: 1, tool: "get_node", ms: 1 })).not.toThrow();
    const first = history.lastError;
    expect(first).toContain(join(blocker, "history.jsonl"));
    expect(() => history.append({ at: 2, tool: "get_node", ms: 2 })).not.toThrow();
    expect(history.lastError).toBe(first);
    // The session still counts what it could not save.
    expect(history.summary(0)[0].calls).toBe(2);
  });

  test("the error clears after the next successful write", () => {
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "");
    const history = new CallHistory(join(blocker, "history.jsonl"));
    history.append({ at: 1, tool: "get_node", ms: 1 });
    expect(history.lastError).toBeString();
    // The folder can be made now: the next write lands and the error is gone.
    rmSync(blocker);
    history.append({ at: 2, tool: "get_node", ms: 2 });
    expect(history.lastError).toBeUndefined();
    expect(readFileSync(join(blocker, "history.jsonl"), "utf8")).toContain('"at":2');
  });

  // Linux and macOS say ENOTDIR where Windows says ENOENT; both mean there is no history yet.
  test("a file standing in for the folder reads as no history, not as unreadable", () => {
    const history = new CallHistory(join(dir, "history.jsonl"), {
      readFile: () => {
        throw Object.assign(new Error("ENOTDIR: not a directory"), { code: "ENOTDIR" });
      },
    });
    history.append({ at: 1, tool: "get_node", ms: 1 });
    expect(history.lastError).toBeUndefined();
  });

  test("a failed trim is retried at most once a minute", () => {
    const path = join(dir, "history.jsonl");
    // A folder where the trim's temp file goes: the rewrite fails, plain appends still work.
    const temp = `${path}.${process.pid}.tmp`;
    mkdirSync(temp);
    let clock = 1_000_000;
    const history = new CallHistory(path, { maxBytes: 2_000, now: () => clock });
    for (let i = 0; i < 40; i++) history.append({ at: i, tool: "get_node", ms: i });
    expect(history.lastError).toContain("history.jsonl");
    // Nothing was trimmed on disk: every line is still there.
    expect(lines(path)).toHaveLength(40);
    expect(readFileSync(path).byteLength).toBeGreaterThan(2_000);

    // The block is gone, but a minute has not passed: appends keep landing, no rewrite yet.
    rmSync(temp, { recursive: true });
    clock += 30_000;
    history.append({ at: 40, tool: "get_node", ms: 40 });
    expect(lines(path)).toHaveLength(41);
    expect(readFileSync(path).byteLength).toBeGreaterThan(2_000);

    clock += 31_000;
    history.append({ at: 41, tool: "get_node", ms: 41 });
    // The size counter still knew the real size, so this append trimmed the file.
    expect(readFileSync(path).byteLength).toBeLessThanOrEqual(2_000);
    expect(lines(path).at(-1)).toMatchObject({ at: 41 });
    expect(history.lastError).toBeUndefined();
    expect(new CallHistory(path).summary(0)[0].calls).toBe(history.summary(0)[0].calls);
  });

  test("a read error stays until a load succeeds; a write success doesn't clear it", () => {
    const path = join(dir, "history.jsonl");
    writeFileSync(path, `${JSON.stringify({ at: 5, tool: "old_tool", ms: 9 })}\n`);
    let clock = 1_000_000;
    let failing = true;
    const history = new CallHistory(path, {
      now: () => clock,
      readFile: (p) => {
        if (failing) throw Object.assign(new Error("EACCES: denied"), { code: "EACCES" });
        return readFileSync(p, "utf8");
      },
    });
    history.append({ at: 100, tool: "new_tool", ms: 1 });
    // The write landed, but the history behind it was never read: the warning stays.
    expect(history.lastError).toContain("read the call history");
    history.append({ at: 101, tool: "new_tool", ms: 2 });
    expect(history.lastError).toContain("read the call history");
    expect(history.summary(0).map((s) => s.tool)).toEqual(["new_tool"]);

    // Fixed, but a minute has not passed: not retried yet.
    failing = false;
    clock += 30_000;
    expect(history.summary(0).map((s) => s.tool)).toEqual(["new_tool"]);
    expect(history.lastError).toContain("read the call history");

    // A minute on, the next read loads the file: old calls appear, none doubled.
    clock += 31_000;
    expect(history.lastError).toBeDefined();
    const stats = history.summary(0);
    expect(stats.map((s) => [s.tool, s.calls])).toEqual([
      ["new_tool", 2],
      ["old_tool", 1],
    ]);
    expect(history.lastError).toBeUndefined();
  });

  test("windows are cached until something changes or the minute turns", () => {
    let clock = 10 * 60_000;
    const history = new CallHistory(join(dir, "history.jsonl"), { now: () => clock });
    history.append({ at: clock, tool: "get_node", ms: 1 });
    const spy = spyOn(history, "summary");
    const first = history.windows(0);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(history.windows(0)).toEqual(first);
    expect(spy).toHaveBeenCalledTimes(2);
    // A new call changes the answer.
    history.append({ at: clock, tool: "get_node", ms: 2 });
    expect(history.windows(0).session[0].calls).toBe(2);
    expect(spy).toHaveBeenCalledTimes(4);
    // So does the minute turning: the 7-day edge moved.
    clock += 60_000;
    history.windows(0);
    expect(spy).toHaveBeenCalledTimes(6);
  });

  test("windows says where a short week starts", () => {
    const now = 100 * 24 * 3_600_000;
    const history = new CallHistory(join(dir, "history.jsonl"), { now: () => now });
    expect(history.windows(0).weekSince).toBeUndefined();
    history.append({ at: now - 2 * 3_600_000, tool: "get_node", ms: 1 });
    history.append({ at: now - 3_600_000, tool: "get_node", ms: 1 });
    // The oldest kept call is two hours old: the week view is really "since then".
    expect(history.windows(0).weekSince).toBe(now - 2 * 3_600_000);
    history.append({ at: now - WEEK_MS - 5, tool: "get_node", ms: 1 });
    expect(history.windows(0).weekSince).toBeUndefined();
  });

  test("tool names are capped at 64 characters; a non-string tool is unknown", () => {
    const path = join(dir, "history.jsonl");
    const history = new CallHistory(path);
    history.append({ at: 1, tool: "x".repeat(10_000), ms: 1 });
    history.append({ at: 2, tool: 42 as unknown as string, ms: 1 });
    history.append({ at: 3, tool: "", ms: 1 });
    expect(lines(path).map((e) => e.tool)).toEqual(["x".repeat(64), "unknown", "unknown"]);
  });

  test("the default path is per relay port", () => {
    const home = join(dir, "home");
    expect(defaultHistoryPath(1994, home)).toBe(join(home, ".figma-design-relay", "history.jsonl"));
    expect(defaultHistoryPath(1999, home)).toBe(
      join(home, ".figma-design-relay", "history-dev-1999.jsonl")
    );
    // Nothing is created until the first write.
    expect(existsSync(home)).toBe(false);
  });
});

describe("classifyError", () => {
  test("classifies each kind", () => {
    // timeout: the bridge's own words, and the job ceilings.
    expect(classifyError(timeoutMessage("get_node", "req-1"))).toBe("timeout");
    expect(classifyError(timeoutMessage("run_script", "req-1"))).toBe("timeout");
    expect(classifyError(CANCEL_BUSY_MESSAGE)).toBe("timeout");
    expect(
      classifyError(
        "exceeded 15 minutes. Figma may still be running it; inspect the file before re-running."
      )
    ).toBe("timeout");
    expect(
      classifyError("Waited in the queue for 60 minutes and never started. Nothing was changed.")
    ).toBe("timeout");

    // not-connected: no plugin, a closed socket, a file that isn't open.
    expect(classifyError("No plugin connected. Open a Figma file and run the relay plugin.")).toBe(
      "not-connected"
    );
    expect(
      classifyError('No plugin connected for fileKey "abc". No files are currently connected.')
    ).toBe("not-connected");
    expect(classifyError("Plugin not connected")).toBe("not-connected");
    expect(classifyError("Plugin disconnected: Brand (relay-1)")).toBe("not-connected");
    expect(
      classifyError(
        "Plugin disconnected: Brand (relay-1) (job req-1; call get_job: it may still finish if the plugin reconnects)"
      )
    ).toBe("not-connected");
    expect(classifyError("Plugin connection error (Brand): read ECONNRESET")).toBe("not-connected");
    expect(classifyError(matchFile([], "relay-gone").error!)).toBe("not-connected");
    expect(classifyError("Bridge closed")).toBe("not-connected");

    // validation: /rpc schema refusals and refusals that name a missing or invalid input.
    for (const [tool, nodeIds, params] of [
      ["set_solid_fill", ["1:2"], { color: 5 }],
      ["set_solid_fill", [], {}],
      ["run_script", undefined, { code: "" }],
      ["create_frame", undefined, { width: "x" }],
      ["get_screenshot", ["1:2"], { format: "BMP" }],
    ] as const) {
      const { error } = validateRpc(tool, nodeIds as string[] | undefined, params);
      expect(error).toBeString();
      expect(classifyError(error!)).toBe("validation");
    }
    expect(classifyError("set_node_properties requires nodeId or nodeIds.")).toBe("validation");
    expect(classifyError("run_script requires a `code` string parameter.")).toBe("validation");
    expect(classifyError("effects[0].radius must be a number")).toBe("validation");
    expect(classifyError("Invalid hex color: #zz")).toBe("validation");
    expect(classifyError("delete_nodes requires confirm: true")).toBe("validation");
    expect(
      classifyError(
        'requestKey "k" was already used for job req-1 with different parameters. Use a new requestKey for a different call, or call get_job with jobId req-1.'
      )
    ).toBe("validation");
    expect(
      classifyError(
        'Multiple files connected. Specify a fileKey to choose which file to query. Connected files: "A" (fileKey: a), "B" (fileKey: b). Use the list_files tool to see all connected files.'
      )
    ).toBe("validation");

    // plugin: everything else, including an editor that can't run the tool.
    expect(classifyError("Node not found: 1:2")).toBe("plugin");
    expect(classifyError("font not found")).toBe("plugin");
    expect(classifyError("TypeError: x is not a function")).toBe("plugin");
    expect(
      classifyError(
        "create_frame requires a Figma Design file, but the plugin is currently in FigJam. Open a design file."
      )
    ).toBe("plugin");
  });
});

describe("rpcToolLabel", () => {
  test("names a known tool, and nothing else", () => {
    expect(rpcToolLabel("create_frame")).toBe("create_frame");
    expect(rpcToolLabel("x".repeat(10_000))).toBe("unknown");
    expect(rpcToolLabel(42)).toBe("unknown");
    expect(rpcToolLabel(undefined)).toBe("unknown");
    expect(rpcToolLabel("toString")).toBe("unknown");
    expect(rpcToolLabel("__proto__")).toBe("unknown");
  });
});
