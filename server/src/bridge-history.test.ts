import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CallHistory } from "./history.js";
import { ABSOLUTE_CEILING_MS, HARD_CEILING_MS, WAIT_LIMIT_MS } from "./jobs.js";
import { tempDir } from "./testing/harness.js";
import { onCancel, RUN_1, useRelay } from "./testing/live.js";

const dir = tempDir();
let count = 0;
let path: string;
const relay = useRelay(() => {
  path = dir.file(`history-${count++}.jsonl`);
  return { history: new CallHistory(path, { version: "0.0.0-test" }) };
});
const stored = (): any[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
/** How each recorded call ended. */
const kinds = () => stored().map((e) => e.errorKind ?? (e.running ? "running" : "ok"));
const summary = () => relay.leader.getHistory()!.summary(0);

test("a quick call is logged once, a plugin's error as the plugin's whatever it says", async () => {
  let answer: object = { data: 1 };
  await relay.plugin(RUN_1, () => answer);
  await relay.read("target");
  for (const error of ["Invalid fill", "Font load timed out", "No plugin connected, it says"]) {
    answer = { error };
    expect((await relay.read("target")).error).toBe(error);
  }
  expect(kinds()).toEqual(["ok", "plugin", "plugin", "plugin"]);
  expect(stored()[0]).toMatchObject({ tool: "get_node", version: "0.0.0-test" });
  const totals = { calls: 4, errors: { plugin: 3 }, duplicates: 0, answeredRunning: 0 };
  expect(summary()).toMatchObject([{ tool: "get_node", ...totals }]);
});

test("the relay's own errors carry their kind", async () => {
  await relay.read("target");
  await relay.plugin("fileKey=a");
  await relay.plugin("fileKey=b");
  await relay.read();
  await relay.read("relay-gone");
  const slow = relay.read("a");
  relay.clock.pass(180_000);
  await slow;
  const cut = relay.read("a");
  relay.bridge.close();
  expect((await cut).error).toContain("Bridge closed");
  expect(kinds()).toEqual([
    "not-connected",
    "validation",
    "not-connected",
    "timeout",
    "not-connected",
  ]);
});

test("a job answered running is counted apart, then by its real outcome and length", async () => {
  const at = Date.now();
  const { target, id } = await relay.running();
  const call = { at, tool: "run_script", version: "0.0.0-test" };
  expect(stored()).toEqual([{ ...call, ms: WAIT_LIMIT_MS, running: true }]);
  expect(summary()[0]).toMatchObject({ calls: 0, answeredRunning: 1 });
  relay.clock.pass(400_000 - WAIT_LIMIT_MS);
  await target.reply(id, { error: "Error: image fetch timed out" });
  expect(stored()[1]).toEqual({ ...call, ms: 400_000, errorKind: "plugin" });
  const totals = { calls: 1, errors: { plugin: 1 }, medianMs: 400_000, answeredRunning: 1 };
  expect(summary()[0]).toMatchObject(totals);
});

test("a lost job is recorded once as lost, and still counted when its file is gone", async () => {
  const early = await relay.script();
  await early.target.close();
  const late = await relay.running("fileKey=other");
  await late.target.close();
  expect(kinds()).toEqual(["not-connected", "running", "not-connected"]);
  expect(stored().map(({ lost }) => lost)).toEqual([true, undefined, true]);
  expect(summary()[0]).toMatchObject({ calls: 2, lost: 2 });
  const { files, reliability } = relay.leader.status();
  expect(files).toEqual([]);
  expect(reliability.jobs).toEqual({ running: 0, queued: 0, stalled: 0, lost: 2 });
});

test("a job its ceiling ended is one timeout; the relay's own cancel is recorded nowhere", async () => {
  const { target, id } = await relay.running(RUN_1, undefined, onCancel("cancelled"));
  relay.clock.pass(HARD_CEILING_MS);
  await target.id("cancel_job");
  await target.reply(id, { data: "late" });
  relay.clock.pass(ABSOLUTE_CEILING_MS);
  expect(kinds()).toEqual(["running", "timeout"]);
  const tools = relay.bridge
    .getActivity()
    .recent()
    .map(({ tool }) => tool);
  expect(tools).not.toContain("cancel_job");
});

test("a repeated requestKey is a duplicate, not a call; a clash is a validation error", async () => {
  await relay.plugin(RUN_1, () => ({ data: 1 }));
  for (const code of ["1", "1", "2"]) await relay.run({ code, requestKey: "k" });
  expect(kinds()).toEqual(["ok", "ok", "validation"]);
  expect(stored().map(({ duplicate }) => duplicate)).toEqual([undefined, true, undefined]);
  expect(summary()[0]).toMatchObject({ calls: 2, duplicates: 1, errors: { validation: 1 } });
});

test("a refused /rpc call is logged under a known tool's name, or unknown", async () => {
  const bad = { tool: "create_frame", params: { width: "x" } };
  expect((await relay.post("/rpc", bad)).status).toBe(400);
  expect(stored()).toMatchObject([{ tool: "create_frame", errorKind: "validation", ms: 0 }]);
  for (const tool of ["x".repeat(10_000), 42, "get_selection"])
    await relay.post("/rpc", { tool, params: {} });
  expect(stored().map(({ tool }) => tool)).toEqual([
    "create_frame",
    "unknown",
    "unknown",
    "get_selection",
  ]);
});
