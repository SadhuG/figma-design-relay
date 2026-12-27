import { describe, expect, test } from "bun:test";
import * as live from "../.smoke/jobs-live-lib.mjs";
import { unfinishedState } from "../.smoke/unfinished.mjs";

const { PREFIX } = live;

describe("the command line", () => {
  const parse = (line: string, ...rest: any[]) =>
    live.parseArgs(line.split(" ").filter(Boolean), ...rest);

  test("reads every flag, and needs a port unless it only prints", () => {
    const line =
      "--port 1995 --follower --baseline 1994 --file abc --only a,b --slow --wait-ms 20000";
    expect(parse(`${line} --manual x --baseline-file k`)).toMatchObject({
      ...{ port: "1995", follower: true, baseline: "1994", baselineFile: "k", file: "abc" },
      ...{ only: ["a", "b"], slow: true, waitMs: 20_000, manual: ["x"] },
    });
    expect(parse("", { port: "1996" }).port).toBe("1996");
    expect([parse("--help").help, parse("--list").list]).toEqual([true, true]);
  });

  test.each([
    ["", "--port is required"],
    ["--port", "needs a value"],
    ["--port nope", "port number"],
    ["--port 1995 --wait-ms 5000", "10000 to 170000"],
    ["--port 1995 --bogus", "unknown argument"],
    ["--port 1995 --baseline 1995", "different port"],
  ])("refuses %p", (line, says) => expect(() => parse(line)).toThrow(says));

  test("picks scenarios by name, or all but the slow ones", () => {
    const all = [{ name: "a" }, { name: "b", slow: true }];
    const pick = (only: string[], slow: boolean) =>
      live.selectScenarios(all, { only, slow }).map(({ name }: any) => name);
    expect([pick([], false), pick([], true), pick(["b"], false)]).toEqual([
      ["a"],
      ["a", "b"],
      ["b"],
    ]);
    expect(() => pick(["zzz"], false)).toThrow("unknown scenario");
  });

  test("the manual checklist numbers its uniquely named steps", () => {
    expect(new Set(live.MANUAL.map(({ name }: any) => name)).size).toBe(live.MANUAL.length);
    expect(live.manualChecklist()).toHaveLength(live.MANUAL.length);
    expect(live.manualChecklist()[0]).toStartWith("1. MANUAL ");
    for (const { steps } of live.MANUAL) expect(steps.length).toBeGreaterThan(20);
  });
});

describe("measuring", () => {
  test("medians, and rates over the whole span", () => {
    expect([live.median([5, 1, 3]), live.median([4, 1, 3, 2])]).toEqual([3, 2.5]);
    expect(live.median([])).toBeNaN();
    expect(live.ratePerSecond([1000, 0, 250, 400, 600, 800])).toBe(5);
    expect(live.ratePerSecond([0, 100, 200, 300])).toBe(10);
    expect([live.ratePerSecond([5]), live.ratePerSecond([])]).toEqual([0, 0]);
  });

  test("whether runs, or the layers two scripts made, are in order", () => {
    const run = (start: number, end: number) => ({ start, end });
    expect(live.runsInOrder([run(10, 20), run(0, 10)])).toBe(true);
    expect(live.runsInOrder([run(0, 15), run(10, 20)])).toBe(false);
    const inOrder = (names: string) =>
      live.namesInOrder(
        names.split(" ").map((n) => PREFIX + n),
        `${PREFIX}A`,
        `${PREFIX}B`
      );
    expect(["A-0 A-1 B-0 B-1", "A-0 B-0 A-1", "A-0"].map(inOrder)).toEqual([true, false, true]);
  });

  test("the guard's overhead has a limit", () => {
    expect(live.overheadVerdict(15, 6)).toEqual({ ok: true, delta: 9 });
    expect([live.overheadVerdict(17, 6).ok, live.overheadVerdict(NaN, 6).ok]).toEqual([
      false,
      false,
    ]);
  });
});

describe("reading results", () => {
  test("a report is one bounded line", () => {
    expect(live.formatLine("PASS", "x", "a\n  b")).toBe("PASS x a b");
    expect(live.formatLine("SKIP", "x")).toBe("SKIP x");
    expect(live.formatLine("FAIL", "x", "y".repeat(700)).length).toBeLessThan(620);
    expect(() => live.formatLine("MAYBE", "x")).toThrow();
  });

  test("a result's first text is its JSON; its images are counted", () => {
    const text = (value: string) => ({ type: "text", text: value });
    const image = { type: "image", data: "AAAA", mimeType: "image/png" };
    const running = { content: [text('{"state":"running"}'), text("notice"), image] };
    const read = { json: { state: "running" }, isError: false, images: 1, imageBytes: [3] };
    expect(live.normalizeResult(running)).toMatchObject(read);
    const failed = live.normalizeResult({ isError: true, content: [text("Not run")] });
    expect(failed).toMatchObject({ isError: true, json: undefined, text: "Not run" });
    expect(["cancelled", "queued"].map(live.isFinished)).toEqual([true, false]);
  });

  test("a call still in Figma is followed through get_job; a finished one is left alone", async () => {
    const follow = (json: object | undefined, job: object, isError = false) => {
      const seen: string[] = [];
      const result = { isError, text: "", json };
      const getJob = async (id: string) => (seen.push(id), job);
      return live.resolveRunning(result, getJob).then((out: any) => ({ out, seen, result }));
    };
    const data = { ok: true, value: 1, changes: { created: [] } };
    for (const state of ["running", "queued"]) {
      const { out, seen } = await follow({ state, jobId: "j1" }, { state: "done", data });
      expect(seen).toEqual(["j1"]);
      expect(out).toMatchObject({ isError: false, json: { value: 1 }, changes: { created: [] } });
    }
    const failed = await follow(
      { state: "running", jobId: "j" },
      { state: "failed", error: "boom" }
    );
    expect(failed.out).toMatchObject({ isError: true, text: "boom" });
    for (const [json, isError] of [
      [{ ok: true }, false],
      [undefined, true],
    ] as const) {
      const { out, seen, result } = await follow(json, {}, isError);
      expect(out).toBe(result);
      expect(seen).toEqual([]);
    }
  });

  test("a probe that ends while its call is still in Figma didn't pass", () => {
    const answer = (value: unknown) => ({
      content: [{ type: "text", text: JSON.stringify(value) }],
    });
    for (const state of ["running", "queued"]) {
      expect(unfinishedState(answer({ state, jobId: "j1" }))).toBe(state);
    }
    const others: any[] = [{ ok: true, value: 1 }, { state: "running" }, null].map(answer);
    others.push({ content: [{ type: "text", text: "plain" }] });
    others.push({ content: [{ type: "image", data: "" }] });
    for (const other of others) expect(unfinishedState(other)).toBeUndefined();
  });

  test("cleaning up passes only when a sweep saw nothing left", () => {
    expect(live.cleanupVerdict(0)).toEqual({ ok: true });
    expect(live.cleanupVerdict(3)).toMatchObject({ ok: false });
    expect(live.cleanupVerdict(3).reason).toContain("3 JOBS-LIVE layers");
    expect(live.cleanupVerdict(-1)).toMatchObject({ ok: false });
    expect(live.cleanupVerdict(-1).reason).toContain("could not be checked");
  });
});

describe("the scripts it sends", () => {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const compile = (source: string, params = ["figma", "relay"]) =>
    new AsyncFunction(...params, source);

  test("compile as run_script would, or fail where they redeclare its names", () => {
    const layer = `${PREFIX}x`;
    const kinds = ["promise-resolve", "get-node", "set-timeout-0", "set-timeout-20"];
    for (const source of [
      ...kinds.map((kind) => live.awaitKindScript("t", kind, 1000)),
      ...[live.framesScript("t", layer, 10, 20), live.framesScript("t", layer, 10, 0)],
      ...[live.syncLoopScript("t", 1000, true), live.syncLoopScript("t", 1000, false)],
      ...[live.sleepScript("t", 1000), live.oneFrameScript("t", layer), live.listNamesScript()],
      ...[live.cleanupScript(), live.progressScript("t", 1000, 20), live.silentScript("t", 1000)],
      ...[live.guardedInspectScript(), live.guardBasicsScript(), live.guardApisScript()],
      ...[live.heldNamespaceScript("t", 1000), live.hungScript("t"), live.overheadScript(10, 10)],
      ...[live.bareAwaitScript("t", 1000), live.redeclareScript("function-relay")],
    ]) {
      expect(() => compile(source)).not.toThrow();
    }
    const ownFigma = [live.unguardedScript("t", 1), live.redeclareScript("const-figma")];
    for (const source of [...ownFigma, live.realFigmaScript("t")]) {
      expect(() => compile(source, [])).not.toThrow();
      expect(() => compile(source, ["figma"])).toThrow(SyntaxError);
    }
    const ownRelay = live.redeclareScript("const-relay");
    expect(() => compile(ownRelay, ["figma"])).not.toThrow();
    expect(() => compile(ownRelay)).toThrow(SyntaxError);
    expect(() => live.awaitKindScript("t", "nope", 1)).toThrow("unknown await kind");
    expect(() => live.redeclareScript("nope")).toThrow("unknown redeclaration");
  });

  test("start with their job's tag, touch figma after a pause, and keep their frames together", () => {
    for (const source of [live.sleepScript("t1", 1), live.framesScript("t1", `${PREFIX}n`, 1, 1)]) {
      // The relay keeps 120 characters as a job's preview.
      expect(source.slice(0, 120)).toContain("JL:t1");
    }
    for (const s of [live.awaitKindScript("t", "set-timeout-20", 1), live.sleepScript("t", 1)]) {
      expect(s).toContain("figma.currentPage.name;");
    }
    const overhead = live.overheadScript(5, 5);
    const parent = JSON.stringify(`${PREFIX}overhead`);
    for (const part of [parent, "parent.appendChild", "parent.remove()"]) {
      expect(overhead).toContain(part);
    }
  });

  // Another run (a second client, or one that died) may have layers here too: they are its.
  test("clean up this run's layers only, wherever the editor put them", async () => {
    expect(PREFIX).toMatch(/^JOBS-LIVE-[a-z0-9]{6,}-$/);
    const names = [`${PREFIX}a`, "Hero", "JOBS-LIVE-otherrun-a", "JOBS-LIVE", `${PREFIX}b`];
    const removed: string[] = [];
    const layers = names.map((name) => ({ name, remove: () => removed.push(name) }));
    // Slides moves a script's new layers off the page into a slide.
    const slide = { type: "SLIDE", name: "1", children: layers };
    const slides = {
      children: [{ type: "SLIDE_GRID", name: "grid" }],
      findAll: (match: (node: unknown) => boolean) => [slide].filter(match),
    };
    for (const figma of [
      { currentPage: { children: layers } },
      { editorType: "slides", currentPage: slides },
    ]) {
      const run = (source: string) => compile(source)(figma, undefined);
      expect(await run(live.listNamesScript())).toEqual([`${PREFIX}a`, `${PREFIX}b`]);
      expect(await run(live.cleanupScript())).toEqual({ removed: 2 });
      expect(removed.splice(0)).toEqual([`${PREFIX}a`, `${PREFIX}b`]);
    }
    const page = { currentPage: { children: layers } };
    expect(await compile(live.otherRunsScript())(page, undefined)).toEqual([names[2]]);
  });
});

/** A list_files poll: "?" failed, "-" saw no file, "k1@5 k2" saw k1 connected at 5 and k2. */
const poll = (seen: string) => {
  const files = seen === "-" ? [] : seen.split(" ").map((file) => file.split("@"));
  const connectedAt = files.find(([key]) => key === "k1")?.[1];
  return {
    keys: seen === "?" ? undefined : files.map(([key]) => key),
    connectedAt: connectedAt === undefined ? undefined : Number(connectedAt),
  };
};

// [what happened, the polls, why it isn't a reconnect of k1 (none: it is)]
test.each<[string, string[], ...string[]]>([
  ["its key went and came back", ["k1@1 k2", "k2", "k1@9 k2"]],
  ["it dropped between two polls", ["k1@1", "k1@5"]],
  ["it went, a poll failed, and it came back", ["k1@1", "-", "?", "k1@7"]],
  ["it never dropped", ["k1@1 k2", "k1@1 k2"], "never saw k1 disconnect"],
  ["a poll failed", ["k1@1", "?", "k1@1"], "never saw k1 disconnect", "1 poll failed"],
  ["it came back under another key", ["k1@1 k2", "k2", "k2 k9"], "never came back", "k2,k9"],
])("reconnecting: %s", (_name, polls, ...reasons) => {
  const verdict = live.reconnectVerdict("k1", polls.map(poll));
  expect(verdict.ok).toBe(reasons.length === 0);
  for (const reason of reasons) expect(verdict.reason).toContain(reason);
});

/**
 * What the harness saw, one event per part: "750 poll k1@700" (see `poll`), or "800 lost 40 600",
 * a job's state with when the relay last heard its script report and when it lost it. The first
 * number is when the harness got it; the others are the relay's clock.
 */
const events = (line: string) =>
  line.split(", ").map((part) => {
    const [at, what, ...rest] = part.split(" ");
    if (what === "poll") return { kind: "poll", at: Number(at), ...poll(rest.join(" ")) };
    const [progressAt, lostAt] = rest.map(Number);
    return {
      ...{ kind: "state", at: Number(at), state: what },
      ...(progressAt === undefined ? {} : { progressAt }),
      ...(lostAt === undefined ? {} : { lostAt }),
    };
  });

const START = "50 running 40, 100 poll k1@1";
const BACK = `${START}, 750 poll k1@700`;
const NO_DROP = "no drop was observed";
const NO_PROGRESS = "no progress was heard after the reconnect";
const OUTAGES = `${BACK}, 800 running 760, 900 poll -, 1000 poll k1`;
const DELAYED = `${BACK}, 900 lost 760 850, 950 poll k1@700, 1000 poll k1`;
const LATE_LOST = `${BACK}, 800 lost 40 600`;
const FIRST_POLL = "50 running 40, 750 poll k1@700";

describe("a job that survived a drop: k1 dropped before it finished, then it reported again", () => {
  // [what happened, the events, when the relay finished the job, why it isn't one]
  test.each<[string, string, number | undefined, string?]>([
    [
      "the file went and came back, then done",
      "100 running 90, 200 poll k1@1, 900 poll -, 1000 poll k1@2, 1200 running 1150, 2000 done",
      1500,
    ],
    [
      "it dropped only after the finish",
      "100 running, 200 poll k1@1, 1800 poll -, 2000 done",
      1500,
      NO_DROP,
    ],
    [
      "no finish time: only a lost reading counts",
      "100 running, 900 poll -, 2000 done",
      undefined,
      NO_DROP,
    ],
    [
      "lost, back, reporting, done",
      "100 running 90, 400 lost 90, 900 running 90, 1200 running 1100, 2000 done 1800",
      1900,
    ],
    [
      "a failed poll is no drop",
      "100 running, 200 poll k1@1, 800 poll ?, 2000 done",
      1500,
      NO_DROP,
    ],
    ["a new connection time is one", `${START}, 700 poll k1@4, 900 running 850, 2000 done`, 1500],
    [
      "its last report from before the drop arrives after it",
      "100 running 90, 400 lost 90, 900 running 380, 2000 done",
      1900,
      NO_PROGRESS,
    ],
    [
      "progress before the poll that saw it back",
      `${START}, 900 poll k1@700, 950 running 800, 2000 done 800`,
      1500,
    ],
    ["a reconnect before the finish, polled late", `${START}, 400 done 350, 480 poll k1@320`, 375],
    ["a reconnect after the finish", `${START}, 400 done 350, 480 poll k1@380`, 375, ""],
    [
      "a lost reading from before the reconnect",
      `${LATE_LOST}, 1000 poll k1@700, 1050 running 760, 2000 done 760`,
      1500,
    ],
    [
      "two drops, progress between them",
      `${BACK}, 800 lost 760, 1000 poll k1@900, 2000 done 760`,
      1500,
      "",
    ],
    [
      "two unsampled drops, the same",
      `${BACK}, 1000 poll k1@900, 2000 done 760, 2100 poll k1@1600`,
      1500,
      "",
    ],
    [
      "two unsampled drops, then progress",
      `${BACK}, 1000 poll k1@900, 2000 done 950, 2100 poll k1@1600`,
      1500,
    ],
    ["two outages, progress between them", `${OUTAGES}, 2000 done 760`, 1500, ""],
    ["two outages, then progress", `${OUTAGES}, 2000 done 1100`, 1500],
    ["a poll delayed past the second loss", `${DELAYED}, 2000 done 760`, 1500, ""],
    ["the same, then progress", `${DELAYED}, 2000 done 1100`, 1500],
    ["a late lost answer, then progress", `${LATE_LOST}, 2000 done 760`, 1500],
    ["a late lost answer, no progress since", `${LATE_LOST}, 2000 done 650`, 1500, ""],
    [
      "the first poll already back, then progress",
      `${FIRST_POLL}, 800 lost 40 600, 2000 done 760`,
      1500,
    ],
    ["the same without progress since", `${FIRST_POLL}, 800 lost 40 600, 2000 done 650`, 1500, ""],
    ["the same, gone again", `${FIRST_POLL}, 780 poll -, 800 lost 40 600, 2000 done 760`, 1500, ""],
    // The new socket (700) registers before the old one's close marks the job lost (730).
    [
      "the old socket closing late, then progress",
      `${FIRST_POLL}, 760 lost 40 730, 2000 done 780`,
      1500,
    ],
    ["the same, progress before that", `${FIRST_POLL}, 760 lost 40 730, 2000 done 720`, 1500, ""],
    [
      "still going at the cutoff",
      "100 running 90, 400 lost 90, 900 running 850, 180000 stalled 950",
      undefined,
      "timed out with the job still stalled",
    ],
    [
      "still lost at the cutoff",
      "100 running, 500 lost",
      undefined,
      "timed out with the job still lost",
    ],
  ])("%s", (_name, ...[line, finishedAt, reason]) => {
    const verdict = live.dropVerdict("k1", events(line), finishedAt);
    expect(verdict.ok).toBe(reason === undefined);
    if (reason) expect(verdict.reason).toContain(reason);
    if (reason?.startsWith("timed out")) expect(verdict.reason).not.toContain("ended");
  });
});
