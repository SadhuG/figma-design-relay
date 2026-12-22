import { describe, expect, test } from "bun:test";
import {
  EditQueue,
  LEGACY_WAIT_MS,
  QUEUE_GIVE_UP_MARGIN_MS,
  ReleasedJobs,
  dispatchDeadline,
} from "./edit-queue";

const tick = () => new Promise((r) => setTimeout(r, 0));

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

/** Timers the test fires by hand, and a clock it moves. */
function fakeTimers() {
  let clock = 0;
  const pending = new Map<number, { fn: () => void; at: number }>();
  let next = 1;
  return {
    timers: {
      set: (fn: () => void, ms: number) => {
        pending.set(next, { fn, at: clock + ms });
        return next++;
      },
      clear: (handle: unknown) => void pending.delete(handle as number),
      now: () => clock,
    },
    /** Moves the clock and fires every timer now due. */
    advance(ms: number) {
      clock += ms;
      for (const [id, t] of [...pending]) {
        if (t.at <= clock) {
          pending.delete(id);
          t.fn();
        }
      }
    },
    get count() {
      return pending.size;
    },
  };
}

describe("EditQueue", () => {
  test("two editing tasks that await between writes do not interleave", async () => {
    const queue = new EditQueue(() => {});
    const log: string[] = [];
    const task = (name: string) => async () => {
      log.push(`${name}1`);
      await tick();
      log.push(`${name}2`);
    };
    await Promise.all([
      queue.run("a", "create_frame", task("a")),
      queue.run("b", "run_script", task("b")),
    ]);
    expect(log).toEqual(["a1", "a2", "b1", "b2"]);
  });

  test("a read runs while an edit is in progress", async () => {
    const queue = new EditQueue(() => {});
    const g = gate();
    const edit = queue.run("a", "create_frame", () => g.promise);
    let read = false;
    await queue.run("r", "get_node", async () => {
      read = true;
    });
    expect(read).toBe(true);
    g.open();
    await edit;
  });

  test("positions are reported and decrease", async () => {
    const reports: Array<[string, number]> = [];
    const queue = new EditQueue((id, n) => reports.push([id, n]));
    const g = gate();
    const a = queue.run("a", "create_frame", () => g.promise);
    const b = queue.run("b", "create_frame", async () => {});
    const c = queue.run("c", "create_frame", async () => {});
    expect(reports).toEqual([
      ["b", 1],
      ["c", 2],
    ]);
    expect(queue.length).toBe(2);
    g.open();
    await Promise.all([a, b, c]);
    expect(reports).toEqual([
      ["b", 1],
      ["c", 2],
      ["b", 0],
      ["c", 1],
      ["c", 0],
    ]);
    expect(queue.length).toBe(0);
  });

  test("removed task never starts and rejects with Cancelled before it started", async () => {
    const queue = new EditQueue(() => {});
    const g = gate();
    const a = queue.run("a", "create_frame", () => g.promise);
    let started = false;
    const b = queue.run("b", "create_frame", async () => {
      started = true;
    });
    const rejected = b.then(
      () => "resolved",
      (e: Error) => e.message
    );
    expect(queue.remove("b")).toBe(true);
    expect(queue.remove("b")).toBe(false);
    expect(queue.remove("a")).toBe(false);
    g.open();
    await a;
    expect(await rejected).toBe("Cancelled before it started. Nothing was changed.");
    expect(started).toBe(false);
  });

  test("removing a middle waiting job re-reports the positions behind it", async () => {
    const reports: Array<[string, number]> = [];
    const queue = new EditQueue((id, n) => reports.push([id, n]));
    const g = gate();
    const a = queue.run("a", "create_frame", () => g.promise);
    const b = queue.run("b", "create_frame", async () => {});
    const c = queue.run("c", "create_frame", async () => {});
    const d = queue.run("d", "create_frame", async () => {});
    const bRejected = b.catch(() => {});
    reports.length = 0;
    expect(queue.remove("b")).toBe(true);
    expect(reports).toEqual([
      ["c", 1],
      ["d", 2],
    ]);
    g.open();
    await Promise.all([a, bRejected, c, d]);
  });

  test("a failing task does not block the next", async () => {
    const queue = new EditQueue(() => {});
    const a = queue.run("a", "create_frame", async () => {
      throw new Error("boom");
    });
    const b = queue.run("b", "create_frame", async () => "ok");
    await expect(a).rejects.toThrow("boom");
    expect(await b).toBe("ok");
  });

  test("a task that throws synchronously does not deadlock the queue", async () => {
    const queue = new EditQueue(() => {});
    const a = queue.run("a", "create_frame", (() => {
      throw new Error("sync");
    }) as () => Promise<void>);
    const b = queue.run("b", "create_frame", async () => "ok");
    await expect(a).rejects.toThrow("sync");
    expect(await b).toBe("ok");
  });

  describe("an untracked call's wait budget", () => {
    test("an untracked edit stuck behind a long job is rejected before the relay times out, and never runs", async () => {
      const fake = fakeTimers();
      const reports: Array<[string, number]> = [];
      const queue = new EditQueue((id, n) => reports.push([id, n]), fake.timers);
      const g = gate();
      // The wire type of a script with fonts; callers know the tool as run_script.
      const job = queue.run("req-job", "run_script_fonts", () => g.promise, {
        tracked: true,
        relayJob: true,
      });
      let ran = false;
      const edit = queue.run(
        "req-edit",
        "create_frame",
        async () => {
          ran = true;
        },
        { waitBudgetMs: 180_000 }
      );
      const after = queue.run("req-after", "create_frame", async () => "after");
      const outcome = edit.then(
        () => "resolved",
        (e: Error) => e.message
      );
      fake.advance(169_999);
      expect(queue.length).toBe(2);
      fake.advance(1);
      expect(await outcome).toBe(
        "Not run: it waited behind job req-job (run_script) for 170 s and never started. Nothing was changed. Retry once that job finishes (get_job). If it reads lost or failed there, its script may still be running: only Figma shows when it ends."
      );
      expect(queue.length).toBe(1);
      // The call behind it moved up.
      expect(reports.at(-1)).toEqual(["req-after", 1]);
      g.open();
      await job;
      expect(await after).toBe("after");
      expect(ran).toBe(false);
    });

    test("behind an untracked call, the message names the call, not a job", async () => {
      const fake = fakeTimers();
      const queue = new EditQueue(() => {}, fake.timers);
      const g = gate();
      const first = queue.run("req-a", "create_frame", () => g.promise);
      const edit = queue
        .run("req-b", "set_solid_fill", async () => {}, { waitBudgetMs: 30_000 })
        .catch((e: Error) => e.message);
      fake.advance(20_000);
      expect(await edit).toBe(
        "Not run: it waited behind another editing call (create_frame) for 20 s and never started. Nothing was changed. Retry once that call finishes."
      );
      g.open();
      await first;
    });

    test("a call past its give-up time never starts late, even if its timer hasn't fired", async () => {
      const fake = fakeTimers();
      // A clock that moves without firing timers: the main thread was blocked.
      let clock = 0;
      const timers = { ...fake.timers, now: () => clock };
      const queue = new EditQueue(() => {}, timers);
      const g = gate();
      const job = queue.run("req-job", "run_script_fonts", () => g.promise, {
        tracked: true,
        relayJob: true,
      });
      let ran = false;
      const late = queue
        .run("req-late", "create_frame", async () => void (ran = true), { waitBudgetMs: 180_000 })
        .catch((e: Error) => e.message);
      const after = queue.run("req-after", "create_frame", async () => "after");
      clock = 175_000;
      g.open();
      await job;
      expect(await late).toBe(
        "Not run: it waited behind job req-job (run_script) for 175 s and never started. Nothing was changed. Retry once that job finishes (get_job). If it reads lost or failed there, its script may still be running: only Figma shows when it ends."
      );
      expect(ran).toBe(false);
      expect(await after).toBe("after");
      expect(fake.count).toBe(0);
    });

    test("a call that starts in time clears its give-up timer", async () => {
      const fake = fakeTimers();
      const queue = new EditQueue(() => {}, fake.timers);
      const g = gate();
      const job = queue.run("a", "run_script", () => g.promise);
      const edit = queue.run("b", "create_frame", async () => "ok", { waitBudgetMs: 180_000 });
      expect(fake.count).toBe(1);
      g.open();
      await job;
      expect(await edit).toBe("ok");
      expect(fake.count).toBe(0);
    });

    test("a call that never waits sets no timer", async () => {
      const fake = fakeTimers();
      const queue = new EditQueue(() => {}, fake.timers);
      expect(
        await queue.run("b", "create_frame", async () => "ok", { waitBudgetMs: 180_000 })
      ).toBe("ok");
      expect(fake.count).toBe(0);
    });

    test("a call that reaches the queue past its deadline never starts, even with nothing ahead", async () => {
      const fake = fakeTimers();
      const queue = new EditQueue(() => {}, fake.timers);
      fake.advance(500_000);
      let ran = false;
      const late = await queue
        .run("req-late", "create_frame", async () => void (ran = true), {
          deadlineAt: 500_000 + QUEUE_GIVE_UP_MARGIN_MS - 1,
        })
        .catch((e: Error) => e.message);
      expect(late).toBe(
        "Not run: it reached Figma after the relay had stopped waiting for it (the plugin was busy). Nothing was changed. Check the file, then retry."
      );
      expect(ran).toBe(false);
      // The queue is free for the next call.
      expect(await queue.run("next", "create_frame", async () => "next")).toBe("next");
    });

    // Reads skip the queue, but a tracked read (a search over every page) is a job too: past
    // its start deadline it must not begin.
    test("a tracked read past its start deadline never starts; a read that is on time runs at once", async () => {
      const fake = fakeTimers();
      const queue = new EditQueue(() => {}, fake.timers);
      fake.advance(500_000);
      let ran = false;
      const late = await queue
        .run("req-search", "search_design_system", async () => void (ran = true), {
          tracked: true,
          deadlineAt: 500_000 + QUEUE_GIVE_UP_MARGIN_MS - 1,
        })
        .catch((e: Error) => e.message);
      expect(late).toContain("Not run: it reached Figma after the relay had stopped waiting");
      expect(ran).toBe(false);
      // On time, a tracked read runs at once, even behind a running edit.
      const g = gate();
      const job = queue.run("req-job", "run_script", () => g.promise, {
        tracked: true,
        relayJob: true,
      });
      expect(
        await queue.run("req-search-2", "search_design_system", async () => "found", {
          tracked: true,
          deadlineAt: 3_600_000,
        })
      ).toBe("found");
      g.open();
      await job;
    });

    test("an absolute deadline counts from when the relay sent the call, not from queue admission", async () => {
      const fake = fakeTimers();
      const queue = new EditQueue(() => {}, fake.timers);
      const g = gate();
      const job = queue.run("req-job", "run_script", () => g.promise, {
        tracked: true,
        relayJob: true,
      });
      // Sent at 0 with 180 s to wait, but it reached the queue only at 100 s (Figma was busy).
      fake.advance(100_000);
      let ran = false;
      const edit = queue
        .run("req-edit", "create_frame", async () => void (ran = true), { deadlineAt: 180_000 })
        .catch((e: Error) => e.message);
      fake.advance(69_999);
      expect(queue.length).toBe(1);
      fake.advance(1);
      expect(await edit).toContain("Not run: it waited behind job req-job (run_script) for 70 s");
      g.open();
      await job;
      expect(ran).toBe(false);
    });

    test("a tracked job still queued at its start deadline is dropped on dequeue, never started", async () => {
      const fake = fakeTimers();
      // A clock that moves without firing timers: the main thread was busy in the job ahead.
      let clock = 0;
      const queue = new EditQueue(() => {}, { ...fake.timers, now: () => clock });
      const g = gate();
      const ahead = queue.run("req-ahead", "run_script", () => g.promise, {
        tracked: true,
        relayJob: true,
      });
      let ran = false;
      const late = queue
        .run("req-late", "run_script", async () => void (ran = true), {
          tracked: true,
          deadlineAt: 3_600_000,
        })
        .catch((e: Error) => e.message);
      clock = 3_600_000 - QUEUE_GIVE_UP_MARGIN_MS;
      g.open();
      await ahead;
      expect(await late).toContain("Nothing was changed");
      expect(ran).toBe(false);
    });

    test("a deadline still in reach lets the call start at once", async () => {
      const fake = fakeTimers();
      const queue = new EditQueue(() => {}, fake.timers);
      expect(await queue.run("b", "create_frame", async () => "ok", { deadlineAt: 180_000 })).toBe(
        "ok"
      );
      expect(fake.count).toBe(0);
    });

    test("the dispatch deadline: the relay's, else its budget from receipt, else 180 s from receipt", () => {
      expect(dispatchDeadline({ deadlineAt: 5_000, waitBudgetMs: 1 }, 1_000)).toBe(5_000);
      expect(dispatchDeadline({ waitBudgetMs: 30_000 }, 1_000)).toBe(31_000);
      // A 0.13 relay sends neither; it waits 180 s, so the call gives up 170 s after receipt.
      expect(dispatchDeadline({}, 1_000)).toBe(1_000 + LEGACY_WAIT_MS);
      expect(LEGACY_WAIT_MS).toBe(180_000);
      expect(dispatchDeadline({ deadlineAt: "soon", waitBudgetMs: Number.NaN }, 1_000)).toBe(
        1_000 + LEGACY_WAIT_MS
      );
    });

    test("without the relay's stamp, the clock starts when the panel received the call", () => {
      // The panel got it at 1 000; the sandbox only at 60 000 (the hop waited on a busy Figma).
      expect(dispatchDeadline({ panelReceivedAt: 1_000 }, 60_000)).toBe(1_000 + LEGACY_WAIT_MS);
      expect(dispatchDeadline({ waitBudgetMs: 30_000, panelReceivedAt: 1_000 }, 60_000)).toBe(
        31_000
      );
      // The relay's own stamp still wins.
      expect(dispatchDeadline({ deadlineAt: 9_000, panelReceivedAt: 1_000 }, 60_000)).toBe(9_000);
      // A stamp from the future (or not a number) is ignored: the sandbox's receipt is used.
      expect(dispatchDeadline({ panelReceivedAt: 99_000 }, 60_000)).toBe(60_000 + LEGACY_WAIT_MS);
      expect(dispatchDeadline({ panelReceivedAt: "x" }, 60_000)).toBe(60_000 + LEGACY_WAIT_MS);
    });

    test("a read is never affected, even behind a long job", async () => {
      const fake = fakeTimers();
      const queue = new EditQueue(() => {}, fake.timers);
      const g = gate();
      const job = queue.run("a", "run_script", () => g.promise);
      expect(await queue.run("r", "get_node", async () => "read", { waitBudgetMs: 0 })).toBe(
        "read"
      );
      expect(fake.count).toBe(0);
      fake.advance(1_000_000);
      g.open();
      await job;
    });
  });

  test("an untracked editing call queues too (reports are the caller's to filter)", async () => {
    const reports: Array<[string, number]> = [];
    const queue = new EditQueue((id, n) => reports.push([id, n]));
    const g = gate();
    const a = queue.run("a", "run_script", () => g.promise);
    const b = queue.run("untracked", "create_frame", async () => "ok");
    expect(reports).toEqual([["untracked", 1]]);
    g.open();
    await a;
    expect(await b).toBe("ok");
  });
  describe("a hung, cancelled job", () => {
    test("releases the queue 10 s after the cancel, and its late end starts nothing", async () => {
      const fake = fakeTimers();
      const queue = new EditQueue(() => {}, fake.timers);
      const hung = gate();
      let hungRejected = "";
      const a = queue
        .run("a", "run_script", () => hung.promise.then(() => Promise.reject(new Error("late"))))
        .catch((e: Error) => (hungRejected = e.message));
      const started: string[] = [];
      const b = queue.run("b", "run_script", async () => void started.push("b"));
      const g = gate();
      const c = queue.run("c", "create_frame", async () => {
        started.push("c");
        await g.promise;
      });
      queue.cancelRequested("a");
      fake.advance(9_999);
      await tick();
      expect(started).toEqual([]);
      fake.advance(1);
      await b;
      await tick();
      expect(started).toEqual(["b", "c"]);
      // The hung task ends at last (with an error) while c runs: nothing else starts.
      const d = queue.run("d", "create_frame", async () => void started.push("d"));
      hung.open();
      await a;
      await tick();
      expect(hungRejected).toBe("late");
      expect(started).toEqual(["b", "c"]);
      g.open();
      await c;
      await d;
      expect(started).toEqual(["b", "c", "d"]);
    });

    test("a cancelled job that finishes normally doesn't release the queue twice", async () => {
      const fake = fakeTimers();
      const queue = new EditQueue(() => {}, fake.timers);
      const a = gate();
      const job = queue.run("a", "run_script", () => a.promise);
      const started: string[] = [];
      const b = gate();
      const second = queue.run("b", "create_frame", async () => {
        started.push("b");
        await b.promise;
      });
      const third = queue.run("c", "create_frame", async () => void started.push("c"));
      queue.cancelRequested("a");
      queue.cancelRequested("a"); // asked twice: one timer
      expect(fake.count).toBe(1);
      a.open();
      await job;
      await tick();
      expect(started).toEqual(["b"]);
      expect(fake.count).toBe(0);
      fake.advance(60_000);
      await tick();
      expect(started).toEqual(["b"]);
      b.open();
      await second;
      await third;
      expect(started).toEqual(["b", "c"]);
    });

    test("a task that can't be released (an unguarded script) keeps the queue until it ends", async () => {
      const fake = fakeTimers();
      const queue = new EditQueue(() => {}, fake.timers);
      const hung = gate();
      const a = queue.run("a", "run_script", () => hung.promise);
      let started = false;
      const b = queue.run("b", "create_frame", async () => void (started = true));
      queue.cancelRequested("a", () => false);
      fake.advance(60_000);
      await tick();
      expect(started).toBe(false);
      hung.open();
      await a;
      await b;
      expect(started).toBe(true);
    });

    test("tells the owner which task it released, before the next one starts", async () => {
      const fake = fakeTimers();
      const log: string[] = [];
      const queue = new EditQueue(
        () => {},
        fake.timers,
        (id) => log.push(`released ${id}`)
      );
      void queue.run("a", "run_script", () => new Promise(() => {}));
      const b = queue.run("b", "run_script", async () => void log.push("b ran"));
      queue.cancelRequested("a");
      fake.advance(10_000);
      await b;
      expect(log).toEqual(["released a", "b ran"]);
    });

    test("a cancel for a waiting or unknown task sets no timer", () => {
      const fake = fakeTimers();
      const queue = new EditQueue(() => {}, fake.timers);
      void queue.run("a", "run_script", () => new Promise(() => {}));
      void queue.run("b", "run_script", async () => {}).catch(() => {});
      queue.cancelRequested("b");
      queue.cancelRequested("zzz");
      expect(fake.count).toBe(0);
    });
  });

  test("waiting tasks hear the task they wait behind", async () => {
    const reports: Array<[string, number, string | undefined]> = [];
    const queue = new EditQueue((id, n, behind) => reports.push([id, n, behind?.requestId]));
    const g = gate();
    const a = queue.run("a", "run_script", () => g.promise);
    const b = queue.run("b", "run_script", async () => {});
    const c = queue.run("c", "run_script", async () => {});
    g.open();
    await Promise.all([a, b, c]);
    expect(reports).toEqual([
      ["b", 1, "a"],
      ["c", 2, "a"],
      ["b", 0, undefined],
      ["c", 1, "b"],
      ["c", 0, undefined],
    ]);
  });
});

describe("ReleasedJobs", () => {
  test("runs a job's release hooks once, and remembers it until forgotten", () => {
    const jobs = new ReleasedJobs();
    const log: string[] = [];
    jobs.atRelease("a", () => log.push("a1"));
    const cancel = jobs.atRelease("a", () => log.push("a2"));
    jobs.atRelease("b", () => log.push("b"));
    cancel();
    expect(jobs.isReleased("a")).toBe(false);
    jobs.release("a");
    jobs.release("a");
    expect(log).toEqual(["a1"]);
    expect(jobs.isReleased("a")).toBe(true);
    expect(jobs.isReleased("b")).toBe(false);
    jobs.forget("a");
    expect(jobs.isReleased("a")).toBe(false);
  });

  test("names the other released jobs still running", () => {
    const jobs = new ReleasedJobs();
    expect(jobs.othersRunning("b")).toEqual([]);
    jobs.release("a");
    expect(jobs.othersRunning("b")).toEqual(["a"]);
    expect(jobs.othersRunning("a")).toEqual([]);
    jobs.forget("a");
    expect(jobs.othersRunning("b")).toEqual([]);
  });

  test("a hook that throws doesn't stop the others", () => {
    const jobs = new ReleasedJobs();
    let ran = false;
    jobs.atRelease("a", () => {
      throw new Error("x");
    });
    jobs.atRelease("a", () => void (ran = true));
    jobs.release("a");
    expect(ran).toBe(true);
  });
});

describe("script_helpers list in the queue", () => {
  test("a list resolves while a long edit holds the queue; a save waits", async () => {
    const queue = new EditQueue(() => {});
    const long = gate();
    const order: string[] = [];
    const edit = queue.run("a", "run_script", async () => {
      await long.promise;
      order.push("edit");
    });
    await tick();
    const listed = queue.run("b", "script_helpers", async () => void order.push("list"), {
      params: { action: "list" },
    });
    const saved = queue.run("c", "script_helpers", async () => void order.push("save"), {
      params: { action: "save" },
    });
    await listed;
    expect(order).toEqual(["list"]);
    long.open();
    await Promise.all([edit, saved]);
    expect(order).toEqual(["list", "edit", "save"]);
  });
});
