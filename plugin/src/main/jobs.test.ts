import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { cancelJob, PluginJobs, readProgressMessages, TRACKED_TOOLS } from "./jobs";

describe("TRACKED_TOOLS", () => {
  test("matches the server's JOB_TRACKED_TOOLS", () => {
    const source = readFileSync(new URL("../../../server/src/jobs.ts", import.meta.url), "utf8");
    const block = source.match(/JOB_TRACKED_TOOLS[^=]*=\s*new Set\(\[([\s\S]*?)\]\)/);
    expect(block).not.toBeNull();
    const server = [...block![1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
    expect(server.length).toBeGreaterThan(0);
    expect([...TRACKED_TOOLS].sort()).toEqual(server.sort());
  });
});

describe("readProgressMessages", () => {
  test("an untracked read posts panel progress only", () => {
    expect(readProgressMessages("get_document", "req-1", 40)).toEqual([
      { type: "read-progress", requestId: "req-1", percent: 40 },
    ]);
  });

  test("a tracked request also posts job progress, keyed by jobId", () => {
    expect(readProgressMessages("search_design_system", "req-2", 10)).toEqual([
      { type: "read-progress", requestId: "req-2", percent: 10 },
      { type: "job-progress", jobId: "req-2", progress: { percent: 10 } },
    ]);
  });
});

describe("PluginJobs", () => {
  test("start, cancel, finish lifecycle", () => {
    const jobs = new PluginJobs(() => 42);
    const token = jobs.start("req-1", "run_script");
    expect(token.cancelled).toBe(false);
    expect(jobs.running()).toEqual([
      { requestId: "req-1", type: "run_script", startedAt: 42, queuePosition: 0 },
    ]);
    expect(jobs.cancel("req-1")).toBe("cancelled");
    expect(token.cancelled).toBe(true);
    jobs.finish("req-1", token);
    expect(jobs.running()).toEqual([]);
    expect(jobs.cancel("req-1")).toBe("not-running");
  });

  test("running() carries each job's current place in the queue", () => {
    const jobs = new PluginJobs(() => 7);
    jobs.start("a", "run_script");
    jobs.start("b", "run_script");
    expect(jobs.setQueuePosition("b", 1)).toBe(true);
    expect(jobs.setQueuePosition("untracked", 1)).toBe(false);
    expect(jobs.running().map((j) => [j.requestId, j.queuePosition])).toEqual([
      ["a", 0],
      ["b", 1],
    ]);
    jobs.setQueuePosition("b", 0);
    expect(jobs.running()[1].queuePosition).toBe(0);
  });

  test("cancel of an unknown id is not-running", () => {
    expect(new PluginJobs().cancel("nope")).toBe("not-running");
  });

  test("finish of an unknown id is harmless, and jobs are independent", () => {
    const jobs = new PluginJobs();
    jobs.finish("nope", { cancelled: false });
    const a = jobs.start("a", "run_script");
    const b = jobs.start("b", "render_diagram");
    jobs.cancel("a");
    expect(a.cancelled).toBe(true);
    expect(b.cancelled).toBe(false);
  });
});

describe("cancelJob", () => {
  test("cancels a running script", () => {
    const jobs = new PluginJobs();
    const token = jobs.start("r", "run_script");
    expect(cancelJob(jobs, "r")).toMatchObject({ jobId: "r", outcome: "cancelled" });
    expect(token.cancelled).toBe(true);
  });

  test("a tool that cannot stop says it will finish, and is left running", () => {
    const jobs = new PluginJobs();
    const token = jobs.start("d", "render_diagram");
    const answer = cancelJob(jobs, "d");
    expect(answer.outcome).toBe("cannot-stop");
    expect(answer.message).toBe("This tool can't stop mid-way; it will finish.");
    expect(token.cancelled).toBe(false);
  });

  test("a script that declares its own figma can't be cancelled, and its token is left alone", () => {
    const jobs = new PluginJobs();
    const token = jobs.start("u", "run_script");
    jobs.markUnguarded("u");
    expect(jobs.unguarded("u")).toBe(true);
    expect(jobs.unguarded("other")).toBe(false);
    expect(cancelJob(jobs, "u")).toEqual({
      jobId: "u",
      outcome: "cannot-stop",
      message: "This script declares its own figma, so it can't be cancelled; it will finish.",
    });
    expect(token.cancelled).toBe(false);
  });

  test("an unknown job is not-running; a missing id is refused", () => {
    expect(cancelJob(new PluginJobs(), "x").outcome).toBe("not-running");
    expect(() => cancelJob(new PluginJobs(), undefined)).toThrow("jobId");
  });
});

// A 0.13 relay restarted while a script runs can send a new call under the same request id.
test("a finished call leaves a newer job under the same id alone", () => {
  const jobs = new PluginJobs();
  const first = jobs.start("req-1", "run_script");
  const second = jobs.start("req-1", "run_script");
  jobs.finish("req-1", first);
  expect(jobs.running().map((job) => job.requestId)).toEqual(["req-1"]);
  jobs.finish("req-1", second);
  expect(jobs.running()).toEqual([]);
});
