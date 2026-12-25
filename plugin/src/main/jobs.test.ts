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
  test("lists a job from its start to its finish, and spares a newer one under its id", () => {
    const jobs = new PluginJobs();
    const job = jobs.start("req-1", "run_script", Infinity, 42);
    expect(jobs.running()).toEqual([
      { requestId: "req-1", type: "run_script", startedAt: 42, queuePosition: 0 },
    ]);
    // A 0.13 relay restarted while a script runs can send a new call under the same request id.
    const newer = jobs.start("req-1", "run_script");
    jobs.finish(job);
    expect(jobs.get("req-1")).toBe(newer);
    jobs.finish(newer);
    expect(jobs.running()).toEqual([]);
  });

  test("a released job lets go, stays listed as released, and is named to the ones beside it", () => {
    const jobs = new PluginJobs();
    const [a, b] = ["a", "b"].map((id) => jobs.start(id, "run_script"));
    let lets = 0;
    a.onRelease = () => {
      lets++;
      throw new Error("cleanup is best effort");
    };
    expect(jobs.releasedBeside(b)).toEqual([]);
    jobs.release("a");
    jobs.release("gone");
    expect(lets).toBe(1);
    expect(jobs.running().map((job) => "released" in job)).toEqual([true, false]);
    expect(jobs.releasedBeside(b)).toEqual(["a"]);
    expect(jobs.releasedBeside(a)).toEqual([]);
    jobs.finish(a);
    expect(jobs.releasedBeside(b)).toEqual([]);
  });
});

test("cancelJob flips a script's token, and says why it can't for the rest", () => {
  const jobs = new PluginJobs();
  const cancel = (type: string, unguarded?: true) => {
    const job = Object.assign(jobs.start("r", type), { unguarded });
    const { jobId, outcome, message } = cancelJob(jobs, "r");
    return [jobId, outcome, job.cancelled, message];
  };
  expect(cancel("run_script").slice(0, 3)).toEqual(["r", "cancelled", true]);
  expect(cancel("run_script_fonts").slice(0, 3)).toEqual(["r", "cancelled", true]);
  expect(cancel("render_diagram")).toEqual([
    "r",
    "cannot-stop",
    false,
    "This tool can't stop mid-way; it will finish.",
  ]);
  expect(cancel("run_script", true)).toEqual([
    "r",
    "cannot-stop",
    false,
    "This script declares its own figma, so it can't be cancelled; it will finish.",
  ]);
  expect(cancelJob(jobs, "x").outcome).toBe("not-running");
  expect(() => cancelJob(jobs, undefined)).toThrow("jobId");
});
