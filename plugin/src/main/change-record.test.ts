import { describe, expect, test } from "bun:test";
import {
  ChangeTracker,
  attachChanges,
  attachUnreliable,
  overlapNote,
  diffSnapshots,
  followPageSwitches,
  snapshotPage,
  type ChangeRecord,
  type SnapshotPage,
} from "./change-record";

const snap = (...ids: string[]) => new Set(ids);
const pageMap = (entries: Record<string, string[]>) =>
  new Map(Object.entries(entries).map(([page, ids]) => [page, new Set(ids)]));

/** A fake file: each page's current node ids, which a test mutates between snapshots. */
const makeFile = (initial: Record<string, string[]>) => {
  const live = new Map(Object.entries(initial).map(([page, ids]) => [page, new Set(ids)]));
  const pages = new Map<string, SnapshotPage>(
    Object.keys(initial).map((id) => [id, { id } as SnapshotPage])
  );
  return {
    live,
    page: (id: string) => pages.get(id)!,
    snapshot: async (page: SnapshotPage) => {
      const ids = live.get(page.id);
      if (!ids) throw new Error("page was removed");
      return new Set(ids);
    },
  };
};

/** A page of `branches` nodes with `leaves` children each; `reads()` counts `children` reads. */
const wideFakePage = (id: string, branches: number, leaves: number) => {
  let count = 0;
  const leafList = Array.from({ length: leaves }, (_, i) => ({ id: `${id}-leaf-${i}` }));
  const branchList = Array.from({ length: branches }, (_, b) => ({
    id: `${id}-b${b}`,
    get children() {
      count += 1;
      return leafList.map((leaf) => ({ id: `${leaf.id}-${b}` }));
    },
  }));
  const page = { id, loadAsync: async () => {}, children: branchList };
  return { page, reads: () => count };
};

describe("diffSnapshots", () => {
  test("a layer moved between two compared pages is neither created nor removed", () => {
    const record = diffSnapshots(
      pageMap({ p1: ["a", "moved"], p2: ["b"] }),
      pageMap({ p1: ["a"], p2: ["b", "moved", "new"] })
    );
    expect(record.created).toEqual(["new"]);
    expect(record.removed).toEqual([]);
    expect(record.counts).toEqual({ created: 1, changed: null, removed: 0 });
  });

  test("a layer moved to a page that wasn't compared still reads as removed", () => {
    // p2 has no before snapshot, so it is out of the compared scope.
    const record = diffSnapshots(
      pageMap({ p1: ["a", "moved"] }),
      pageMap({ p1: ["a"], p2: ["moved"] })
    );
    expect(record.removed).toEqual(["moved"]);
    expect(record.created).toEqual([]);
  });

  test("lists created and removed ids, and no changed list", () => {
    const record = diffSnapshots(pageMap({ p1: ["a", "b"] }), pageMap({ p1: ["b", "c"] }));
    expect(record.created).toEqual(["c"]);
    expect(record.removed).toEqual(["a"]);
    expect(record.changed).toEqual([]);
    expect(record.counts).toEqual({ created: 1, changed: null, removed: 1 });
    expect(record.truncated).toBe(false);
    expect(record.note).toContain("Figma doesn't report which existing layers a plugin changed");
    expect(record.note).toContain("Edits by other people during the job may be included.");
  });

  test("a layer created then deleted within the job reports neither", () => {
    const record = diffSnapshots(pageMap({ p1: ["a"] }), pageMap({ p1: ["a"] }));
    expect(record.created).toEqual([]);
    expect(record.removed).toEqual([]);
  });

  test("no note when nothing changed and nothing was skipped", () => {
    const record = diffSnapshots(pageMap({ p1: ["a"] }), pageMap({ p1: ["a"] }));
    expect(record.counts).toEqual({ created: 0, changed: null, removed: 0 });
    expect("note" in record).toBe(false);
    const skipped = diffSnapshots(pageMap({}), pageMap({}), {
      skipped: [{ pageId: "p9", reason: "unreadable" }],
    });
    expect(skipped.note).toContain("p9");
  });

  test("caps each list at 2000 ids and keeps the counts", () => {
    const made = Array.from({ length: 2500 }, (_, i) => `n${i}`);
    const record = diffSnapshots(pageMap({ p1: [] }), pageMap({ p1: made }));
    expect(record.created).toHaveLength(2000);
    expect(record.counts.created).toBe(2500);
    expect(record.truncated).toBe(true);
  });

  test("diffs every page present in both snapshots", () => {
    const record = diffSnapshots(
      pageMap({ p1: ["a"], p2: ["x"] }),
      pageMap({ p1: ["a", "b"], p2: [] })
    );
    expect(record.created).toEqual(["b"]);
    expect(record.removed).toEqual(["x"]);
  });

  test("names skipped pages and a slow snapshot in the note", () => {
    const record = diffSnapshots(pageMap({}), pageMap({}), {
      skipped: [{ pageId: "p9", reason: "too-large" }],
      elapsedMs: 2500,
    });
    expect(record.note).toContain("p9");
    expect(record.note).toContain("50,000");
    expect(record.note).toContain("2.5 s");
  });
});

describe("ChangeTracker", () => {
  // A manual switch starts the page's baseline; the guard's own switch to the same page must
  // wait for it, or a layer the job makes there is taken into the baseline.
  test("a second visit to a page waits for its first snapshot", async () => {
    const file = makeFile({ p1: ["a"], p2: ["x"] });
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const tracker = new ChangeTracker({
      snapshot: async (page) => {
        if (page.id === "p2") await gate;
        return file.snapshot(page);
      },
    });
    await tracker.begin(file.page("p1"));
    void tracker.visit(file.page("p2"));
    let second = false;
    const again = tracker.visit(file.page("p2")).then(() => {
      second = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(second).toBe(false);
    open();
    await again;
    file.live.get("p2")!.add("y");
    const record = await tracker.finish();
    expect(record.created).toEqual(["y"]);
  });

  test("diffs the start page across the job", async () => {
    const file = makeFile({ p1: ["a", "b"] });
    const tracker = new ChangeTracker({ snapshot: file.snapshot });
    await tracker.begin(file.page("p1"));
    file.live.get("p1")!.add("c");
    file.live.get("p1")!.delete("a");
    const record = await tracker.finish();
    expect(record.created).toEqual(["c"]);
    expect(record.removed).toEqual(["a"]);
  });

  test("a layer created then deleted in the job reports neither", async () => {
    const file = makeFile({ p1: ["a"] });
    const tracker = new ChangeTracker({ snapshot: file.snapshot });
    await tracker.begin(file.page("p1"));
    file.live.get("p1")!.add("tmp");
    file.live.get("p1")!.delete("tmp");
    const record = await tracker.finish();
    expect(record.created).toEqual([]);
    expect(record.removed).toEqual([]);
  });

  test("a page reached mid-job is diffed from the moment it is reached", async () => {
    const file = makeFile({ p1: ["a"], p2: ["x"] });
    const tracker = new ChangeTracker({ snapshot: file.snapshot });
    await tracker.begin(file.page("p1"));
    await tracker.visit(file.page("p2"));
    file.live.get("p2")!.add("y");
    file.live.get("p2")!.delete("x");
    await tracker.visit(file.page("p2")); // a second visit keeps the first "before"
    const record = await tracker.finish();
    expect(record.created).toEqual(["y"]);
    expect(record.removed).toEqual(["x"]);
  });

  test("an oversized page is skipped, with a note", async () => {
    const file = makeFile({ p1: ["a"] });
    const bigPage = wideFakePage("big", 100, 1000).page;
    const tracker = new ChangeTracker({
      snapshot: async (page) => (page.id === "big" ? snapshotPage(bigPage) : file.snapshot(page)),
    });
    await tracker.begin(file.page("p1"));
    await tracker.visit({ id: "big" } as SnapshotPage);
    file.live.get("p1")!.add("b");
    const record = await tracker.finish();
    expect(record.created).toEqual(["b"]);
    expect(record.note).toContain("big");
    expect(record.note).toContain("50,000");
  });

  test("adds the snapshot time to the note when it passes 2 s", async () => {
    const file = makeFile({ p1: ["a"] });
    let clock = 0;
    const tracker = new ChangeTracker({
      snapshot: async (page) => {
        clock += 1500;
        return file.snapshot(page);
      },
      now: () => clock,
    });
    await tracker.begin(file.page("p1"));
    const record = await tracker.finish();
    expect(record.note).toContain("3.0 s");
  });

  test("a page deleted mid-job reports its earlier layers as removed", async () => {
    const file = makeFile({ p1: ["a"], p2: ["x", "y"] });
    const tracker = new ChangeTracker({
      snapshot: file.snapshot,
      isRemoved: (page) => page.id === "p2",
    });
    await tracker.begin(file.page("p1"));
    await tracker.visit(file.page("p2"));
    file.live.delete("p2");
    const record = await tracker.finish();
    expect(record.removed).toEqual(["x", "y"]);
    expect(record.note).not.toContain("p2");
  });

  test("a page that cannot be read is skipped, not fatal", async () => {
    const tracker = new ChangeTracker({
      snapshot: async () => {
        throw new Error("gone");
      },
    });
    await tracker.begin({ id: "p1" } as SnapshotPage);
    const record = await tracker.finish();
    expect(record.created).toEqual([]);
    expect(record.note).toContain("p1");
  });
});

// A layer keeps its id when it moves, and only the touched pages are compared: one that came from
// another page looks exactly like a new one, and deleting it would lose existing work.
describe("layers moved between pages", () => {
  const run = async (pageIds: string[], edit: (live: Map<string, Set<string>>) => void) => {
    const doc = makeFile({ p1: ["a", "gone"], p2: ["existing"] });
    const tracker = new ChangeTracker({ snapshot: doc.snapshot, pageIds: () => pageIds });
    await tracker.begin(doc.page("p1"));
    edit(doc.live);
    return tracker.finish();
  };
  const moveIn = (live: Map<string, Set<string>>) => {
    live.get("p2")!.delete("existing");
    live.get("p1")!.add("existing");
  };

  test("with a page not compared, the record and the error say ids may be moved layers", async () => {
    const record = await run(["p1", "p2"], moveIn);
    expect(record.created).toEqual(["existing"]);
    expect(record.mayIncludeMoved).toBe(true);
    expect(record.note).toContain("moved in from another page");
    const failed = attachChanges({ error: "boom" }, record);
    const line = failed.error!.split("\n").find((l) => l.startsWith("Changes: "))!;
    expect(line).toContain("moved in from another page");
    expect(line).toContain("before deleting");
  });

  test("a layer moved away gets the same doubt", async () => {
    const record = await run(["p1", "p2"], (live) => {
      live.get("p1")!.delete("gone");
      live.get("p2")!.add("gone");
    });
    expect(record.removed).toEqual(["gone"]);
    expect(record.mayIncludeMoved).toBe(true);
    expect(record.note).toContain("moved away");
  });

  test("with every page compared, or nothing listed, there is no doubt to state", async () => {
    const one = await run(["p1"], (live) => live.get("p1")!.add("new"));
    expect(one.mayIncludeMoved).toBeUndefined();
    expect(attachChanges({ error: "boom" }, one).error).not.toContain("moved in");
    const none = await run(["p1", "p2"], () => {});
    expect(none.mayIncludeMoved).toBeUndefined();
  });

  // Both pages end up compared, but p2's first snapshot already lacks the layer that left it.
  test("a page first reached after the work began may be where a layer came from", async () => {
    const visitLate = async (untouched: boolean) => {
      const doc = makeFile({ p1: ["a"], p2: ["existing"] });
      const tracker = new ChangeTracker({
        snapshot: doc.snapshot,
        pageIds: () => ["p1", "p2"],
      });
      await tracker.begin(doc.page("p1"));
      await tracker.ready();
      if (!untouched) moveIn(doc.live);
      await tracker.visit(doc.page("p2"), { untouched });
      if (untouched) moveIn(doc.live);
      doc.live.get("p1")!.add("new");
      return tracker.finish();
    };
    const late = await visitLate(false);
    expect(late.created).toEqual(["existing", "new"]);
    expect(late.mayIncludeMoved).toBe(true);
    // Reached before any edit (an import's parent page), its snapshot is as good as the first.
    const early = await visitLate(true);
    expect(early.created).toEqual(["new"]);
    expect(early.mayIncludeMoved).toBeUndefined();
  });

  test("a page deleted during the job still counts as not compared", async () => {
    const pages = ["p1", "p2"];
    const record = await run(pages, (live) => {
      moveIn(live);
      pages.pop();
    });
    expect(record.mayIncludeMoved).toBe(true);
  });
});

// A list that may lack layers says so, even (above all) when it is empty.
describe("pages first compared part-way through", () => {
  /** A job on p1 whose `edit` runs after the work began; `pageIds` is the file's live list. */
  const run = async (
    initial: Record<string, string[]>,
    edit: (doc: ReturnType<typeof makeFile>, tracker: ChangeTracker) => Promise<void> | void,
    pageIds: (live: Map<string, Set<string>>) => string[] = (live) => [...live.keys()]
  ) => {
    const doc = makeFile(initial);
    const tracker = new ChangeTracker({
      snapshot: doc.snapshot,
      pageIds: () => pageIds(doc.live),
      isRemoved: (page) => !doc.live.has(page.id),
    });
    await tracker.begin(doc.page("p1"));
    await tracker.ready();
    await edit(doc, tracker);
    return tracker.finish();
  };

  test("layers on a page the job made are listed, also those added before it was current", async () => {
    const record = await run({ p1: ["a"] }, async (doc, tracker) => {
      doc.live.set("made", new Set(["early"]));
      await tracker.visit({ id: "made" });
      doc.live.get("made")!.add("later");
    });
    expect(record.created).toEqual(["early", "later"]);
    expect(record.mayBeIncomplete).toBeUndefined();
    expect(record.mayIncludeMoved).toBeUndefined();
  });

  test("an existing page reached after a deletion there flags the empty lists", async () => {
    const record = await run({ p1: ["a"], p2: ["x", "gone"] }, async (doc, tracker) => {
      doc.live.get("p2")!.delete("gone");
      await tracker.visit(doc.page("p2"));
    });
    expect(record.counts).toEqual({ created: 0, changed: null, removed: 0 });
    expect(record.mayBeIncomplete).toBe(true);
    expect(record.note).toContain("may be missing");
    const line = attachChanges({ error: "boom" }, record).error!.split("\n")[1]!;
    expect(line).toStartWith("Changes: created 0, removed 0");
    expect(line).toContain("may be missing");
  });

  // A script can load a page and edit it without making it current: nothing shows it did.
  test("a page never compared flags the lists, whether it was there, made or deleted", async () => {
    const edited = await run(
      { p1: ["a"], p2: ["x"] },
      (doc) => void doc.live.get("p2")!.delete("x")
    );
    expect(edited.mayBeIncomplete).toBe(true);
    expect(attachChanges({ error: "boom" }, edited).error).toContain("Changes: created 0");

    const made = await run({ p1: ["a"] }, (doc) => void doc.live.set("made", new Set(["f"])));
    expect(made.mayBeIncomplete).toBe(true);
    const gone = await run({ p1: ["a"], p2: ["x"] }, (doc) => void doc.live.delete("p2"));
    expect(gone.mayBeIncomplete).toBe(true);
  });

  test("a page list that can't be read makes a late page's lists incomplete", async () => {
    const record = await run(
      { p1: ["a"], p2: ["x"] },
      async (doc, tracker) => void (await tracker.visit(doc.page("p2"))),
      () => {
        throw new Error("no page list");
      }
    );
    expect(record.mayBeIncomplete).toBe(true);
  });

  test("a skipped page flags the lists, on the error too", async () => {
    const tracker = new ChangeTracker({ snapshot: async () => null, pageIds: () => ["p1"] });
    await tracker.begin({ id: "p1" });
    await tracker.ready();
    const record = await tracker.finish();
    expect(record.mayBeIncomplete).toBe(true);
    expect(attachChanges({ error: "boom" }, record).error).toContain("may be missing");
  });

  test("with every page compared from the start, there is nothing to flag", async () => {
    const only = await run({ p1: ["a"] }, () => {});
    expect(only.mayBeIncomplete).toBeUndefined();
    expect(only.note).toBeUndefined();
    expect(attachChanges({ error: "boom" }, only).error).toBe("boom");
    const early = await run({ p1: ["a"], p2: ["x"] }, (doc, tracker) =>
      tracker.visit(doc.page("p2"), { untouched: true })
    );
    expect(early.mayBeIncomplete).toBeUndefined();
  });
});

describe("followPageSwitches", () => {
  /** A fake `figma` with one currentpagechange listener slot. */
  const fakeFigma = (start: SnapshotPage) => {
    const listeners = new Set<() => void>();
    return {
      currentPage: start,
      on: (_type: "currentpagechange", cb: () => void) => void listeners.add(cb),
      off: (_type: "currentpagechange", cb: () => void) => void listeners.delete(cb),
      listeners,
      /** A switch made outside the script's guard: by hand, or the panel's "show nodes". */
      switchTo(page: SnapshotPage) {
        this.currentPage = page;
        for (const cb of listeners) cb();
      },
    };
  };

  test("a page switch that doesn't go through the guard is diffed", async () => {
    const file = makeFile({ p1: ["a"], p2: ["x"] });
    const figma = fakeFigma(file.page("p1"));
    const tracker = new ChangeTracker({ snapshot: file.snapshot });
    await tracker.begin(figma.currentPage);
    const stop = followPageSwitches(figma, tracker);
    figma.switchTo(file.page("p2"));
    file.live.get("p2")!.add("y");
    file.live.get("p2")!.delete("x");
    stop();
    expect(figma.listeners.size).toBe(0);
    const record = await tracker.finish();
    expect(record.created).toEqual(["y"]);
    expect(record.removed).toEqual(["x"]);
  });

  test("finish waits for a switched-to page's first snapshot", async () => {
    const file = makeFile({ p1: ["a"], p2: ["x"] });
    const figma = fakeFigma(file.page("p1"));
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const tracker = new ChangeTracker({
      snapshot: async (page) => {
        const ids = await file.snapshot(page);
        if (page.id === "p2") await slow;
        return ids;
      },
    });
    await tracker.begin(figma.currentPage);
    followPageSwitches(figma, tracker);
    figma.switchTo(file.page("p2"));
    file.live.get("p2")!.add("y");
    const record = tracker.finish();
    release();
    expect((await record).created).toEqual(["y"]);
  });

  test("the note says which pages are compared", async () => {
    const record = diffSnapshots(pageMap({ p1: ["a"] }), pageMap({ p1: ["a", "b"] }));
    expect(record.note).toContain(
      "Only the start page, the pages made current during the job and the page of an import's parent are compared"
    );
  });
});

describe("released jobs and notes", () => {
  const unreliable = {
    unreliable: true,
    note: "This job was released from the queue while still running; its changes can't be told apart from the next job's.",
  };

  // A caller that gets an error sees only its text, so the doubt is said there too.
  test("a released job's failure carries no ids and no Changes line, and says why", () => {
    const out = attachUnreliable({ type: "t", requestId: "r", error: "Cancelled by request" });
    expect(out.error).toBe(`Cancelled by request\n${unreliable.note}`);
    expect(out.changes).toEqual(unreliable);
  });

  test("a released job's success says the same in data.changes", () => {
    expect(attachUnreliable({ type: "t", requestId: "r", data: { ok: 1 } }).data).toEqual({
      ok: 1,
      changes: unreliable,
    });
    expect(attachUnreliable({ type: "t", requestId: "r", data: 5 }).data).toBe(5);
  });

  // A released script still running beside the next job can add layers the next job's snapshots
  // pick up, and its edits join that job's undo step.
  test("a job that ran beside a released one keeps its ids, marked unreliable", async () => {
    const file = makeFile({ p1: ["a"] });
    const tracker = new ChangeTracker({ snapshot: file.snapshot });
    tracker.markOverlapped(["req-9"]);
    await tracker.begin(file.page("p1"));
    const record = await tracker.finish();
    expect(record.unreliable).toBe(true);
    expect(record.created).toEqual([]);
    expect(record.note).toContain("req-9");
    expect(record.note).toContain("inspect the file before undoing");
    // A failure's line of ids says the doubt too.
    const withIds = { ...record, created: ["1:2"], counts: { ...record.counts, created: 1 } };
    const failed = attachChanges({ type: "t", requestId: "r", error: "boom" }, withIds);
    expect(failed.error).toContain("(ids: 1:2) (full list: get_job)\nUnreliable:");
    expect(failed.changes).toBe(withIds);
    // Nothing created or removed: the other job may still have edited what is there.
    const none = attachChanges({ type: "t", requestId: "r", error: "boom" }, record);
    expect(none.error).toMatch(/^boom\nUnreliable: .*inspect the file before undoing/);
  });

  test("a job that overlapped nothing carries no unreliable mark", async () => {
    const file = makeFile({ p1: ["a"] });
    const tracker = new ChangeTracker({ snapshot: file.snapshot });
    tracker.markOverlapped([]);
    await tracker.begin(file.page("p1"));
    expect("unreliable" in (await tracker.finish())).toBe(false);
  });

  test("with no record to give, the overlap is still said", () => {
    const out = attachUnreliable({ type: "t", requestId: "r", data: { ok: 1 } }, ["req-9"]);
    expect(out.data).toEqual({
      ok: 1,
      changes: { unreliable: true, overlapped: true, note: overlapNote(["req-9"]) },
    });
  });

  test("a failure with no record to give says the overlap in its text", () => {
    const out = attachUnreliable({ type: "t", requestId: "r", error: "boom" }, ["req-9"]);
    expect(out.error).toMatch(/^boom\nUnreliable: /);
    expect(out.changes).toMatchObject({ unreliable: true, overlapped: true });
  });

  test("a note added to the tracker always shows, even when nothing changed", async () => {
    const file = makeFile({ p1: ["a"] });
    const tracker = new ChangeTracker({ snapshot: file.snapshot });
    await tracker.begin(file.page("p1"));
    tracker.addNote("Page switches couldn't be followed.");
    expect((await tracker.finish()).note).toContain("Page switches couldn't be followed.");
  });

  test("stopping page following twice removes the listener once", () => {
    let offs = 0;
    const stop = followPageSwitches(
      { currentPage: { id: "p" }, on: () => {}, off: () => void (offs += 1) },
      new ChangeTracker({ snapshot: async () => new Set() })
    );
    stop();
    stop();
    expect(offs).toBe(1);
  });
});

describe("snapshotPage", () => {
  test("loads the page, then collects every node id, nested ones included", async () => {
    const calls: string[] = [];
    const page = {
      id: "p",
      loadAsync: async () => void calls.push("load"),
      get children() {
        calls.push("children");
        return [{ id: "1", children: [{ id: "3" }] }, { id: "2" }];
      },
    };
    expect(await snapshotPage(page)).toEqual(new Set(["1", "2", "3"]));
    expect(calls).toEqual(["load", "children"]);
  });

  test("an oversized page stops early and is skipped", async () => {
    const { page, reads } = wideFakePage("big", 100, 1000); // 100,100 nodes in all
    expect(await snapshotPage(page)).toBeNull();
    expect(reads()).toBeLessThan(100); // far fewer reads than a full walk of 100 branches' nodes
  });

  // With the flag on, Figma leaves hidden layers inside instances out of `children`: a script that
  // turned it on would otherwise seem to have removed them.
  test("hidden layers in instances are walked even when a script skips them, and its flag is kept", async () => {
    const host = { skipInvisibleInstanceChildren: true };
    const page = {
      id: "p",
      async loadAsync() {},
      get children() {
        return host.skipInvisibleInstanceChildren ? [{ id: "1" }] : [{ id: "1" }, { id: "hidden" }];
      },
    };
    expect(await snapshotPage(page, host)).toEqual(new Set(["1", "hidden"]));
    expect(host.skipInvisibleInstanceChildren).toBe(true);
  });

  test("a page of exactly 50,000 nodes is kept", async () => {
    const small = wideFakePage("ok", 1, 49_999).page; // 1 + 49,999 = 50,000
    expect((await snapshotPage(small))?.size).toBe(50_000);
  });
});

describe("attachChanges", () => {
  const record: ChangeRecord = diffSnapshots(pageMap({ p: ["a"] }), pageMap({ p: ["b", "c"] }));

  test("adds changes to an object data field", () => {
    const out = attachChanges({ type: "t", requestId: "r", data: { ok: true } }, record);
    expect(out.data).toEqual({ ok: true, changes: record });
  });

  test("leaves a non-object data field alone", () => {
    for (const data of [[1, 2], "text", 5, null]) {
      const out = attachChanges({ type: "t", requestId: "r", data }, record);
      expect(out.data).toEqual(data);
    }
  });

  test("failure text carries the counts and the first ids", () => {
    const out = attachChanges({ type: "t", requestId: "r", error: "boom" }, record);
    expect(out.error).toBe(
      "boom\nChanges: created 2, removed 1 (ids: b, c, a) (full list: get_job)"
    );
    // A relay from before jobs has no get_job to name.
    expect(attachChanges({ type: "t", requestId: "r", error: "boom" }, record, false).error).toBe(
      "boom\nChanges: created 2, removed 1 (ids: b, c, a)"
    );
  });

  test("a failure carries the full record as a structured changes field", () => {
    const many = Array.from({ length: 2500 }, (_, i) => `n${i}`);
    const big = diffSnapshots(pageMap({ p: [] }), pageMap({ p: many }));
    const out = attachChanges({ type: "t", requestId: "r", error: "boom" }, big);
    expect(out.changes).toBe(big);
    expect(out.changes!.created).toHaveLength(2000);
    expect(out.data).toBeUndefined();
  });

  test("failure text shows only the first 20 ids", () => {
    const many = Array.from({ length: 30 }, (_, i) => `n${i}`);
    const big = diffSnapshots(pageMap({ p: [] }), pageMap({ p: many }));
    const out = attachChanges({ type: "t", requestId: "r", error: "boom" }, big);
    expect(out.error).toContain("created 30, removed 0");
    expect(out.error).toContain("n19");
    expect(out.error).not.toContain("n20");
  });

  test("a failure with no changes adds no line", () => {
    const empty = diffSnapshots(pageMap({ p: ["a"] }), pageMap({ p: ["a"] }));
    const out = attachChanges({ type: "t", requestId: "r", error: "boom" }, empty);
    expect(out.error).toBe("boom");
    expect(out.changes).toBe(empty);
  });
});
