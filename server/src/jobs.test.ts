import { beforeEach, describe, expect, test } from "bun:test";
import {
  JOB_TRACKED_TOOLS,
  JobStore,
  RETENTION_MS,
  STALL_MS,
  canonicalParamsHash,
  jobPreview,
  resolveWaitLimit,
  type JobRecord,
} from "./jobs.js";

let now: number;
let store: JobStore;
const setup = (limits = {}) => (store = new JobStore({ now: () => now, ...limits }));
beforeEach(() => {
  now = 1_000_000;
  setup();
});

const create = (jobId: string, more: Partial<JobRecord> = {}) =>
  store.create({
    ...{ jobId, tool: "run_script", fileKey: "file-a", fileName: "A" },
    ...{ paramsHash: jobId, preview: "code", ...more },
  });
const settle = (jobId: string, answer: object = { data: { big: jobId } }, how = {}) =>
  store.settle(jobId, { type: "x", requestId: jobId, ...answer }, how);
const done = (jobId: string, more: Partial<JobRecord> = {}) => {
  create(jobId, more);
  settle(jobId);
};
const drop = (jobId: string) => store.fail(jobId, "lost", "gone");
const job = (jobId: string) => store.get(jobId)!;
const state = (jobId: string) => store.get(jobId)?.state;

test("which tools run as jobs, by wire name", () => {
  expect([...JOB_TRACKED_TOOLS].sort()).toEqual([
    ...["import_html_layers", "render_diagram"],
    ...["run_script", "run_script_fonts", "search_design_system"],
  ]);
});

test("FIGMA_DESIGN_RELAY_WAIT_MS can lower the wait, from 170 s to 10 s; else one warning", () => {
  const limit = (value?: string) => {
    const warnings: string[] = [];
    const env = { FIGMA_DESIGN_RELAY_WAIT_MS: value };
    return [resolveWaitLimit(env, (message) => warnings.push(message)), warnings];
  };
  expect(limit()).toEqual([170_000, []]);
  for (const ms of [10_000, 120_000, 170_000]) expect(limit(String(ms))).toEqual([ms, []]);
  for (const bad of ["9999", "170001", "abc", "1.5e5", "12000.5", "-5"]) {
    expect(limit(bad)).toEqual([170_000, [expect.stringContaining("FIGMA_DESIGN_RELAY_WAIT_MS")]]);
  }
});

describe("how a job ends", () => {
  test("by its answer: done, failed or cancelled, once", () => {
    for (const id of ["ok", "bad", "stopped"]) expect(create(id).state).toBe("running");
    settle("ok", { data: 1 }, { note: "a note" });
    settle("ok", { error: "late" });
    drop("ok");
    settle("bad", { error: "boom" });
    settle("stopped", { error: "stop" }, { cancelled: "why" });
    const answer = { type: "x", requestId: "ok", data: 1 };
    const over = { finishedAt: now, reason: undefined };
    expect(job("ok")).toMatchObject({ state: "done", response: answer, note: "a note", ...over });
    expect(job("bad")).toMatchObject({ state: "failed", response: { error: "boom" }, ...over });
    expect(job("stopped")).toMatchObject({ ...over, state: "cancelled", reason: "why" });
  });

  test("by the relay giving it up; a lost one may still be answered", () => {
    for (const id of ["a", "b", "c", "d"]) create(id);
    store.fail("d", "cancelled", "user stopped it");
    expect(job("d")).toMatchObject({
      state: "cancelled",
      reason: "user stopped it",
      finishedAt: now,
    });
    for (const id of ["a", "b", "c"]) drop(id);
    settle("a");
    settle("b", { error: "boom" });
    settle("c", { error: "stop" }, { cancelled: "stopped" });
    expect(["a", "b", "c"].map(state)).toEqual(["done", "failed", "cancelled"]);
  });

  test("a confirmed cancel marks a running job without ending it, and a finished one not at all", () => {
    create("j");
    store.requestCancel("j");
    expect(job("j")).toMatchObject({ state: "running", cancelRequested: true });
    expect(job("j")).toMatchObject({ cancelRequestedAt: now });
    expect(job("j").finishedAt).toBeUndefined();
    done("k");
    store.requestCancel("k");
    expect(job("k").cancelRequested).toBeUndefined();
  });

  test("waitFor resolves then, or with the running record at its deadline", async () => {
    create("j");
    expect((await store.waitFor("j", 10))!.state).toBe("running");
    const waiting = store.waitFor("j", 5_000);
    settle("j");
    expect((await waiting)!.state).toBe("done");
    expect((await store.waitFor("j", 5_000))!.state).toBe("done");
    expect(await store.waitFor("nope", 5_000)).toBeUndefined();
    expect(store.get("nope")).toBeUndefined();
  });
});

describe("progress and the queue", () => {
  const behind = { jobId: "req-a", tool: "run_script" };

  test("a place in line reads queued until position 0, or work, starts it", () => {
    for (const [id, start] of [
      ["a", { queuePosition: 0 }],
      ["b", { percent: 5 }],
      ["c", { done: 3 }],
    ] as const) {
      create(id);
      store.progress(id, { queuePosition: 3 });
      expect(job(id)).toMatchObject({ state: "queued", progress: { queuePosition: 3 } });
      now += STALL_MS * 3;
      expect(state(id)).toBe("queued");
      store.progress(id, start);
      expect(job(id)).toMatchObject({ state: "running", ranFrom: now });
      const { queuePosition: _started, ...work } = start as any;
      expect(job(id).progress).toEqual(work);
    }
    // One that never queued has no start of its own.
    create("direct");
    store.progress("direct", { queuePosition: 0, done: 1 });
    expect(job("direct")).toMatchObject({ state: "running", progress: { done: 1 } });
    expect(job("direct").ranFrom).toBeUndefined();
    store.progress("c", { queuePosition: 1 });
    settle("c", { error: "Cancelled" }, { cancelled: "x" });
    expect(state("c")).toBe("cancelled");
  });

  test("a report's counters replace the last one's; its note and place don't clear them", () => {
    create("a");
    const full = { done: 100, total: 100, percent: 100, note: "Phase 1" };
    store.progress("a", full);
    store.progress("a", { queuePosition: 0 });
    expect(job("a").progress).toEqual(full);
    store.progress("a", { done: 1 });
    expect(job("a").progress).toEqual({ done: 1, note: "Phase 1" });
  });

  test("a queued job names the job it waits behind now, or keeps its script's own note", () => {
    create("q");
    store.progress("q", { queuePosition: 2, waitingBehind: behind });
    expect(job("q").progress?.note).toBe("Waiting behind job req-a (run_script).");
    // Now behind an untracked call: the plugin names no job.
    store.progress("q", { queuePosition: 1 });
    expect(job("q").progress).toEqual({ queuePosition: 1 });
    store.progress("q", { queuePosition: 1, note: "mine" });
    store.progress("q", { queuePosition: 1 });
    expect(job("q").progress?.note).toBe("mine");
  });

  test("two minutes without work reads stalled, until the next report", () => {
    create("j");
    now += STALL_MS - 1;
    expect(state("j")).toBe("running");
    now += 1;
    expect(state("j")).toBe("stalled");
    // A place in line is not work.
    store.progress("j", { queuePosition: 0 });
    expect(state("j")).toBe("stalled");
    expect([job("j").lastProgressAt, store.quietSince("j")]).toEqual([undefined, undefined]);
    store.progress("j", { done: 1, total: 4 });
    expect(job("j")).toMatchObject({ state: "running", lastProgressAt: now });
    expect(job("j").progress).toEqual({ done: 1, total: 4 });
    expect(store.quietSince("j")).toBe(now);
  });

  test("a queued job's two minutes start when it does, whatever dropped in between", () => {
    for (const id of ["heard", "missed"]) {
      create(id);
      store.progress(id, { queuePosition: 2 });
    }
    now += STALL_MS * 2;
    store.progress("heard", { queuePosition: 0 });
    drop("missed");
    // It left the queue during the drop.
    store.reattach("missed", 0);
    now += STALL_MS - 1;
    drop("heard");
    store.reattach("heard", 0);
    expect(["heard", "missed"].map(state)).toEqual(["running", "running"]);
    now += 1;
    expect(["heard", "missed"].map(state)).toEqual(["stalled", "stalled"]);
  });
});

describe("a lost job the plugin still holds", () => {
  test("comes back; a finished or unknown one doesn't", () => {
    create("a");
    drop("a");
    expect(store.reattach("a")).toBe(true);
    expect(job("a")).toMatchObject({ state: "running" });
    expect([job("a").finishedAt, job("a").reason, job("a").ranFrom]).toEqual(
      Array(3).fill(undefined)
    );
    done("b");
    expect([store.reattach("b"), store.reattach("nope"), state("b")]).toEqual([
      false,
      false,
      "done",
    ]);
  });

  // [the hello's position (none: an older plugin), the state, the place, whether it just began]
  test.each<[number | undefined, string, number | undefined, boolean]>([
    [undefined, "queued", 2, false],
    [1, "queued", 1, false],
    [0, "running", undefined, true],
  ])("one lost at place 2 with a hello at %p is %s", (position, now_, place, began) => {
    create("a");
    const waitingBehind = { jobId: "req-old", tool: "run_script" };
    store.progress("a", { queuePosition: 2, waitingBehind });
    drop("a");
    now += 5_000;
    expect(store.reattach("a", position)).toBe(true);
    expect([job("a").state, job("a").ranFrom]).toEqual([now_ as any, began ? now : undefined]);
    expect(job("a").progress?.queuePosition).toBe(place!);
    // What it waited behind may be long gone.
    expect(job("a").progress).not.toHaveProperty("waitingBehind");
    expect(job("a").progress?.note).toBeUndefined();
  });

  // A drop hides progress the script may have made; but a hung one can't live on by reconnecting.
  test("gets one fresh two minutes if it was reporting, not one per drop", () => {
    create("a");
    store.progress("a", { done: 1 });
    const worked = now;
    now += STALL_MS - 10_000;
    drop("a");
    now += 60_000;
    store.reattach("a", 0);
    const back = now;
    expect(job("a")).toMatchObject({ state: "running", lastProgressAt: worked });
    now += STALL_MS - 10_000;
    drop("a");
    now += 5_000;
    store.reattach("a", 0);
    expect(store.quietSince("a")).toBe(back);
    now += STALL_MS;
    expect(state("a")).toBe("stalled");
    store.progress("a", { done: 2 });
    expect(store.quietSince("a")).toBe(now);
  });

  test("gets none if it never reported work", () => {
    create("a");
    now += STALL_MS + 1;
    drop("a");
    store.reattach("a", 0);
    expect([state("a"), store.quietSince("a")]).toEqual(["stalled", undefined]);
  });
});

describe("what a file keeps", () => {
  test("a finished job for 30 minutes, then a tombstone", () => {
    done("j");
    create("running");
    const { finishedAt } = job("j");
    now += RETENTION_MS - 1;
    store.sweep();
    expect(state("j")).toBe("done");
    now += 1;
    store.sweep();
    expect(job("j")).toMatchObject({ state: "expired", finishedAt, preview: "code" } as any);
    expect(job("j")).toMatchObject({ tool: "run_script", fileKey: "file-a" });
    expect(job("j").response).toBeUndefined();
    expect(state("running")).toBe("stalled");
  });

  // Results are what take memory: their jobs keep a small record, so get_job and a keyed retry
  // still find them.
  test("its last 100 results; older jobs keep a record", () => {
    for (let i = 0; i < 105; i++) {
      done(`a${i}`, { requestKey: `a${i}` });
      store.markDelivered(`a${i}`);
    }
    done("other", { fileKey: "file-b" });
    store.sweep();
    expect(store.list("file-a")).toHaveLength(105);
    expect(job("a4")).toMatchObject({ state: "done", resultDropped: true });
    expect(job("a4").response).toBeUndefined();
    for (const id of ["a5", "other"]) expect(job(id).response?.data).toEqual({ big: id });
    expect(store.findByKey("file-a", "a0")?.jobId).toBe("a0");
  });

  const dropped = (...ids: string[]) => ids.filter((id) => job(id).resultDropped);

  test("results nobody has read yet, in a bounded overflow, oldest first past that", () => {
    setup({ perFileLimit: 2, overflow: 1 });
    for (const id of ["d1", "d2"]) {
      done(id);
      store.markDelivered(id);
    }
    done("w1");
    expect(dropped("d1", "d2", "w1")).toEqual([]);
    done("w2");
    expect(dropped("d1", "d2", "w1", "w2")).toEqual(["d1"]);
    done("w3");
    // One returned straight to its caller is as good as read: it pushes out no unread one.
    create("quick");
    settle("quick", {}, { delivered: true });
    expect(dropped("d2", "w1", "w2", "w3", "quick")).toEqual(["d2", "quick"]);
    done("w4");
    expect(dropped("w1", "w2", "w3", "w4")).toEqual(["w1"]);
  });

  test("up to its maximum of records: those without a requestKey go first", () => {
    setup({ perFileLimit: 1, overflow: 1, maxRecords: 3 });
    done("keyed", { requestKey: "k1" });
    for (let i = 1; i <= 4; i++) done(`plain-${i}`);
    expect(["keyed", "plain-1", "plain-2", "plain-3"].map(state)).toEqual([
      ...["done", undefined, undefined, "done"],
    ]);
  });

  // A slow script that outlives a file's worth of later calls has only just answered.
  test.each([{ requestKey: "slow" }, {}])("what finished longest ago goes first (%j)", (keyed) => {
    setup({ perFileLimit: 1, overflow: 1, maxRecords: 3 });
    create("slow", keyed);
    for (let i = 0; i < 4; i++) done(`q${i}`, { requestKey: `q${i}` });
    settle("slow", { data: "made" });
    expect(job("slow").response?.data).toBe("made");
    expect(state("q0")).toBeUndefined();
    done("q9", { requestKey: "q9" });
    expect(state("slow")).toBe(keyed.requestKey && "done");
  });

  test("any unfinished job, uncounted; trimming runs as jobs finish, not as they start", () => {
    setup({ perFileLimit: 0, overflow: 0, maxRecords: 2 });
    done("k1", { requestKey: "k1" });
    done("k2", { requestKey: "k2" });
    for (let i = 0; i < 4; i++) create(`r${i}`);
    expect(store.list("file-a")).toHaveLength(6);
    for (let i = 0; i < 3; i++) settle(`r${i}`);
    store.sweep();
    expect(store.list("file-a").map(({ jobId }) => jobId)).toEqual(["k1", "k2", "r3"]);
    expect(state("r3")).toBe("running");
  });

  // A copy filling the old key can't push out a moved job, the only one on its new key.
  test("a moved job counts on its run's new key, and is found by both", () => {
    setup({ perFileLimit: 0, overflow: 0, maxRecords: 1 });
    done("moved", { requestKey: "k" });
    store.follow("moved", "file-a-w1");
    done("c1");
    done("c2", { requestKey: "c2" });
    expect(["moved", "c1", "c2"].map(state)).toEqual(["done", undefined, "done"]);
    for (const key of ["file-a", "file-a-w1"]) {
      expect(store.findByKey(key, "k")?.jobId).toBe("moved");
    }
  });
});

test("findByKey finds the file's newest job with a key; list summarises a file's jobs", () => {
  for (const jobId of ["old", "new"]) create(jobId, { requestKey: "k" });
  create("b", { requestKey: "k", fileKey: "file-b" });
  settle("b");
  const find = (fileKey: string, key: string) => store.findByKey(fileKey, key)?.jobId;
  expect([find("file-a", "k"), find("file-b", "k")]).toEqual(["new", "b"]);
  expect([find("file-a", "other"), find("file-c", "k")]).toEqual([undefined, undefined]);
  expect(store.list().map(({ jobId }) => jobId)).toEqual(["old", "new", "b"]);
  expect(store.list("file-b")).toEqual([
    {
      ...{ jobId: "b", tool: "run_script", state: "done", preview: "code" },
      ...{ createdAt: now, finishedAt: now, fileKey: "file-b", fileName: "A" },
    },
  ]);
});

test("a preview is a script's first 120 characters, or the tool's name", () => {
  expect(jobPreview("run_script", { code: "x".repeat(300) })).toBe("x".repeat(120));
  expect(jobPreview("run_script", {})).toBe("run_script");
  expect(jobPreview("render_diagram", { code: "abc" })).toBe("render_diagram");
});

test("two calls have the same hash when only key order and requestKey differ", () => {
  const hash = canonicalParamsHash;
  const base = hash({ code: "1", fonts: [{ family: "A", style: "B" }] });
  expect(base).toMatch(/^[0-9a-f]{64}$/);
  const reordered = { fonts: [{ style: "B", family: "A" }], requestKey: "k", code: "1" };
  expect(hash({ ...reordered, use: undefined })).toBe(base);
  expect(hash(undefined)).toBe(hash({}));
  const others = [hash({ code: "2" }), hash({ code: "1" }), hash({ code: "1" }, ["1:1"])];
  others.push(hash({ a: [1, 2] }), hash({ a: [2, 1] }));
  expect(new Set([base, ...others]).size).toBe(6);
});
