import { afterEach, beforeEach, describe, expect, jest, setSystemTime, test } from "bun:test";
import {
  EditQueue,
  LEGACY_WAIT_MS,
  NotStartedError,
  dispatchDeadline,
  type RunOptions,
} from "./edit-queue";

const SENT = Date.now();
/** A deadline as a relay sends it: this long after the call was sent. */
const within = (ms: number): RunOptions => ({ deadlineAt: SENT + ms });
const JOB: RunOptions = { tracked: true, relayJob: true };

let reports: unknown[][];
let started: string[];
let queue: EditQueue;
beforeEach(() => {
  jest.useFakeTimers();
  setSystemTime(SENT);
  [reports, started] = [[], []];
  queue = new EditQueue(
    (id, position, behind) => reports.push([id, position, behind?.requestId]),
    (id) => started.push(`released ${id}`)
  );
});
afterEach(() => {
  jest.useRealTimers();
  setSystemTime();
});

/** Runs a task that logs its start; it ends at once, or when the test calls `end`. */
const run = (id: string, type = "create_frame", options?: RunOptions, held = false) => {
  let end!: () => void;
  const gate = held ? new Promise<void>((resolve) => (end = resolve)) : undefined;
  const task = async () => {
    started.push(id);
    await gate;
    return id;
  };
  const refused: { error?: Error } = {};
  const done = queue.run(id, type, task, options).catch((error) => {
    refused.error = error;
    return error.message as string;
  });
  return { done, end, refused };
};
const hold = (id: string, type = "run_script", options?: RunOptions) =>
  run(id, type, options, true);
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe("order", () => {
  test("edits run one at a time, each hearing its place and who it waits behind", async () => {
    const a = hold("a");
    const [b, c] = [run("b"), run("c")];
    await settle();
    expect(started).toEqual(["a"]);
    a.end();
    await Promise.all([a.done, b.done, c.done]);
    expect(started).toEqual(["a", "b", "c"]);
    expect(reports).toEqual([
      ["b", 1, "a"],
      ["c", 2, "a"],
      ["b", 0, undefined],
      ["c", 1, "b"],
      ["c", 0, undefined],
    ]);
  });

  test("reads run at once, the listing of helpers among them; saving one waits", async () => {
    const a = hold("a");
    const save = run("save", "script_helpers", { params: { action: "save" } });
    await run("read", "get_node", within(0)).done;
    await run("list", "script_helpers", { params: { action: "list" } }).done;
    await run("search", "search_design_system", { tracked: true, ...within(180_000) }).done;
    expect(started).toEqual(["a", "read", "list", "search"]);
    a.end();
    expect(await save.done).toBe("save");
  });

  test("a task that fails, even before its first await, lets the next one start", async () => {
    const boom = () => {
      throw new Error("boom");
    };
    const failed = queue.run("a", "create_frame", boom);
    const next = run("b");
    await expect(failed).rejects.toThrow("boom");
    expect(await next.done).toBe("b");
  });

  test("a removed task never starts, and those behind it move up", async () => {
    const a = hold("a");
    const [b, c] = [run("b"), run("c")];
    reports = [];
    expect([queue.remove("b"), queue.remove("b"), queue.remove("a")]).toEqual([true, false, false]);
    expect(reports).toEqual([["c", 1, "a"]]);
    a.end();
    expect(await b.done).toBe("Cancelled before it started. Nothing was changed.");
    expect(b.refused.error).toBeInstanceOf(NotStartedError);
    expect(await c.done).toBe("c");
    expect(started).toEqual(["a", "c"]);
  });

  test("with its socket gone, a call the relay does not take back is dropped", async () => {
    const a = hold("a");
    const calls = [run("b"), run("job", "run_script", JOB), run("c")];
    queue.dropOrphans();
    a.end();
    const [b, job, c] = await Promise.all(calls.map(({ done }) => done));
    expect([b, c]).toEqual(
      Array(2).fill(expect.stringContaining("connection that sent it closed"))
    );
    expect(job).toBe("job");
  });
});

describe("deadlines", () => {
  const behindJob = (seconds: number) =>
    `Not run: it waited behind job ahead (run_script) for ${seconds} s and never started. Nothing was changed. Retry once that job finishes (get_job). If it reads lost or failed there, its script may still be running: only Figma shows when it ends.`;

  test("a waiting edit gives up 10 s before the relay does, and never runs", async () => {
    // The wire type of a script with fonts; callers know the tool as run_script.
    const ahead = hold("ahead", "run_script_fonts", JOB);
    // Sent earlier than it got here: the deadline counts from when the relay sent it.
    jest.advanceTimersByTime(100_000);
    const edit = run("edit", "create_frame", within(180_000));
    const after = run("after");
    jest.advanceTimersByTime(69_999);
    await settle();
    expect(edit.refused.error).toBeUndefined();
    jest.advanceTimersByTime(1);
    expect(await edit.done).toBe(behindJob(70));
    expect(edit.refused.error).toBeInstanceOf(NotStartedError);
    expect(reports.at(-1)).toEqual(["after", 1, "ahead"]);
    ahead.end();
    expect(await after.done).toBe("after");
    expect(started).toEqual(["ahead", "after"]);
  });

  test("behind a call that is no job of the relay's, the message names the call", async () => {
    const ahead = hold("ahead", "create_frame");
    const edit = run("edit", "set_solid_fill", within(30_000));
    jest.advanceTimersByTime(20_000);
    expect(await edit.done).toBe(
      "Not run: it waited behind another editing call (create_frame) for 20 s and never started. Nothing was changed. Retry once that call finishes."
    );
    ahead.end();
  });

  test("past its time it never starts, even if Figma was too busy to fire its timer", async () => {
    const ahead = hold("ahead", "run_script", JOB);
    const edit = run("edit", "create_frame", within(180_000));
    const job = run("job", "run_script", { ...JOB, ...within(180_000) });
    const after = run("after");
    setSystemTime(SENT + 175_000);
    ahead.end();
    expect([await edit.done, await job.done]).toEqual([behindJob(175), behindJob(175)]);
    expect(await after.done).toBe("after");
    expect(started).toEqual(["ahead", "after"]);
    expect(jest.getTimerCount()).toBe(0);
  });

  test("a call in time starts and leaves no timer; one that arrives late never starts", async () => {
    const ahead = hold("ahead");
    const edit = run("edit", "create_frame", within(180_000));
    expect(jest.getTimerCount()).toBe(1);
    ahead.end();
    expect(await edit.done).toBe("edit");
    expect(await run("alone", "create_frame", within(10_001)).done).toBe("alone");
    expect(jest.getTimerCount()).toBe(0);
    // A tracked read is a job too: past its deadline it must not begin.
    const search = run("search", "search_design_system", { tracked: true, ...within(9_999) });
    for (const late of [run("late", "create_frame", within(10_000)), search]) {
      expect(await late.done).toBe(
        "Not run: it reached Figma after the relay had stopped waiting for it (the plugin was busy). Nothing was changed. Check the file, then retry."
      );
    }
    expect(await run("next").done).toBe("next");
    expect(started).toEqual(["ahead", "edit", "alone", "next"]);
  });

  test("the deadline: the relay's stamp, else its budget or 180 s from the panel's receipt", () => {
    const at = (request: object) => dispatchDeadline(request, 60_000);
    expect(at({ deadlineAt: 5_000, waitBudgetMs: 1, panelReceivedAt: 1_000 })).toBe(5_000);
    expect(at({ waitBudgetMs: 30_000 })).toBe(90_000);
    expect(at({ waitBudgetMs: 30_000, panelReceivedAt: 1_000 })).toBe(31_000);
    expect(at({ panelReceivedAt: 1_000 })).toBe(181_000);
    // What is no number, or a stamp from the future, is ignored.
    for (const odd of [
      { deadlineAt: "soon", waitBudgetMs: NaN },
      { panelReceivedAt: 99_000 },
      {},
    ]) {
      expect(at(odd)).toBe(60_000 + LEGACY_WAIT_MS);
    }
  });
});

describe("a hung, cancelled job", () => {
  test("releases the queue after 10 s, and its late end starts nothing", async () => {
    const a = hold("a");
    const b = run("b");
    const c = hold("c", "create_frame");
    const d = run("d");
    queue.cancelRequested("a");
    queue.cancelRequested("a");
    expect(jest.getTimerCount()).toBe(1);
    jest.advanceTimersByTime(9_999);
    await settle();
    expect(started).toEqual(["a"]);
    jest.advanceTimersByTime(1);
    await b.done;
    await settle();
    // The owner hears of the release before the next task starts.
    expect(started).toEqual(["a", "released a", "b", "c"]);
    a.end();
    expect(await a.done).toBe("a");
    await settle();
    expect(started).toHaveLength(4);
    c.end();
    await d.done;
    expect(started.at(-1)).toBe("d");
  });

  test("one that ends in time is not released; one that can't be keeps the queue", async () => {
    const a = hold("a");
    const b = hold("b", "create_frame");
    const c = run("c");
    queue.cancelRequested("a");
    a.end();
    await a.done;
    await settle();
    expect(jest.getTimerCount()).toBe(0);
    queue.cancelRequested("b", () => false);
    // Waiting or unknown: nothing to release.
    queue.cancelRequested("c");
    queue.cancelRequested("zzz");
    expect(jest.getTimerCount()).toBe(1);
    jest.advanceTimersByTime(60_000);
    await settle();
    expect(started).toEqual(["a", "b"]);
    b.end();
    await c.done;
    expect(started).toEqual(["a", "b", "c"]);
  });
});
