import { describe, expect, test } from "bun:test";
import { cancelJob, PluginJobs } from "./jobs";

describe("PluginJobs", () => {
  test("start, cancel, finish lifecycle", () => {
    const jobs = new PluginJobs(() => 42);
    const token = jobs.start("req-1", "run_script");
    expect(token.cancelled).toBe(false);
    expect(jobs.running()).toEqual([{ requestId: "req-1", type: "run_script", startedAt: 42 }]);
    expect(jobs.cancel("req-1")).toBe("cancelled");
    expect(token.cancelled).toBe(true);
    jobs.finish("req-1");
    expect(jobs.running()).toEqual([]);
    expect(jobs.cancel("req-1")).toBe("not-running");
  });

  test("cancel of an unknown id is not-running", () => {
    expect(new PluginJobs().cancel("nope")).toBe("not-running");
  });

  test("finish of an unknown id is harmless, and jobs are independent", () => {
    const jobs = new PluginJobs();
    jobs.finish("nope");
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

  test("an unknown job is not-running; a missing id is refused", () => {
    expect(cancelJob(new PluginJobs(), "x").outcome).toBe("not-running");
    expect(() => cancelJob(new PluginJobs(), undefined)).toThrow("jobId");
  });
});
