import { describe, expect, test } from "bun:test";
import {
  HARD_CEILING_MS,
  JOB_TRACKED_TOOLS,
  JobStore,
  PER_FILE_LIMIT,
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

  // A drop hides progress the script may have made, so a job that was reporting when it was
  // lost gets one fresh stall window. The hello itself is not work: its time is kept apart.
  test("a job that was reporting progress gets one fresh window after a drop, not one per drop", () => {
    const c = clock();
    const store = new JobStore({ now: c.now });
    store.create(input({ jobId: "a" }));
    c.advance(HARD_CEILING_MS);
    store.progress("a", { done: 1 });
    const worked = c.now();
    c.advance(STALL_MS - 10_000);
    store.fail("a", "lost", "gone");
    c.advance(60_000);
    expect(store.reattach("a", 0)).toBe(true);
    const back = c.now();
    expect(store.get("a")!.state).toBe("running");
    expect(store.get("a")!.lastProgressAt).toBe(worked);
    expect(store.quietSince("a")).toBe(back);
    // Still nothing reported: the next drop gives no second window.
    c.advance(STALL_MS - 10_000);
    store.fail("a", "lost", "gone");
    c.advance(5_000);
    store.reattach("a", 0);
    expect(store.quietSince("a")).toBe(back);
    c.advance(STALL_MS);
    expect(store.get("a")!.state).toBe("stalled");
    // Real progress starts a new window, and earns one for the next drop.
    store.progress("a", { done: 2 });
    expect(store.quietSince("a")).toBe(c.now());
  });

  test("a job that never reported progress gets nothing from reconnecting", () => {
    const c = clock();
    const store = new JobStore({ now: c.now });
    store.create(input({ jobId: "a" }));
    c.advance(STALL_MS + 1);
    store.fail("a", "lost", "gone");
    store.reattach("a", 0);
    expect(store.get("a")!.lastProgressAt).toBeUndefined();
    expect(store.quietSince("a")).toBeUndefined();
    expect(store.get("a")!.state).toBe("stalled");
    // A hello on a new socket while the job is still live says only its place: not work either.
    store.progress("a", { queuePosition: 0 });
    expect(store.get("a")!.lastProgressAt).toBeUndefined();
    expect(store.get("a")!.state).toBe("stalled");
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

  // A place in line is not work: it neither starts nor restarts the stall clock.
  test("a job that waited in the queue stalls 2 minutes after it began to run", () => {
    const c = clock();
    const store = new JobStore({ now: c.now });
    store.create(input({ jobId: "a" }));
    c.advance(1_000);
    store.progress("a", { queuePosition: 2 });
    c.advance(300_000);
    store.progress("a", { queuePosition: 0 });
    expect(store.get("a")!.lastProgressAt).toBeUndefined();
    expect(store.quietSince("a")).toBeUndefined();
    c.advance(STALL_MS - 1);
    expect(store.get("a")!.state).toBe("running");
    // A drop and a hello in between change nothing.
    store.fail("a", "lost", "gone");
    store.reattach("a", 0);
    expect(store.quietSince("a")).toBeUndefined();
    expect(store.get("a")!.state).toBe("running");
    c.advance(1);
    expect(store.get("a")!.state).toBe("stalled");
  });

  test("a job that left the queue during a drop gets its whole stall window", () => {
    const c = clock();
    const store = new JobStore({ now: c.now });
    store.create(input({ jobId: "a" }));
    store.progress("a", { queuePosition: 1 });
    c.advance(STALL_MS * 2);
    store.fail("a", "lost", "gone");
    store.reattach("a", 0);
    c.advance(STALL_MS - 1);
    expect(store.get("a")!.state).toBe("running");
    c.advance(1);
    expect(store.get("a")!.state).toBe("stalled");
  });

  test("a new work report replaces the last one's counters; a queue update keeps them", () => {
    const store = new JobStore({ now: clock().now });
    store.create(input({ jobId: "a" }));
    store.progress("a", { done: 100, total: 100, percent: 100, note: "Phase 1" });
    store.progress("a", { queuePosition: 0 });
    expect(store.get("a")!.progress).toMatchObject({ done: 100, total: 100, percent: 100 });
    store.progress("a", { done: 1 });
    expect(store.get("a")!.progress).toEqual({ done: 1, note: "Phase 1" });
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
    expect(store.get("j1")!.ranFrom).toBe(c.now());
    expect(store.get("j1")!.lastProgressAt).toBeUndefined();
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

  const done = (store: JobStore, id: string, extra: Record<string, unknown> = {}) => {
    store.create(input({ jobId: id, ...extra }));
    store.settle(id, { type: "x", requestId: id, data: { big: id } });
  };

  // Results are what take memory: past the limit the oldest delivered ones are dropped, and
  // their jobs keep a small record, so get_job and a keyed retry still find them.
  test("keeps the results of the last 100 per file; older jobs keep a record", () => {
    const store = new JobStore({ now: clock().now });
    for (let i = 0; i < 105; i++) {
      done(store, `a${i}`);
      store.markDelivered(`a${i}`);
    }
    done(store, "other", { fileKey: "file-b" });
    store.sweep();
    expect(store.list("file-a")).toHaveLength(105);
    for (const id of ["a0", "a4"]) {
      expect(store.get(id)?.state).toBe("done");
      expect(store.get(id)?.response).toBeUndefined();
      expect(store.get(id)?.resultDropped).toBe(true);
    }
    expect(store.get("a5")?.response?.data).toEqual({ big: "a5" });
    expect(store.get("other")?.response).toBeDefined();
    expect(PER_FILE_LIMIT).toBe(100);
  });

  // A result on its way back to its own caller is as good as read: it must not push out one that
  // nobody has seen.
  test("a result returned straight to its caller never drops an unread one", () => {
    const store = new JobStore({ now: clock().now, perFileLimit: 2, overflow: 1 });
    for (const id of ["w1", "w2", "w3"]) done(store, id);
    store.create(input({ jobId: "quick" }));
    store.settle("quick", { type: "run_script", requestId: "quick", data: 1 }, { delivered: true });
    for (const id of ["w1", "w2", "w3"]) expect(store.get(id)?.response).toBeDefined();
    expect(store.get("quick")?.resultDropped).toBe(true);
  });

  // A result nobody has received yet (a call answered `running`, not yet read) is kept past the
  // limit, within a bounded overflow, so it is not gone the moment it arrives.
  test("undelivered results get a bounded overflow before theirs are dropped too", () => {
    const store = new JobStore({ now: clock().now, perFileLimit: 2, overflow: 1 });
    for (const id of ["d1", "d2"]) {
      done(store, id, { requestKey: id });
      store.markDelivered(id);
    }
    done(store, "w1");
    // Two delivered and one waiting fit: the limit plus its overflow.
    expect(store.get("d1")?.response).toBeDefined();
    expect(store.get("w1")?.response).toBeDefined();
    done(store, "w2");
    // The oldest delivered result goes first; both waiting ones stay.
    expect(store.get("d1")?.resultDropped).toBe(true);
    expect(store.get("w1")?.response).toBeDefined();
    expect(store.get("w2")?.response).toBeDefined();
    done(store, "w3");
    done(store, "w4");
    // Past the overflow, waiting results go too, oldest first.
    expect(store.get("w1")?.resultDropped).toBe(true);
    expect(store.get("w4")?.response).toBeDefined();
    // A keyed job whose result was dropped is still found by its key.
    expect(store.findByKey("file-a", "d1")?.jobId).toBe("d1");
  });

  test("records past the per-file maximum are removed, those without a requestKey first", () => {
    const store = new JobStore({ now: clock().now, perFileLimit: 1, overflow: 1, maxRecords: 3 });
    done(store, "keyed-old", { requestKey: "k1" });
    done(store, "plain-1");
    done(store, "plain-2");
    done(store, "plain-3");
    expect(store.get("keyed-old")).toBeDefined();
    expect(store.get("plain-1")).toBeUndefined();
    done(store, "plain-4");
    expect(store.get("keyed-old")).toBeDefined();
    expect(store.get("plain-2")).toBeUndefined();
  });

  // A slow script that outlives a file's worth of later calls: its caller was told `running`,
  // and its result has only just arrived. What finished longest ago goes first.
  test("trimming goes by when a job finished, not when it was sent", () => {
    const store = new JobStore({ now: clock().now, perFileLimit: 1, overflow: 1, maxRecords: 3 });
    store.create(input({ jobId: "slow", requestKey: "slow" }));
    for (let i = 0; i < 4; i++) done(store, `q${i}`, { requestKey: `q${i}` });
    store.settle("slow", { type: "run_script", requestId: "slow", data: "made" });
    expect(store.get("slow")?.response?.data).toBe("made");
    expect(store.get("q0")).toBeUndefined();
    done(store, "q9", { requestKey: "q9" });
    expect(store.get("slow")?.state).toBe("done");
  });

  test("a result that just arrived is kept, though its call had no requestKey", () => {
    const store = new JobStore({ now: clock().now, perFileLimit: 1, overflow: 1, maxRecords: 3 });
    store.create(input({ jobId: "slow" }));
    for (let i = 0; i < 4; i++) done(store, `q${i}`, { requestKey: `q${i}` });
    store.settle("slow", { type: "run_script", requestId: "slow", data: "made" });
    expect(store.get("slow")?.response?.data).toBe("made");
  });

  test("a running job is never trimmed, and doesn't count", () => {
    const store = new JobStore({ now: clock().now, perFileLimit: 1, maxRecords: 3 });
    store.create(input({ jobId: "slow" }));
    for (let i = 0; i < 6; i++) done(store, `q${i}`);
    store.sweep();
    expect(store.get("slow")?.state).toBe("running");
    expect(store.list("file-a")).toHaveLength(4);
    // All unfinished: the file may exceed the limit.
    const all = new JobStore({ now: clock().now, maxRecords: 2 });
    for (let i = 0; i < 4; i++) all.create(input({ jobId: `r${i}` }));
    expect(all.list("file-a")).toHaveLength(4);
  });

  // Jobs created while others ran settle later: trimming happens as they finish.
  test("jobs that finish after their file filled are trimmed as they finish", () => {
    const store = new JobStore({ now: clock().now, perFileLimit: 1, maxRecords: 2 });
    for (let i = 0; i < 4; i++) store.create(input({ jobId: `r${i}` }));
    store.create(input({ jobId: "still" }));
    for (let i = 0; i < 4; i++) store.settle(`r${i}`, { type: "x", requestId: "r", data: i });
    expect(store.list("file-a")).toHaveLength(3);
    expect(store.get("still")?.state).toBe("running");
    expect(store.get("r3")).toBeDefined();
    expect(store.get("r0")).toBeUndefined();
  });

  // A job that only started can't push anything out: trimming runs when jobs finish.
  test("starting a job never trims a file", () => {
    const store = new JobStore({ now: clock().now, perFileLimit: 0, overflow: 0, maxRecords: 1 });
    done(store, "k1", { requestKey: "k1" });
    store.create(input({ jobId: "plain" }));
    expect(store.get("k1")).toBeDefined();
  });

  // A job counts on the key its run is on now: a copy filling the old key can't push out a
  // moved job, the only one on its new key.
  test("a moved job counts on its run's new key", () => {
    const store = new JobStore({ now: clock().now, perFileLimit: 0, overflow: 0, maxRecords: 1 });
    done(store, "moved", { requestKey: "k" });
    store.follow("moved", "file-a-w1");
    done(store, "c1");
    done(store, "c2", { requestKey: "c2" });
    expect(store.get("moved")).toBeDefined();
    expect(store.findByKey("file-a-w1", "k")?.jobId).toBe("moved");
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
      [
        "createdAt",
        "fileKey",
        "fileName",
        "finishedAt",
        "jobId",
        "preview",
        "state",
        "tool",
      ].filter((k) => k in only[0]!)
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
