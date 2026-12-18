import { describe, expect, test } from "bun:test";
import {
  HARD_CEILING_MS,
  JOB_TRACKED_TOOLS,
  JobStore,
  PER_FILE_LIMIT,
  RECENT_RESULT_MS,
  RETENTION_MS,
  STALL_MS,
  WAIT_LIMIT_MS,
  canonicalParamsHash,
  jobPreview,
  resolveWaitLimit,
  type JobRecord,
} from "./jobs.js";

function clock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

let seq = 0;
function input(over: Partial<Omit<JobRecord, "state" | "createdAt">> = {}) {
  seq += 1;
  return {
    jobId: `job-${seq}`,
    tool: "run_script",
    fileKey: "file-a",
    fileName: "A",
    paramsHash: `h${seq}`,
    preview: "code",
    ...over,
  };
}

describe("constants", () => {
  test("values", () => {
    expect(WAIT_LIMIT_MS).toBe(170_000);
    expect(HARD_CEILING_MS).toBe(900_000);
    expect(STALL_MS).toBe(120_000);
    expect(RETENTION_MS).toBe(1_800_000);
    expect(PER_FILE_LIMIT).toBe(100);
    expect([...JOB_TRACKED_TOOLS].sort()).toEqual([
      "import_html_layers",
      "render_diagram",
      "run_script",
      "run_script_fonts",
      "search_design_system",
    ]);
  });
});

describe("resolveWaitLimit", () => {
  const run = (value?: string) => {
    const warnings: string[] = [];
    const limit = resolveWaitLimit(
      value === undefined ? {} : { FIGMA_DESIGN_RELAY_WAIT_MS: value },
      (m) => warnings.push(m)
    );
    return { limit, warnings };
  };

  test("unset keeps the default without a warning", () => {
    expect(run()).toEqual({ limit: 170_000, warnings: [] });
  });

  test("accepts whole numbers from 10000 to 170000", () => {
    expect(run("10000").limit).toBe(10_000);
    expect(run("120000").limit).toBe(120_000);
    expect(run("170000").limit).toBe(170_000);
    expect(run("120000").warnings).toEqual([]);
  });

  test("ignores anything else with one warning", () => {
    for (const bad of ["9999", "170001", "abc", "1.5e5", "12000.5", "-5"]) {
      const { limit, warnings } = run(bad);
      expect(limit).toBe(170_000);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("FIGMA_DESIGN_RELAY_WAIT_MS");
    }
  });
});

describe("JobStore", () => {
  test("create then settle reaches done with the response", () => {
    const store = new JobStore({ now: clock().now });
    const job = store.create(input({ jobId: "j1" }));
    expect(job.state).toBe("running");
    store.settle("j1", { type: "x", requestId: "r", data: 1 });
    const got = store.get("j1")!;
    expect(got.state).toBe("done");
    expect(got.response?.data).toBe(1);
    expect(got.finishedAt).toBeDefined();
  });

  test("error response settles failed", () => {
    const store = new JobStore({ now: clock().now });
    store.create(input({ jobId: "j1" }));
    store.settle("j1", { type: "x", requestId: "r", error: "boom" });
    expect(store.get("j1")!.state).toBe("failed");
    expect(store.get("j1")!.response?.error).toBe("boom");
  });

  test("settle and fail on a finished job are no-ops", () => {
    const store = new JobStore({ now: clock().now });
    store.create(input({ jobId: "j1" }));
    store.settle("j1", { type: "x", requestId: "r", data: 1 });
    store.settle("j1", { type: "x", requestId: "r", error: "late" });
    store.fail("j1", "lost", "gone");
    const got = store.get("j1")!;
    expect(got.state).toBe("done");
    expect(got.response?.error).toBeUndefined();
    expect(got.reason).toBeUndefined();
  });

  test("a lost job accepts a late settle, as done, failed or cancelled", () => {
    const store = new JobStore({ now: clock().now });
    store.create(input({ jobId: "a" }));
    store.create(input({ jobId: "b" }));
    store.create(input({ jobId: "c" }));
    for (const id of ["a", "b", "c"]) store.fail(id, "lost", "gone");
    store.settle("a", { type: "x", requestId: "a", data: 1 });
    store.settle("b", { type: "x", requestId: "b", error: "boom" });
    store.settle("c", { type: "x", requestId: "c", error: "stop" }, { cancelled: "stopped" });
    expect(store.get("a")!.state).toBe("done");
    expect(store.get("b")!.state).toBe("failed");
    expect(store.get("c")!.state).toBe("cancelled");
    expect(store.get("c")!.reason).toBe("stopped");
  });

  test("reattach brings a lost job back to running, and only a lost one", () => {
    const c = clock();
    const store = new JobStore({ now: c.now });
    store.create(input({ jobId: "a" }));
    store.create(input({ jobId: "b" }));
    store.fail("a", "lost", "gone");
    store.settle("b", { type: "x", requestId: "b", data: 1 });
    expect(store.reattach("a")).toBe(true);
    const a = store.get("a")!;
    expect(a.state).toBe("running");
    expect(a.finishedAt).toBeUndefined();
    expect(a.reason).toBeUndefined();
    expect(store.reattach("b")).toBe(false);
    expect(store.reattach("nope")).toBe(false);
    expect(store.get("b")!.state).toBe("done");
  });

  test("a hello counts as a heartbeat: the re-attached job does not read stalled", () => {
    const c = clock();
    const store = new JobStore({ now: c.now });
    store.create(input({ jobId: "a" }));
    c.advance(HARD_CEILING_MS + STALL_MS + 1);
    store.fail("a", "lost", "gone");
    expect(store.reattach("a")).toBe(true);
    const a = store.get("a")!;
    expect(a.state).toBe("running");
    expect(a.lastProgressAt).toBe(c.now());
  });

  test("a job lost while queued comes back queued, and queuePosition 0 starts it", () => {
    const c = clock();
    const store = new JobStore({ now: c.now });
    store.create(input({ jobId: "a" }));
    store.progress("a", { queuePosition: 2 });
    store.fail("a", "lost", "gone");
    store.reattach("a");
    expect(store.get("a")!.state).toBe("queued");
    c.advance(5_000);
    store.progress("a", { queuePosition: 0 });
    expect(store.get("a")!.state).toBe("running");
    expect(store.get("a")!.ranFrom).toBe(c.now());
  });

  test("a job that left the queue during the drop re-attaches running, from the hello's position", () => {
    const c = clock();
    const store = new JobStore({ now: c.now });
    store.create(input({ jobId: "a" }));
    store.progress("a", { queuePosition: 2 });
    store.fail("a", "lost", "gone");
    c.advance(5_000);
    expect(store.reattach("a", 0)).toBe(true);
    const a = store.get("a")!;
    expect(a.state).toBe("running");
    expect(a.ranFrom).toBe(c.now());
  });

  test("a job still queued re-attaches queued, at the hello's position", () => {
    const store = new JobStore({ now: clock().now });
    store.create(input({ jobId: "a" }));
    store.progress("a", { queuePosition: 3 });
    store.fail("a", "lost", "gone");
    expect(store.reattach("a", 1)).toBe(true);
    const a = store.get("a")!;
    expect(a.state).toBe("queued");
    expect(a.progress?.queuePosition).toBe(1);
    expect(a.ranFrom).toBeUndefined();
  });

  test("a running job the hello calls queued is not sent back to the queue", () => {
    const store = new JobStore({ now: clock().now });
    store.create(input({ jobId: "a" }));
    store.fail("a", "lost", "gone");
    store.reattach("a", 0);
    expect(store.get("a")!.state).toBe("running");
    expect(store.get("a")!.ranFrom).toBeUndefined();
  });

  test("a job that starts drops its queue position from its progress", () => {
    const store = new JobStore({ now: clock().now });
    store.create(input({ jobId: "a" }));
    store.progress("a", { queuePosition: 2 });
    store.progress("a", { queuePosition: 0 });
    expect(store.get("a")!.progress).toEqual({});
    store.create(input({ jobId: "b" }));
    store.progress("b", { queuePosition: 1 });
    store.progress("b", { percent: 5 });
    expect(store.get("b")!.progress).toEqual({ percent: 5 });
    store.create(input({ jobId: "c" }));
    store.progress("c", { queuePosition: 0, done: 1 });
    expect(store.get("c")!.progress).toEqual({ done: 1 });
  });

  test("progress with done or percent on a queued job marks it started", () => {
    const c = clock();
    const store = new JobStore({ now: c.now });
    store.create(input({ jobId: "a" }));
    store.create(input({ jobId: "b" }));
    store.progress("a", { queuePosition: 1 });
    store.progress("b", { queuePosition: 1 });
    c.advance(5_000);
    store.progress("a", { percent: 10 });
    store.progress("b", { done: 3 });
    for (const id of ["a", "b"]) {
      expect(store.get(id)!.state).toBe("running");
      expect(store.get(id)!.ranFrom).toBe(c.now());
    }
  });

  test("requestCancel marks a running job without finishing it", () => {
    const c = clock();
    const store = new JobStore({ now: c.now });
    store.create(input({ jobId: "j1" }));
    store.requestCancel("j1");
    const got = store.get("j1")!;
    expect(got.state).toBe("running");
    expect(got.cancelRequested).toBe(true);
    expect(typeof got.cancelRequestedAt).toBe("number");
    expect(got.finishedAt).toBeUndefined();
  });

  test("requestCancel leaves a finished job alone", () => {
    const store = new JobStore({ now: clock().now });
    store.create(input({ jobId: "j1" }));
    store.settle("j1", { type: "x", requestId: "r", data: 1 });
    store.requestCancel("j1");
    expect(store.get("j1")!.cancelRequested).toBeUndefined();
  });

  test("settle can end a job as cancelled, or record a note", () => {
    const store = new JobStore({ now: clock().now });
    store.create(input({ jobId: "j1" }));
    store.create(input({ jobId: "j2" }));
    store.settle("j1", { type: "x", requestId: "r", error: "stopped" }, { cancelled: "why" });
    store.settle("j2", { type: "x", requestId: "r", data: 1 }, { note: "a note" });
    expect(store.get("j1")).toMatchObject({ state: "cancelled", reason: "why" });
    expect(store.get("j1")!.finishedAt).toBeDefined();
    expect(store.get("j2")).toMatchObject({ state: "done", note: "a note" });
  });

  test("fail records state and reason", () => {
    const store = new JobStore({ now: clock().now });
    store.create(input({ jobId: "j1" }));
    store.fail("j1", "cancelled", "user stopped it");
    expect(store.get("j1")!.state).toBe("cancelled");
    expect(store.get("j1")!.reason).toBe("user stopped it");
    expect(store.get("j1")!.finishedAt).toBeDefined();
  });

  test("stalled after 120 s without progress", () => {
    const c = clock();
    const store = new JobStore({ now: c.now });
    store.create(input({ jobId: "j1" }));
    c.advance(STALL_MS - 1);
    expect(store.get("j1")!.state).toBe("running");
    c.advance(1);
    expect(store.get("j1")!.state).toBe("stalled");
  });

  test("progress clears stalled", () => {
    const c = clock();
    const store = new JobStore({ now: c.now });
    store.create(input({ jobId: "j1" }));
    c.advance(STALL_MS + 5);
    expect(store.get("j1")!.state).toBe("stalled");
    store.progress("j1", { done: 1, total: 4 });
    const got = store.get("j1")!;
    expect(got.state).toBe("running");
    expect(got.progress).toEqual({ done: 1, total: 4 });
    expect(got.lastProgressAt).toBe(c.now());
  });

  test("queuePosition above 0 reads queued and never stalls; 0 returns to running", () => {
    const c = clock();
    const store = new JobStore({ now: c.now });
    store.create(input({ jobId: "j1" }));
    store.progress("j1", { queuePosition: 3 });
    expect(store.get("j1")!.state).toBe("queued");
    expect(store.get("j1")!.progress).toEqual({ queuePosition: 3 });
    c.advance(STALL_MS * 3);
    expect(store.get("j1")!.state).toBe("queued");
    store.progress("j1", { queuePosition: 0 });
    expect(store.get("j1")!.state).toBe("running");
    expect(store.get("j1")!.lastProgressAt).toBe(c.now());
  });

  test("ranFrom is set when a queued job starts, not for one that never queued", () => {
    const c = clock();
    const store = new JobStore({ now: c.now });
    store.create(input({ jobId: "j1" }));
    store.progress("j1", { queuePosition: 0 });
    expect(store.get("j1")!.ranFrom).toBeUndefined();
    store.create(input({ jobId: "j2" }));
    store.progress("j2", { queuePosition: 2 });
    c.advance(5_000);
    store.progress("j2", { queuePosition: 0 });
    expect(store.get("j2")!.ranFrom).toBe(c.now());
  });

  test("a queued job can settle as cancelled", () => {
    const store = new JobStore({ now: clock().now });
    store.create(input({ jobId: "j1" }));
    store.progress("j1", { queuePosition: 1 });
    store.settle("j1", { type: "t", requestId: "j1", error: "Cancelled" }, { cancelled: "x" });
    expect(store.get("j1")!.state).toBe("cancelled");
  });

  test("waitFor resolves on settle", async () => {
    const store = new JobStore({ now: clock().now });
    store.create(input({ jobId: "j1" }));
    const p = store.waitFor("j1", 5_000);
    store.settle("j1", { type: "x", requestId: "r", data: 2 });
    const rec = await p;
    expect(rec.state).toBe("done");
  });

  test("waitFor rejects for an unknown job", async () => {
    await expect(new JobStore().waitFor("nope", 10)).rejects.toThrow("Unknown job nope");
  });

  test("waitFor returns immediately for a finished job", async () => {
    const store = new JobStore({ now: clock().now });
    store.create(input({ jobId: "j1" }));
    store.fail("j1", "lost", "x");
    expect((await store.waitFor("j1", 5_000)).state).toBe("lost");
  });

  test("waitFor returns the running record at its deadline", async () => {
    const store = new JobStore({ now: clock().now });
    store.create(input({ jobId: "j1" }));
    const rec = await store.waitFor("j1", 20);
    expect(rec.state).toBe("running");
  });

  test("sweep expires after 30 min and keeps an expired tombstone with finishedAt", () => {
    const c = clock();
    const store = new JobStore({ now: c.now });
    store.create(input({ jobId: "j1", preview: "pv" }));
    store.settle("j1", { type: "x", requestId: "r", data: 1 });
    const finishedAt = store.get("j1")!.finishedAt;
    c.advance(RETENTION_MS - 1);
    store.sweep();
    expect(store.get("j1")!.state).toBe("done");
    c.advance(1);
    store.sweep();
    const t = store.get("j1")!;
    expect(t.state).toBe("expired");
    expect(t.finishedAt).toBe(finishedAt);
    expect(t.response).toBeUndefined();
    expect(t.preview).toBe("pv");
    expect(t.tool).toBe("run_script");
    expect(t.fileKey).toBe("file-a");
  });

  test("sweep leaves running jobs alone", () => {
    const c = clock();
    const store = new JobStore({ now: c.now });
    store.create(input({ jobId: "j1" }));
    c.advance(RETENTION_MS * 2);
    store.sweep();
    expect(store.get("j1")!.state).not.toBe("expired");
  });

  /** Past the window a just-finished result is kept for, so the limit may take it. */
  const pastRecent = RECENT_RESULT_MS + 1;

  test("keeps only the last 100 per file", () => {
    const c = clock();
    const store = new JobStore({ now: c.now });
    for (let i = 0; i < 105; i++) {
      store.create(input({ jobId: `a${i}` }));
      store.settle(`a${i}`, { type: "x", requestId: "r", data: i });
      c.advance(1);
    }
    store.create(input({ jobId: "other", fileKey: "file-b" }));
    c.advance(pastRecent);
    store.sweep();
    expect(store.list("file-a")).toHaveLength(PER_FILE_LIMIT);
    expect(store.get("a0")).toBeUndefined();
    expect(store.get("a4")).toBeUndefined();
    expect(store.get("a5")).toBeDefined();
    expect(store.get("other")).toBeDefined();
  });

  test("a running job is never evicted by the per-file limit", () => {
    const c = clock();
    const store = new JobStore({ now: c.now, perFileLimit: 3 });
    store.create(input({ jobId: "slow" }));
    for (let i = 0; i < 6; i++) {
      store.create(input({ jobId: `q${i}` }));
      store.settle(`q${i}`, { type: "x", requestId: "r", data: i });
    }
    c.advance(pastRecent);
    store.sweep();
    expect(store.get("slow")?.state).toBe("stalled"); // still running, quiet for 10 minutes
    // The limit counts finished jobs only: the running one comes on top.
    expect(store.list("file-a")).toHaveLength(4);
    // All unfinished: the file may exceed the limit.
    const all = new JobStore({ now: clock().now, perFileLimit: 2 });
    for (let i = 0; i < 4; i++) all.create(input({ jobId: `r${i}` }));
    expect(all.list("file-a")).toHaveLength(4);
  });

  // Jobs created while others ran settle later: the sweep trims the file back to the limit.
  test("the sweep enforces the per-file limit on jobs that finished after their file filled", () => {
    const c = clock();
    const store = new JobStore({ now: c.now, perFileLimit: 2 });
    for (let i = 0; i < 4; i++) store.create(input({ jobId: `r${i}` }));
    store.create(input({ jobId: "still" }));
    for (let i = 0; i < 4; i++) store.settle(`r${i}`, { type: "x", requestId: "r", data: i });
    c.advance(pastRecent);
    store.sweep();
    expect(store.list("file-a")).toHaveLength(3);
    expect(store.get("still")?.state).toBe("stalled"); // still running, quiet for 10 minutes
    expect(store.get("r3")).toBeDefined();
    expect(store.get("r0")).toBeUndefined();
  });

  // Running jobs never use up the quota: a keyed edit that settles beside them keeps its record,
  // so a retry with its key finds it instead of running the edit again.
  test("a keyed job that finishes among running jobs survives the sweep", () => {
    const c = clock();
    const store = new JobStore({ now: c.now, perFileLimit: 3 });
    for (let i = 0; i < 3; i++) store.create(input({ jobId: `busy${i}` }));
    store.create(input({ jobId: "edit", requestKey: "k" }));
    store.settle("edit", { type: "x", requestId: "r", data: 1 });
    store.create(input({ jobId: "next" }));
    c.advance(pastRecent);
    store.sweep();
    expect(store.get("edit")?.state).toBe("done");
    expect(store.findByKey("file-a", "k")?.jobId).toBe("edit");
  });

  // A job that only started can't push out a finished keyed edit, and one that just finished
  // keeps its result for get_job a while, even in a full file; then the unkeyed go first.
  test("a just-finished job keeps its result a while, and never pushes out a keyed one", () => {
    const c = clock();
    const store = new JobStore({ now: c.now, perFileLimit: 2 });
    for (const id of ["k1", "k2"]) {
      store.create(input({ jobId: id, requestKey: id }));
      store.settle(id, { type: "x", requestId: "r", data: 1 });
    }
    c.advance(pastRecent);
    store.create(input({ jobId: "plain" }));
    expect(store.get("k1")).toBeDefined();
    store.settle("plain", { type: "x", requestId: "r", data: 1 });
    store.sweep();
    expect(store.get("plain")?.state).toBe("done");
    expect(store.get("k1")).toBeDefined();
    expect(store.get("k2")).toBeDefined();
    c.advance(pastRecent);
    store.sweep();
    expect(store.get("plain")).toBeUndefined();
    expect(store.get("k1")).toBeDefined();
    expect(store.get("k2")).toBeDefined();
  });

  test("eviction takes jobs without a requestKey before keyed ones", () => {
    const c = clock();
    const store = new JobStore({ now: c.now, perFileLimit: 3 });
    const done = (id: string, requestKey?: string) => {
      store.create(input({ jobId: id, ...(requestKey ? { requestKey } : {}) }));
      store.settle(id, { type: "x", requestId: "r", data: 1 });
      c.advance(1);
    };
    done("keyed-old", "k1");
    done("plain-1");
    done("plain-2");
    done("plain-3");
    c.advance(pastRecent);
    store.sweep();
    expect(store.get("keyed-old")).toBeDefined();
    expect(store.get("plain-1")).toBeUndefined();
    done("plain-4");
    c.advance(pastRecent);
    store.sweep();
    expect(store.get("keyed-old")).toBeDefined();
    expect(store.get("plain-2")).toBeUndefined();
  });

  test("findByKey matches file and key only", () => {
    const store = new JobStore({ now: clock().now });
    store.create(input({ jobId: "j1", requestKey: "k" }));
    store.create(input({ jobId: "j2", requestKey: "k", fileKey: "file-b" }));
    expect(store.findByKey("file-a", "k")?.jobId).toBe("j1");
    expect(store.findByKey("file-b", "k")?.jobId).toBe("j2");
    expect(store.findByKey("file-a", "other")).toBeUndefined();
    expect(store.findByKey("file-c", "k")).toBeUndefined();
  });

  test("findByKey returns the newest job for a key", () => {
    const store = new JobStore({ now: clock().now });
    store.create(input({ jobId: "old", requestKey: "k" }));
    store.create(input({ jobId: "new", requestKey: "k" }));
    expect(store.findByKey("file-a", "k")?.jobId).toBe("new");
  });

  test("list returns summaries, filtered by file", () => {
    const store = new JobStore({ now: clock().now });
    store.create(input({ jobId: "j1" }));
    store.create(input({ jobId: "j2", fileKey: "file-b" }));
    expect(
      store
        .list()
        .map((j) => j.jobId)
        .sort()
    ).toEqual(["j1", "j2"]);
    const only = store.list("file-b");
    expect(only).toHaveLength(1);
    expect(Object.keys(only[0]!).sort()).toEqual(
      ["createdAt", "finishedAt", "jobId", "preview", "state", "tool"].filter((k) => k in only[0]!)
    );
    expect(only[0]).not.toHaveProperty("response");
  });

  test("get returns undefined for unknown ids", () => {
    expect(new JobStore().get("nope")).toBeUndefined();
  });

  test("a queue update without waitingBehind clears the job it last waited behind", () => {
    const store = new JobStore({ now: clock().now });
    store.create(input({ jobId: "q1" }));
    store.progress("q1", {
      queuePosition: 2,
      waitingBehind: { jobId: "req-a", tool: "run_script" },
    });
    expect(store.get("q1")!.progress?.note).toBe("Waiting behind job req-a (run_script).");
    // Now behind an untracked call: the plugin names no job.
    store.progress("q1", { queuePosition: 1 });
    const job = store.get("q1")!;
    expect(job.state).toBe("queued");
    expect(job.progress?.queuePosition).toBe(1);
    expect(job.progress?.waitingBehind).toBeUndefined();
    expect(job.progress?.note).toBeUndefined();
  });

  test("a job re-attached in line forgets the blocker it had before the drop", () => {
    const store = new JobStore({ now: clock().now });
    store.create(input({ jobId: "q3" }));
    store.progress("q3", {
      queuePosition: 2,
      waitingBehind: { jobId: "req-old", tool: "run_script" },
    });
    store.fail("q3", "lost", "Plugin disconnected");
    // Back in line, but the hello doesn't say behind what: the old blocker may be long gone.
    expect(store.reattach("q3", 1)).toBe(true);
    const job = store.get("q3")!;
    expect(job.state).toBe("queued");
    expect(job.progress?.queuePosition).toBe(1);
    expect(job.progress?.waitingBehind).toBeUndefined();
    expect(job.progress?.note).toBeUndefined();
    // Same for an older plugin's hello without a position.
    store.progress("q3", { queuePosition: 1, waitingBehind: { jobId: "req-b", tool: "x" } });
    store.fail("q3", "lost", "Plugin disconnected");
    expect(store.reattach("q3")).toBe(true);
    expect(store.get("q3")!.progress?.waitingBehind).toBeUndefined();
  });

  test("a queue update keeps a note the job's own script set", () => {
    const store = new JobStore({ now: clock().now });
    store.create(input({ jobId: "q2" }));
    store.progress("q2", { queuePosition: 1, note: "mine" });
    store.progress("q2", { queuePosition: 1 });
    expect(store.get("q2")!.progress?.note).toBe("mine");
  });
});

describe("jobPreview", () => {
  test("preview is the first 120 characters of code", () => {
    const code = "x".repeat(300);
    expect(jobPreview("run_script", { code })).toBe("x".repeat(120));
  });
  test("other tools use the tool name", () => {
    expect(jobPreview("render_diagram", { code: "abc" })).toBe("render_diagram");
    expect(jobPreview("run_script", {})).toBe("run_script");
  });
});

describe("canonicalParamsHash", () => {
  test("is a 64-character hex SHA-256", () => {
    expect(canonicalParamsHash({ code: "1" })).toMatch(/^[0-9a-f]{64}$/);
  });

  test("ignores key order at every depth", () => {
    const a = canonicalParamsHash({ code: "1", fonts: [{ family: "A", style: "B" }] });
    const b = canonicalParamsHash({ fonts: [{ style: "B", family: "A" }], code: "1" });
    expect(a).toBe(b);
  });

  test("ignores requestKey and undefined values", () => {
    expect(canonicalParamsHash({ code: "1", requestKey: "k" })).toBe(
      canonicalParamsHash({ code: "1", fonts: undefined })
    );
  });

  test("changes with the code, array order and nodeIds", () => {
    const base = canonicalParamsHash({ code: "1" });
    expect(canonicalParamsHash({ code: "2" })).not.toBe(base);
    expect(canonicalParamsHash({ code: "1" }, ["1:1"])).not.toBe(base);
    expect(canonicalParamsHash({ a: [1, 2] })).not.toBe(canonicalParamsHash({ a: [2, 1] }));
  });

  test("handles missing params", () => {
    expect(canonicalParamsHash(undefined)).toBe(canonicalParamsHash({}));
  });
});
