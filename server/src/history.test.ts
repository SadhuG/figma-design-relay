import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { matchFile } from "./connections.js";
import { CallHistory, classifyError, defaultHistoryPath, WEEK_MS } from "./history.js";
import type { ErrorKind, HistoryInput } from "./history.js";
import { CANCEL_BUSY_MESSAGE, timeoutMessage } from "./job-messages.js";
import { rpcToolLabel, validateRpc } from "./schema.js";
import { tempDir } from "./testing/harness.js";

const temp = tempDir();
let dir: string;
let path: string;
let now: number;
beforeEach(() => {
  dir = join(temp.path, String(readdirSync(temp.path).length));
  path = join(dir, "history.jsonl");
  now = 100 * WEEK_MS;
});

type Options = ConstructorParameters<typeof CallHistory>[1];
const open = (options: Options = {}, at = path) =>
  new CallHistory(at, { now: () => now, ...options });
const call = (at: number, tool = "get_node", ms = 1, more: Partial<HistoryInput> = {}) => ({
  ...{ at, tool, ms, ...more },
});
/** The file's lines, parsed. */
const lines = (): any[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .flatMap((line) => (line ? [JSON.parse(line)] : []));
/** Each tool with its count of calls. */
const calls = (history: CallHistory) => history.summary(0).map(({ tool, calls }) => [tool, calls]);
const size = () => readFileSync(path).byteLength;

const NONE = {
  ...{ calls: 0, medianMs: 0, slowestMs: 0, duplicates: 0, answeredRunning: 0 },
  ...{
    cancelled: 0,
    lost: 0,
    errors: { timeout: 0, "not-connected": 0, plugin: 0, validation: 0 },
  },
};

describe("the reliability table", () => {
  test("counts each tool's calls, errors and durations, busiest first, and reads back the same", () => {
    const history = open({ version: "9.9.9" });
    for (const entry of [
      call(1_000, "get_node", 10),
      call(1_001, "get_node", 30),
      call(1_002, "get_node", 20, { errorKind: "plugin" }),
      call(1_003, "get_node", 5, { errorKind: "not-connected", lost: true }),
      // Repeats and calls answered running are counted apart, and cancelled ones aren't timed.
      call(1_004, "get_node", 0, { duplicate: true }),
      call(1_005, "run_script", 170_000, { running: true }),
      call(1_005, "run_script", 400_000),
      call(1_006, "run_script", 900, { cancelled: true }),
      call(1_007, "whoami", 0, { duplicate: true }),
    ]) {
      history.append(entry);
    }
    // The folder is made on the first write; every line carries the relay's version.
    expect(lines()).toHaveLength(9);
    expect(lines()[0]).toEqual({ at: 1_000, tool: "get_node", ms: 10, version: "9.9.9" });
    const errors = { ...NONE.errors, plugin: 1, "not-connected": 1 };
    const node = { calls: 4, medianMs: 15, slowestMs: 30, duplicates: 1, lost: 1, errors };
    const script = { calls: 2, medianMs: 400_000, slowestMs: 400_000 };
    for (const read of [history, open()]) {
      expect(read.summary(0)).toEqual([
        { ...NONE, tool: "get_node", ...node },
        { ...NONE, tool: "run_script", ...script, answeredRunning: 1, cancelled: 1 },
        { ...NONE, tool: "whoami", duplicates: 1 },
      ]);
      expect(read.lastError).toBeUndefined();
    }
  });

  test("shows this session and the last 7 days, or since when a shorter history starts", () => {
    const history = open();
    expect(history.windows(0)).toEqual({ session: [], week: [] });
    history.append(call(now - WEEK_MS + 1, "get_node", 10));
    history.append(call(now - 1_000, "get_selection", 3));
    const { session, week, weekSince } = history.windows(now - 2_000);
    expect(session.map(({ tool }) => tool)).toEqual(["get_selection"]);
    expect(week.map(({ tool }) => tool)).toEqual(["get_node", "get_selection"]);
    expect(weekSince).toBe(now - WEEK_MS + 1);
    history.append(call(now - WEEK_MS - 1, "get_node", 999));
    expect(history.windows(0).weekSince).toBeUndefined();
    expect(history.windows(0).week[0]).toMatchObject({ tool: "get_node", calls: 1, slowestMs: 10 });
  });

  test("is worked out again only for a new call or a new minute", () => {
    const history = open();
    history.append(call(now));
    const summary = spyOn(history, "summary");
    const worked = () => (history.windows(0), summary.mock.calls.length / 2);
    expect([worked(), worked()]).toEqual([1, 1]);
    history.append(call(now));
    expect([history.windows(0).session[0].calls, worked()]).toEqual([2, 2]);
    now += 60_000;
    expect(worked()).toBe(3);
  });
});

describe("the file", () => {
  test("is one per relay port, and made by the first write", () => {
    const folder = join(dir, ".figma-design-relay");
    expect(defaultHistoryPath(1994, dir)).toBe(join(folder, "history.jsonl"));
    expect(defaultHistoryPath(1999, dir)).toBe(join(folder, "history-dev-1999.jsonl"));
    open().summary(0);
    expect(existsSync(dir)).toBe(false);
  });

  test("may hold torn and foreign lines, which are skipped", () => {
    mkdirSync(dir);
    const foreign = ["not json", "[]", '{"tool":"a"}', '{"at":"x","tool":"a","ms":1}'];
    writeFileSync(path, [...foreign, '{"at":1,"tool":"get_node","ms":7}', ""].join("\n"));
    // A crash mid-write leaves half a line; the next entry must not join it.
    appendFileSync(path, '{"at":3,"tool":"get_no');
    const history = open();
    expect(calls(history)).toEqual([["get_node", 1]]);
    history.append(call(4));
    expect(calls(open())).toEqual([["get_node", 2]]);
  });

  test("starts over when someone deletes it, by the next look or the next call", () => {
    const history = open();
    history.append(call(1_000));
    expect(history.windows(0).session).toHaveLength(1);
    rmSync(path);
    now += 1;
    expect(history.windows(0).session).toEqual([]);
    history.append(call(2_000, "get_selection"));
    rmSync(path);
    history.append(call(3_000, "whoami"));
    expect(calls(history)).toEqual([["whoami", 1]]);
    expect(lines()).toHaveLength(1);
  });

  test("keeps its newest half past its limit, rewritten through a temporary file", () => {
    const history = open({ maxBytes: 2_000, version: "1.0.0" });
    for (let i = 0; i < 100; i++) history.append(call(i));
    expect(size()).toBeLessThanOrEqual(2_000);
    const kept = lines().map(({ at }) => at);
    expect(kept.length).toBeGreaterThan(10);
    expect(kept).toEqual(kept.map((_, i) => 100 - kept.length + i));
    for (const read of [history, open()]) expect(calls(read)).toEqual([["get_node", kept.length]]);
    expect(readdirSync(dir)).toEqual(["history.jsonl"]);
  });

  test("names a tool in at most 64 characters, or unknown", () => {
    const history = open();
    for (const tool of ["x".repeat(10_000), 42, ""]) history.append(call(1, tool as string));
    expect(lines().map(({ tool }) => tool)).toEqual(["x".repeat(64), "unknown", "unknown"]);
  });
});

describe("when the file can't be used", () => {
  test("a failed write never reaches the call; its first error stays until one lands", () => {
    // A regular file where the folder should be.
    writeFileSync(dir, "");
    const history = open();
    history.append(call(1));
    const first = history.lastError;
    expect(first).toContain(path);
    history.append(call(2));
    expect(history.lastError).toBe(first);
    expect(calls(history)).toEqual([["get_node", 2]]);
    rmSync(dir);
    history.append(call(3));
    expect(history.lastError).toBeUndefined();
    expect(lines().map(({ at }) => at)).toEqual([3]);
  });

  // Linux and macOS say ENOTDIR where Windows says ENOENT.
  test("a file standing in for the folder reads as no history yet", () => {
    const readFile = () => {
      throw Object.assign(new Error("ENOTDIR: not a directory"), { code: "ENOTDIR" });
    };
    const history = open({ readFile });
    history.append(call(1));
    expect(history.lastError).toBeUndefined();
  });

  test("a failed trim is tried again after a minute; appends keep landing", () => {
    // A folder where the trim's temporary file goes.
    const blocker = `${path}.${process.pid}.tmp`;
    mkdirSync(blocker, { recursive: true });
    const history = open({ maxBytes: 2_000 });
    for (let i = 0; i < 40; i++) history.append(call(i));
    expect(history.lastError).toContain("history.jsonl");
    rmSync(blocker, { recursive: true });
    now += 30_000;
    history.append(call(40));
    expect(lines()).toHaveLength(41);
    expect(size()).toBeGreaterThan(2_000);
    now += 31_000;
    history.append(call(41));
    expect(size()).toBeLessThanOrEqual(2_000);
    expect(lines().at(-1).at).toBe(41);
    expect(history.lastError).toBeUndefined();
    expect(calls(open())).toEqual(calls(history));
  });

  test("a failed read stays reported until one succeeds, a minute later at most", () => {
    mkdirSync(dir);
    writeFileSync(path, `${JSON.stringify(call(5, "old_tool"))}\n`);
    let failing = true;
    const readFile = (file: string) => {
      if (failing) throw Object.assign(new Error("EACCES: denied"), { code: "EACCES" });
      return readFileSync(file, "utf8");
    };
    const history = open({ readFile });
    for (const at of [100, 101]) {
      // The write lands, but the history behind it was never read.
      history.append(call(at, "new_tool"));
      expect(history.lastError).toContain("read the call history");
    }
    failing = false;
    now += 30_000;
    expect(calls(history)).toEqual([["new_tool", 2]]);
    expect(history.lastError).toContain("read the call history");
    now += 31_000;
    expect(calls(history)).toEqual([
      ["new_tool", 2],
      ["old_tool", 1],
    ]);
    expect(history.lastError).toBeUndefined();
  });
});

const refusal = (tool: string, ids: string[] | undefined, params: object) =>
  validateRpc(tool, ids, params as Record<string, unknown>).error!;

test.each<[ErrorKind, string[]]>([
  [
    "timeout",
    [
      timeoutMessage("get_node", "req-1"),
      timeoutMessage("run_script", "req-1"),
      CANCEL_BUSY_MESSAGE,
      "exceeded 15 minutes. Figma may still be running it; inspect the file before re-running.",
      "Waited in the queue for 60 minutes and never started. Nothing was changed.",
    ],
  ],
  [
    "not-connected",
    [
      "No plugin connected. Open a Figma file and run the relay plugin.",
      'No plugin connected for fileKey "abc". No files are currently connected.',
      "Plugin not connected",
      "Plugin disconnected: Brand (relay-1)",
      "Plugin disconnected: Brand (relay-1) (job req-1; call get_job: it may still finish)",
      "Plugin connection error (Brand): read ECONNRESET",
      matchFile([], "relay-gone").error!,
      "Bridge closed",
    ],
  ],
  [
    "validation",
    [
      refusal("set_solid_fill", ["1:2"], { color: 5 }),
      refusal("set_solid_fill", [], {}),
      refusal("run_script", undefined, { code: "" }),
      refusal("create_frame", undefined, { width: "x" }),
      refusal("get_screenshot", ["1:2"], { format: "BMP" }),
      "set_node_properties requires nodeId or nodeIds.",
      "run_script requires a `code` string parameter.",
      "effects[0].radius must be a number",
      "Invalid hex color: #zz",
      "delete_nodes requires confirm: true",
      'requestKey "k" was already used for job req-1 with different parameters.',
      "Multiple files connected. Specify a fileKey to choose which file to query.",
    ],
  ],
  [
    "plugin",
    [
      ...["Node not found: 1:2", "font not found", "TypeError: x is not a function"],
      // An editor refusal, though it says "requires".
      "create_frame requires a Figma Design file, but the plugin is currently in FigJam.",
    ],
  ],
])("the relay's %s errors are told by their words", (kind, messages) => {
  for (const message of messages) expect(classifyError(message), message).toBe(kind);
});

test("a call is labelled with a known tool's name, and nothing else", () => {
  expect(rpcToolLabel("create_frame")).toBe("create_frame");
  for (const name of ["x".repeat(10_000), 42, undefined, "toString", "__proto__"]) {
    expect(rpcToolLabel(name)).toBe("unknown");
  }
});
