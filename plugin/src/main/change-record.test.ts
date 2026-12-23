import { describe, expect, spyOn, test } from "bun:test";
import {
  ChangeTracker,
  attachChanges,
  attachUnreliable,
  followPageSwitches,
  type ChangeRecord,
} from "./change-record";

/**
 * A fake file whose pages each hold the listed layers, and a job on page p1. `edit` runs after the
 * work began; the page sets it changes are what the next snapshot sees.
 */
const makeFile = (initial: Record<string, string[]>) => {
  const live = new Map<string, Set<string>>();
  const gates = new Map<string, Promise<void>>();
  const pages = new Map<string, any>();
  const add = (id: string, ids: string[]) => {
    live.set(id, new Set(ids));
    pages.set(id, {
      id,
      loadAsync: () => gates.get(id) ?? Promise.resolve(),
      get children() {
        if (!live.has(id)) throw new Error("page was removed");
        return [...live.get(id)!].map((node) => ({ id: node }));
      },
      get removed() {
        return !live.has(id);
      },
    });
    return pages.get(id);
  };
  for (const [id, ids] of Object.entries(initial)) add(id, ids);
  const root = {
    get children() {
      return [...live.keys()].map((id) => ({ id }));
    },
  };
  const tracker = new ChangeTracker({ root, skipInvisibleInstanceChildren: false } as any);
  return { live, gates, add, tracker, page: (id: string) => pages.get(id) };
};
type File = ReturnType<typeof makeFile>;

const record = async (
  initial: Record<string, string[]>,
  edit: (file: File) => unknown = () => {}
): Promise<ChangeRecord> => {
  const file = makeFile(initial);
  await file.tracker.begin(file.page("p1"));
  await edit(file);
  return file.tracker.finish();
};
const move = ({ live }: File, id: string, from: string, to: string) => {
  live.get(from)!.delete(id);
  live.get(to)!.add(id);
};
const failure = (changes: ChangeRecord, keepsJob?: boolean) =>
  attachChanges({ error: "boom" }, changes, keepsJob).error!;
const many = (count: number) => Array.from({ length: count }, (_, i) => `n${i}`);
const add =
  (...ids: string[]) =>
  (file: File) =>
    ids.forEach((id) => file.live.get("p1")!.add(id));

describe("what a job created and removed", () => {
  test("lists both, never what changed, and says what the lists can't show", async () => {
    const { note, ...lists } = await record({ p1: ["a", "b"] }, ({ live }) => {
      live.set("p1", new Set(["b", "c", "tmp"]));
      live.get("p1")!.delete("tmp");
    });
    expect(lists).toEqual({
      ...{ created: ["c"], changed: [], removed: ["a"], truncated: false },
      counts: { created: 1, changed: null, removed: 1 },
    });
    expect(note).toContain("Figma doesn't report which existing layers a plugin changed");
    expect(note).toContain("Edits by other people during the job may be included.");
    expect(note).toContain(
      "Only the start page, the pages made current during the job and the page of an import's parent are compared"
    );
  });

  test("with every page compared and nothing made or removed, there is nothing to say", async () => {
    const none = await record({ p1: ["a"] });
    expect(none).toEqual({
      ...{ created: [], changed: [], removed: [], truncated: false },
      counts: { created: 0, changed: null, removed: 0 },
    });
    expect(failure(none)).toBe("boom");
  });

  test("each list holds 2,000 ids, a failure's text 20; the counts are whole", async () => {
    const big = await record({ p1: [] }, add(...many(2500)));
    expect([big.created.length, big.counts.created, big.truncated]).toEqual([2000, 2500, true]);
    expect(failure(big)).toContain("created 2500, removed 0");
    expect(failure(big)).toMatch(/n18, n19\) \(full list/);
  });

  test("nested layers count; a page of 50,000 is read, one more is skipped before it is walked", async () => {
    const walk = async (branches: number, leaves: number) => {
      const file = makeFile({ p1: [] });
      let reads = 0;
      const branch = (b: number) => ({
        id: `b${b}`,
        get children() {
          reads++;
          return Array.from({ length: leaves }, (_, i) => ({ id: `${b}-${i}` }));
        },
      });
      const children = Array.from({ length: branches }, (_, b) => branch(b));
      const page: any = { id: "p1", loadAsync: async () => {}, children };
      await file.tracker.begin(page);
      page.children = [];
      const changes = await file.tracker.finish();
      return { reads, changes };
    };
    expect((await walk(1, 49_999)).changes.counts.removed).toBe(50_000);
    const { reads, changes } = await walk(100, 1000);
    expect(changes.counts.removed).toBe(0);
    expect(changes.note).toContain("Page p1 has more than 50,000 nodes and was skipped.");
    expect(changes.mayBeIncomplete).toBe(true);
    expect(failure(changes)).toContain("may be missing");
    expect(reads).toBeLessThan(100);
  });

  // With the flag on, Figma leaves hidden layers inside instances out of `children`: a script
  // that turned it on would otherwise seem to have removed them.
  test("hidden layers are read even when a script skips them, and its flag is kept", async () => {
    const host: any = { root: { children: [] }, skipInvisibleInstanceChildren: false };
    const page: any = {
      id: "p",
      async loadAsync() {},
      get children() {
        return host.skipInvisibleInstanceChildren ? [{ id: "1" }] : [{ id: "1" }, { id: "2" }];
      },
    };
    const tracker = new ChangeTracker(host);
    await tracker.begin(page);
    host.skipInvisibleInstanceChildren = true;
    expect((await tracker.finish()).removed).toEqual([]);
    expect(host.skipInvisibleInstanceChildren).toBe(true);
  });

  test("a slow snapshot, an unreadable page and an added note are said", async () => {
    let clock = 0;
    const spy = spyOn(Date, "now").mockImplementation(() => (clock += 1500));
    try {
      expect((await record({ p1: ["a"] })).note).toContain("took 3.0 s.");
    } finally {
      spy.mockRestore();
    }
    const unread = await record({ p1: ["a"], p2: [] }, async ({ tracker, page }) => {
      Object.defineProperty(page("p2"), "loadAsync", { value: () => Promise.reject(new Error()) });
      tracker.addNote("Page switches couldn't be followed.");
      await tracker.visit(page("p2"), { untouched: true });
    });
    expect(unread.note).toContain("Page p2 could not be read and was skipped.");
    expect(unread.note).toContain("Page switches couldn't be followed.");
  });
});

// A layer keeps its id when it moves, and only the touched pages are compared: one that came from
// another page looks exactly like a new one, and deleting it would lose existing work.
describe("several pages", () => {
  const TWO = { p1: ["a", "gone"], p2: ["old"] };
  const doubt = ({ mayIncludeMoved, mayBeIncomplete }: ChangeRecord) => [
    mayIncludeMoved ?? false,
    mayBeIncomplete ?? false,
  ];

  test("a page that was not compared puts every list, and every empty one, in doubt", async () => {
    const cases: Array<[(file: File) => unknown, string[], string[], boolean]> = [
      [(file) => move(file, "old", "p2", "p1"), ["old"], [], true],
      [(file) => move(file, "gone", "p1", "p2"), [], ["gone"], true],
      [(file) => file.live.get("p2")!.delete("old"), [], [], false],
      [(file) => file.live.delete("p2"), [], [], false],
      [(file) => file.add("made", ["f"]), [], [], false],
    ];
    for (const [edit, created, removed, moved] of cases) {
      const changes = await record(TWO, edit);
      expect(changes).toMatchObject({ created, removed });
      expect(doubt(changes)).toEqual([moved, true]);
      expect(changes.note).toContain("may be missing");
      const line = failure(changes).split("\n")[1];
      expect(line).toStartWith(`Changes: created ${created.length}, removed ${removed.length}`);
      expect(line).toContain("may be missing");
      expect(line.includes("moved in from another page")).toBe(moved);
      expect(line.includes("before deleting")).toBe(moved);
    }
  });

  test("a page reached before any edit is as good as the first; one reached later is in doubt", async () => {
    const visit = (untouched: boolean) => async (file: File) => {
      if (!untouched) move(file, "old", "p2", "p1");
      await file.tracker.visit(file.page("p2"), { untouched });
      if (untouched) move(file, "old", "p2", "p1");
      file.live.get("p2")!.add("new");
      await file.tracker.visit(file.page("p2")); // keeps the first "before"
    };
    const early = await record(TWO, visit(true));
    expect([early.created, early.removed, doubt(early)]).toEqual([["new"], [], [false, false]]);
    const late = await record(TWO, visit(false));
    expect([late.created, doubt(late)]).toEqual([
      ["old", "new"],
      [true, true],
    ]);
  });

  test("a page the job made has only new layers; a deleted one's layers are removed", async () => {
    const made = await record({ p1: ["a"] }, async ({ add, live, tracker }) => {
      await tracker.visit(add("made", ["early"]));
      live.get("made")!.add("later");
    });
    expect([made.created, doubt(made)]).toEqual([
      ["early", "later"],
      [false, false],
    ]);
    const deleted = await record(TWO, async ({ live, page, tracker }) => {
      await tracker.visit(page("p2"), { untouched: true });
      live.delete("p2");
    });
    expect(deleted.removed).toEqual(["old"]);
    expect(deleted.note).not.toContain("p2");
  });

  test("a page list that can't be read leaves the lists in doubt", async () => {
    const { page } = makeFile({ p1: ["a"] });
    const tracker = new ChangeTracker({ skipInvisibleInstanceChildren: false } as any);
    await tracker.begin(page("p1"));
    expect(doubt(await tracker.finish())).toEqual([false, true]);
  });

  /** A fake `figma` whose current page changes by hand. */
  const following = (file: File) => {
    const listeners = new Set<() => void>();
    const source: any = {
      currentPage: file.page("p1"),
      on: (_: string, run: () => void) => listeners.add(run),
      off: (_: string, run: () => void) => listeners.delete(run),
    };
    const stop = followPageSwitches(source, file.tracker);
    const switchTo = (id: string) => {
      source.currentPage = file.page(id);
      for (const run of listeners) run();
    };
    return { stop, switchTo, listeners };
  };

  // The guard's own switch to a page someone switched to must wait for its first snapshot, or a
  // layer the job makes there is taken into it.
  test("a switch by hand is followed, and every visit and the end wait for its snapshot", async () => {
    const file = makeFile({ p1: ["a"], p2: ["x"] });
    const { stop, switchTo, listeners } = following(file);
    await file.tracker.begin(file.page("p1"));
    let open!: () => void;
    file.gates.set("p2", new Promise<void>((resolve) => (open = resolve)));
    switchTo("p2");
    let [visited, finished] = [false, false];
    const again = file.tracker.visit(file.page("p2")).then(() => (visited = true));
    const finish = file.tracker.finish().then((changes) => ((finished = true), changes));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect([visited, finished]).toEqual([false, false]);
    void again.then(() => move(file, "a", "p1", "p2"));
    void again.then(() => file.live.get("p2")!.add("y"));
    open();
    expect((await finish).created).toEqual(["y"]);
    stop();
    expect(listeners.size).toBe(0);
  });
});

describe("on the response", () => {
  const changed = () =>
    record({ p1: ["a"] }, ({ live }) => void live.set("p1", new Set(["b", "c"])));

  test("a success carries the record in object data only; a failure beside it and in its text", async () => {
    const changes = await changed();
    expect(attachChanges({ data: { ok: true } }, changes).data).toEqual({ ok: true, changes });
    for (const data of [[1, 2], "text", 5, null]) {
      expect(attachChanges({ data }, changes)).toEqual({ data });
    }
    const line = "boom\nChanges: created 2, removed 1 (ids: b, c, a)";
    const failed = { error: `${line} (full list: get_job)`, changes };
    expect(attachChanges({ error: "boom" }, changes)).toEqual(failed);
    // A relay from before jobs has no get_job to name.
    expect(failure(changes, false)).toBe(line);
  });

  const RELEASED =
    "This job was released from the queue while still running; its changes can't be told apart from the next job's.";

  test("a released job answers with a note and no ids", () => {
    const changes = { unreliable: true, note: RELEASED } as const;
    const error = `Cancelled by request\n${RELEASED}`;
    expect(attachUnreliable({ error: "Cancelled by request" })).toEqual({ error, changes });
    expect(attachUnreliable({ data: { ok: 1 } }).data).toEqual({ ok: 1, changes });
    expect(attachUnreliable({ data: 5 }).data).toBe(5);
  });

  // A released script still running beside the next job can add layers its snapshots pick up, and
  // its edits join that job's undo step.
  test("a job that ran beside a released one says so, with ids, without, and without a record", async () => {
    const beside = (edit?: (file: File) => void) =>
      record({ p1: ["a"] }, (file) => {
        file.tracker.markOverlapped(["req-9"]);
        edit?.(file);
      });
    const quiet = await beside();
    expect(quiet).toMatchObject({ unreliable: true, overlapped: true, created: [] });
    expect(quiet.note).toContain("req-9");
    expect(quiet.note).toContain("inspect the file before undoing");
    expect(failure(quiet)).toMatch(/^boom\nUnreliable: .*inspect the file before undoing/);
    const busy = failure(await beside(add("1:2")));
    expect(busy).toContain("(ids: 1:2) (full list: get_job)\nUnreliable:");
    const alone = await record({ p1: [] }, ({ tracker }) => tracker.markOverlapped([]));
    expect(alone).not.toHaveProperty("unreliable");

    const { data } = attachUnreliable({ data: { ok: 1 } }, ["req-9"]) as any;
    const mark = { unreliable: true, overlapped: true };
    expect(data).toMatchObject({ ok: 1, changes: mark });
    expect(data.changes.note).toContain("req-9");
    const failed = attachUnreliable({ error: "boom" }, ["req-9"]);
    expect(failed.error).toMatch(/^boom\nUnreliable: /);
    expect(failed.changes).toMatchObject(mark);
  });
});
