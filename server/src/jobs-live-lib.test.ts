import { describe, expect, test } from "bun:test";
import {
  MANUAL,
  PREFIX,
  awaitKindScript,
  bareAwaitScript,
  cleanupScript,
  cleanupVerdict,
  otherRunsScript,
  dropVerdict,
  formatLine,
  reconnectVerdict,
  framesScript,
  guardApisScript,
  guardBasicsScript,
  guardedInspectScript,
  heldNamespaceScript,
  hungScript,
  isFinished,
  listNamesScript,
  manualChecklist,
  ratePerSecond,
  median,
  namesInOrder,
  normalizeResult,
  oneFrameScript,
  realFigmaScript,
  overheadScript,
  overheadVerdict,
  parseArgs,
  progressScript,
  redeclareScript,
  resolveRunning,
  runsInOrder,
  selectScenarios,
  silentScript,
  sleepScript,
  syncLoopScript,
  unguardedScript,
} from "../.smoke/jobs-live-lib.mjs";
import { unfinishedState } from "../.smoke/unfinished.mjs";

describe("parseArgs", () => {
  test("reads every flag", () => {
    const a = parseArgs([
      "--port",
      "1995",
      "--follower",
      "--baseline",
      "1994",
      "--file",
      "abc",
      "--only",
      "a,b",
      "--slow",
      "--wait-ms",
      "20000",
      "--manual",
      "x",
    ]);
    expect(a).toMatchObject({
      port: "1995",
      follower: true,
      baseline: "1994",
      file: "abc",
      only: ["a", "b"],
      slow: true,
      waitMs: 20000,
      manual: ["x"],
    });
  });

  test("uses the default port, and requires one otherwise", () => {
    expect(parseArgs([], { port: "1996" }).port).toBe("1996");
    expect(() => parseArgs([])).toThrow("--port is required");
  });

  test("rejects bad values", () => {
    expect(() => parseArgs(["--port"])).toThrow("needs a value");
    expect(() => parseArgs(["--port", "nope"])).toThrow("port number");
    expect(() => parseArgs(["--port", "1995", "--wait-ms", "5000"])).toThrow("10000 to 170000");
    expect(() => parseArgs(["--port", "1995", "--bogus"])).toThrow("unknown argument");
    expect(() => parseArgs(["--port", "1995", "--baseline", "1995"])).toThrow("different port");
  });

  test("--help and --list need no port", () => {
    expect(parseArgs(["--help"]).help).toBe(true);
    expect(parseArgs(["--list"]).list).toBe(true);
  });
});

describe("statistics", () => {
  test("median of odd, even and empty lists", () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNaN();
  });

  test("ratePerSecond is the average over the whole span, whatever one delivery's delay", () => {
    expect(ratePerSecond([0, 200, 400, 600, 800, 1000])).toBe(5);
    expect(ratePerSecond([1000, 0, 250, 400, 600, 800])).toBe(5);
    expect(ratePerSecond([0, 100, 200, 300])).toBe(10);
    expect(ratePerSecond([5])).toBe(0);
    expect(ratePerSecond([])).toBe(0);
  });

  test("runsInOrder rejects overlap and accepts touching runs", () => {
    expect(
      runsInOrder([
        { start: 10, end: 20 },
        { start: 0, end: 10 },
      ])
    ).toBe(true);
    expect(
      runsInOrder([
        { start: 0, end: 15 },
        { start: 10, end: 20 },
      ])
    ).toBe(false);
  });

  test("namesInOrder checks that one script's layers precede the other's", () => {
    const a = (i: number) => `${PREFIX}A-${i}`;
    const b = (i: number) => `${PREFIX}B-${i}`;
    expect(namesInOrder([a(0), a(1), b(0), b(1)], `${PREFIX}A`, `${PREFIX}B`)).toBe(true);
    expect(namesInOrder([a(0), b(0), a(1)], `${PREFIX}A`, `${PREFIX}B`)).toBe(false);
    expect(namesInOrder([a(0)], `${PREFIX}A`, `${PREFIX}B`)).toBe(true);
  });

  test("overheadVerdict fails above the limit", () => {
    expect(overheadVerdict(15, 6)).toEqual({ ok: true, delta: 9 });
    expect(overheadVerdict(17, 6).ok).toBe(false);
    expect(overheadVerdict(NaN, 6).ok).toBe(false);
  });
});

describe("result formatting", () => {
  test("formatLine is one line", () => {
    expect(formatLine("PASS", "x", "a\n  b")).toBe("PASS x a b");
    expect(formatLine("SKIP", "x")).toBe("SKIP x");
    expect(formatLine("FAIL", "x", "y".repeat(700)).length).toBeLessThan(620);
    expect(() => formatLine("MAYBE", "x")).toThrow();
  });

  test("normalizeResult parses the first text block and counts images", () => {
    const r = normalizeResult({
      content: [
        { type: "text", text: '{"state":"running"}' },
        { type: "text", text: "notice" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ],
    });
    expect(r.json).toEqual({ state: "running" });
    expect(r.isError).toBe(false);
    expect(r.images).toBe(1);
    expect(r.imageBytes).toEqual([3]);
    expect(
      normalizeResult({ isError: true, content: [{ type: "text", text: "Not run" }] })
    ).toMatchObject({
      isError: true,
      json: undefined,
      text: "Not run",
    });
  });

  test("isFinished", () => {
    expect(isFinished("cancelled")).toBe(true);
    expect(isFinished("queued")).toBe(false);
  });

  test("selectScenarios hides slow ones unless asked, and rejects unknown names", () => {
    const all = [{ name: "a" }, { name: "b", slow: true }];
    expect(selectScenarios(all, { only: [], slow: false }).map((s) => s.name)).toEqual(["a"]);
    expect(selectScenarios(all, { only: [], slow: true }).map((s) => s.name)).toEqual(["a", "b"]);
    expect(selectScenarios(all, { only: ["b"], slow: false }).map((s) => s.name)).toEqual(["b"]);
    expect(() => selectScenarios(all, { only: ["zzz"], slow: false })).toThrow("unknown scenario");
  });
});

describe("resolveRunning", () => {
  test("a running answer is resolved through get_job", async () => {
    const seen: string[] = [];
    const running = { isError: false, text: "", json: { state: "running", jobId: "j1" } };
    const out = await resolveRunning(running, async (id: string) => {
      seen.push(id);
      return { state: "done", data: { ok: true, value: { n: 1 }, changes: { created: [] } } };
    });
    expect(seen).toEqual(["j1"]);
    expect(out.json.value).toEqual({ n: 1 });
    expect(out.isError).toBe(false);
    expect(out.changes).toEqual({ created: [] });
  });

  test("a queued answer is followed the same way", async () => {
    const queued = { isError: false, text: "", json: { state: "queued", jobId: "j3" } };
    const out = await resolveRunning(queued, async () => ({ state: "done", data: { value: 2 } }));
    expect(out.json.value).toBe(2);
  });

  test("a job that failed comes back as an error with its text", async () => {
    const running = { isError: false, text: "", json: { state: "running", jobId: "j2" } };
    const out = await resolveRunning(running, async () => ({ state: "failed", error: "boom" }));
    expect(out.isError).toBe(true);
    expect(out.text).toBe("boom");
  });

  test("a finished answer is returned untouched and never calls get_job", async () => {
    const done = { isError: false, text: "", json: { ok: true, value: 1 } };
    const never = async () => {
      throw new Error("should not be called");
    };
    expect(await resolveRunning(done, never)).toBe(done);
    const err = { isError: true, text: "x", json: undefined };
    expect(await resolveRunning(err, never)).toBe(err);
  });
});

describe("manual checklist", () => {
  test("names are unique and each line is numbered", () => {
    const names = MANUAL.map((m) => m.name);
    expect(new Set(names).size).toBe(names.length);
    const lines = manualChecklist();
    expect(lines).toHaveLength(MANUAL.length);
    expect(lines[0]).toStartWith("1. MANUAL ");
    for (const m of MANUAL) expect(m.steps.length).toBeGreaterThan(20);
  });
});

describe("script sources", () => {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const compiles = (source: string, params: string[] = ["figma", "relay"]) =>
    new AsyncFunction(...params, source);

  test("every generated script compiles as an async function body", () => {
    const sources = [
      sleepScript("t", 1000),
      framesScript("t", `${PREFIX}x`, 10, 20),
      framesScript("t", `${PREFIX}x`, 10, 0),
      oneFrameScript("t", `${PREFIX}x`),
      listNamesScript(),
      cleanupScript(),
      progressScript("t", 1000, 20),
      silentScript("t", 1000),
      guardedInspectScript(),
      guardBasicsScript(),
      heldNamespaceScript("t", 1000),
      ...["promise-resolve", "get-node", "set-timeout-0", "set-timeout-20"].map((k) =>
        awaitKindScript("t", k, 1000)
      ),
      syncLoopScript("t", 1000, true),
      syncLoopScript("t", 1000, false),
      hungScript("t"),
      bareAwaitScript("t", 1000),
      overheadScript(10, 10),
      guardApisScript(),
      redeclareScript("function-relay"),
    ];
    for (const s of sources) expect(() => compiles(s)).not.toThrow();
  });

  test("scripts that declare their own figma compile only without it as a parameter", () => {
    for (const s of [
      unguardedScript("t", 1000),
      redeclareScript("const-figma"),
      realFigmaScript("t"),
    ]) {
      expect(() => compiles(s, [])).not.toThrow();
      expect(() => compiles(s, ["figma"])).toThrow(SyntaxError);
    }
  });

  test("const relay compiles with figma alone, not with both", () => {
    const s = redeclareScript("const-relay");
    expect(() => compiles(s, ["figma"])).not.toThrow();
    expect(() => compiles(s, ["figma", "relay"])).toThrow(SyntaxError);
  });

  test("an await-kind loop reads a figma property after its pause", () => {
    expect(awaitKindScript("t", "set-timeout-20", 1000)).toContain("figma.currentPage.name;");
    expect(sleepScript("t", 1000)).toContain("figma.currentPage.name;");
  });

  test("a job tag is the first line, inside the 120 characters the relay keeps as a preview", () => {
    for (const s of [sleepScript("tag1", 1), framesScript("tag1", `${PREFIX}n`, 1, 1)]) {
      expect(s.slice(0, 120)).toContain("JL:tag1");
    }
  });

  test("cleanup removes prefixed layers and leaves the others alone", async () => {
    const layer = (name: string) => ({
      name,
      removed: false,
      remove() {
        this.removed = true;
      },
    });
    const kids = [layer(`${PREFIX}a`), layer("Hero"), layer(`${PREFIX}b`), layer("JOBS-LIVE")];
    const figma = { currentPage: { children: kids } };
    const out = await compiles(cleanupScript())(figma, undefined);
    expect(out).toEqual({ removed: 2 });
    expect(kids.map((k) => k.removed)).toEqual([true, false, true, false]);
    const names = await compiles(listNamesScript())(figma, undefined);
    expect(names).toEqual([`${PREFIX}a`, `${PREFIX}b`]);
  });

  // Another run (a second client, or one that died) may have layers here too: they are its.
  test("cleanup leaves another run's layers, and lists them apart", async () => {
    expect(PREFIX).toMatch(/^JOBS-LIVE-[a-z0-9]{6,}-$/);
    const removed: string[] = [];
    const layer = (name: string) => ({ name, remove: () => removed.push(name) });
    const other = "JOBS-LIVE-otherrun-a";
    const figma = { currentPage: { children: [layer(other), layer(`${PREFIX}a`), layer("Hero")] } };
    expect(await compiles(otherRunsScript())(figma, undefined)).toEqual([other]);
    await compiles(cleanupScript())(figma, undefined);
    expect(removed).toEqual([`${PREFIX}a`]);
  });

  // Slides moves a script's new layers off the page into a slide.
  test("in Slides, listing and cleanup reach the layers inside each slide", async () => {
    const removed: string[] = [];
    const layer = (name: string) => ({ name, remove: () => removed.push(name) });
    const slide = { type: "SLIDE", name: "1", children: [layer("Hero"), layer(`${PREFIX}a`)] };
    const figma = {
      editorType: "slides",
      currentPage: {
        children: [{ type: "SLIDE_GRID", name: "grid" }],
        findAll: (match: (n: unknown) => boolean) => [slide].filter(match),
      },
    };
    expect(await compiles(listNamesScript())(figma, undefined)).toEqual([`${PREFIX}a`]);
    expect(await compiles(cleanupScript())(figma, undefined)).toEqual({ removed: 1 });
    expect(removed).toEqual([`${PREFIX}a`]);
  });

  test("bad script kinds are refused", () => {
    expect(() => awaitKindScript("t", "nope", 1)).toThrow("unknown await kind");
    expect(() => redeclareScript("nope")).toThrow("unknown redeclaration");
  });

  test("the overhead script keeps its frames in one named parent", () => {
    const source = overheadScript(5, 5);
    expect(source).toContain(JSON.stringify(`${PREFIX}overhead`));
    expect(source).toContain("parent.appendChild");
    expect(source).toContain("parent.remove()");
  });

  test("--baseline-file parses", () => {
    expect(parseArgs(["--port", "1995", "--baseline-file", "k"]).baselineFile).toBe("k");
  });
});

describe("cleanupVerdict", () => {
  test("a clean file passes", () => {
    expect(cleanupVerdict(0)).toEqual({ ok: true });
  });

  test("layers left over fail, counted", () => {
    const v = cleanupVerdict(3);
    expect(v.ok).toBe(false);
    expect(v.reason).toContain("3 JOBS-LIVE layers");
  });

  test("a sweep that couldn't read the file fails too: the fixture is unknown", () => {
    const v = cleanupVerdict(-1);
    expect(v.ok).toBe(false);
    expect(v.reason).toContain("could not be checked");
  });
});

describe("reconnectVerdict", () => {
  const poll = (keys: string[], connectedAt?: number) => ({ keys, connectedAt });

  test("passes when the file's own key disappears and comes back", () => {
    const v = reconnectVerdict("k1", [poll(["k1", "k2"], 1), poll(["k2"]), poll(["k1", "k2"], 9)]);
    expect(v.ok).toBe(true);
  });

  test("passes when its connection time changed between polls (a drop faster than a poll)", () => {
    expect(reconnectVerdict("k1", [poll(["k1"], 1), poll(["k1"], 5)]).ok).toBe(true);
  });

  test("fails when only another file stayed connected and the selected one never dropped", () => {
    const v = reconnectVerdict("k1", [poll(["k1", "k2"], 1), poll(["k1", "k2"], 1)]);
    expect(v.ok).toBe(false);
    expect(v.reason).toContain("never saw k1 disconnect");
  });

  test("fails when the file came back under another key, even with others still connected", () => {
    const v = reconnectVerdict("k1", [poll(["k1", "k2"], 1), poll(["k2"]), poll(["k2", "k9"])]);
    expect(v.ok).toBe(false);
    expect(v.reason).toContain("never came back");
    expect(v.reason).toContain("k2,k9");
  });

  test("a failed list_files poll is unknown, never an observed absence", () => {
    const failed = { keys: undefined, connectedAt: undefined };
    const v = reconnectVerdict("k1", [poll(["k1"], 1), failed, poll(["k1"], 1)]);
    expect(v.ok).toBe(false);
    expect(v.reason).toContain("never saw k1 disconnect");
    expect(v.reason).toContain("1 poll failed");
  });

  test("a failed poll between a real absence and the return doesn't hide either", () => {
    const failed = { keys: undefined };
    expect(reconnectVerdict("k1", [poll(["k1"], 1), poll([]), failed, poll(["k1"], 7)]).ok).toBe(
      true
    );
  });
});

describe("dropVerdict", () => {
  // Every event carries `at`, when the harness got it; `finishedAt` is the relay's own time.
  const poll = (at: number, keys: string[] | undefined, connectedAt?: number) => ({
    kind: "poll" as const,
    at,
    keys,
    connectedAt,
  });
  // `progressAt` and `lostAt`: when the relay last heard the script report, and when it lost the
  // job, by its own clock.
  const state = (at: number, s: string, progressAt?: number, lostAt?: number) => ({
    kind: "state" as const,
    at,
    state: s,
    ...(progressAt === undefined ? {} : { progressAt }),
    ...(lostAt === undefined ? {} : { lostAt }),
  });

  test("the file dropping before the relay finished the job, then done, passes", () => {
    const v = dropVerdict(
      "k1",
      [
        state(100, "running", 90),
        poll(200, ["k1"], 1),
        poll(900, []),
        poll(1000, ["k1"], 2),
        state(1200, "running", 1150),
        state(2000, "done"),
      ],
      1500
    );
    expect(v.ok).toBe(true);
  });

  test("a drop after the job finished, seen before get_job said so, is not a pass", () => {
    // Done at 1500 by the relay's clock; the harness saw the file gone at 1800 and done at 2000.
    const v = dropVerdict(
      "k1",
      [state(100, "running"), poll(200, ["k1"], 1), poll(1800, []), state(2000, "done")],
      1500
    );
    expect(v.ok).toBe(false);
    expect(v.reason).toContain("no drop was observed before the job finished");
  });

  test("without the relay's finish time only a lost reading counts", () => {
    const v = dropVerdict("k1", [state(100, "running"), poll(900, []), state(2000, "done")]);
    expect(v.ok).toBe(false);
    expect(v.reason).toContain("no drop was observed");
  });

  test("lost, then re-attached, then done passes: lost is recoverable", () => {
    const v = dropVerdict(
      "k1",
      [
        state(100, "running", 90),
        state(400, "lost", 90),
        state(900, "running", 90),
        state(1200, "running", 1100),
        state(2000, "done", 1800),
      ],
      1900
    );
    expect(v.ok).toBe(true);
  });

  test("a failed poll before the finish is not a drop", () => {
    const v = dropVerdict(
      "k1",
      [state(100, "running"), poll(200, ["k1"], 1), poll(800, undefined), state(2000, "done")],
      1500
    );
    expect(v.ok).toBe(false);
    expect(v.reason).toContain("no drop was observed");
  });

  test("a new connection time before the finish counts as a drop", () => {
    const v = dropVerdict(
      "k1",
      [
        state(50, "running", 40),
        poll(100, ["k1"], 1),
        poll(700, ["k1"], 4),
        state(900, "running", 850),
        state(2000, "done"),
      ],
      1500
    );
    expect(v.ok).toBe(true);
  });

  // The last report before the drop (380) is first seen after it: it proves nothing.
  test("a job that ends with no progress heard after the reconnect fails", () => {
    const v = dropVerdict(
      "k1",
      [
        state(100, "running", 90),
        state(400, "lost", 90),
        state(900, "running", 380),
        state(2000, "done"),
      ],
      1900
    );
    expect(v.ok).toBe(false);
    expect(v.reason).toContain("no progress was heard after the reconnect");
  });

  test("progress between the reconnect and the poll that saw it counts", () => {
    // Connected again at 700 by the relay's clock, progress at 800, the harness's poll at 900.
    const v = dropVerdict(
      "k1",
      [
        state(50, "running", 40),
        poll(100, ["k1"], 1),
        poll(900, ["k1"], 700),
        state(950, "running", 800),
        state(2000, "done", 800),
      ],
      1500
    );
    expect(v.ok).toBe(true);
  });

  test("a reconnect the relay timed before the finish counts, however late its poll came", () => {
    // Connected again at 320, progress at 350, done at 375 by the relay; the poll landed at 480.
    const events = [
      state(50, "running", 40),
      poll(100, ["k1"], 1),
      state(400, "done", 350),
      poll(480, ["k1"], 320),
    ];
    expect(dropVerdict("k1", events, 375).ok).toBe(true);
    // Connected again only after the finish: that drop proves nothing.
    const late = [...events.slice(0, 3), poll(480, ["k1"], 380)];
    expect(dropVerdict("k1", late, 375).ok).toBe(false);
  });

  test("a lost reading that arrives after the reconnect was seen keeps the reconnect's time", () => {
    // Back at 700 (seen at 750); get_job's "lost", sampled before that, lands at 800. Progress
    // came at 760, before any later poll.
    const v = dropVerdict(
      "k1",
      [
        state(50, "running", 40),
        poll(100, ["k1"], 1),
        poll(750, ["k1"], 700),
        state(800, "lost", 40, 600),
        poll(1000, ["k1"], 700),
        state(1050, "running", 760),
        state(2000, "done", 760),
      ],
      1500
    );
    expect(v.ok).toBe(true);
    // A second real drop shows a new connection time, and progress must follow that one.
    const twice = dropVerdict(
      "k1",
      [
        state(50, "running", 40),
        poll(100, ["k1"], 1),
        poll(750, ["k1"], 700),
        state(800, "lost", 760),
        poll(1000, ["k1"], 900),
        state(2000, "done", 760),
      ],
      1500
    );
    expect(twice.ok).toBe(false);
    // The same with neither drop sampled as `lost`: the last reconnect still decides.
    const unseen = (progressAt: number) =>
      dropVerdict(
        "k1",
        [
          state(50, "running", 40),
          poll(100, ["k1"], 1),
          poll(750, ["k1"], 700),
          poll(1000, ["k1"], 900),
          state(2000, "done", progressAt),
          poll(2100, ["k1"], 1600),
        ],
        1500
      );
    expect(unseen(760).ok).toBe(false);
    // A reconnect after the finish (1600) says nothing about the job.
    expect(unseen(950).ok).toBe(true);
    // A second outage seen as an absent file, back with no connection time: progress between the
    // two outages proves nothing.
    const absent = (progressAt: number) =>
      dropVerdict(
        "k1",
        [
          state(50, "running", 40),
          poll(100, ["k1"], 1),
          poll(750, ["k1"], 700),
          state(800, "running", 760),
          poll(900, []),
          poll(1000, ["k1"]),
          state(2000, "done", progressAt),
        ],
        1500
      );
    expect(absent(760).ok).toBe(false);
    expect(absent(1100).ok).toBe(true);
    // A poll delayed past the second loss (at 850) still shows the first connection: too old.
    const delayed = (progressAt: number) =>
      dropVerdict(
        "k1",
        [
          state(50, "running", 40),
          poll(100, ["k1"], 1),
          poll(750, ["k1"], 700),
          state(900, "lost", 760, 850),
          poll(950, ["k1"], 700),
          poll(1000, ["k1"]),
          state(2000, "done", progressAt),
        ],
        1500
      );
    expect(delayed(760).ok).toBe(false);
    expect(delayed(1100).ok).toBe(true);
    // The reconnect at 700 is known; a `lost` answer from before it (loss at 600) lands later.
    const lateLost = (progressAt: number) =>
      dropVerdict(
        "k1",
        [
          state(50, "running", 40),
          poll(100, ["k1"], 1),
          poll(750, ["k1"], 700),
          state(800, "lost", 40, 600),
          state(2000, "done", progressAt),
        ],
        1500
      );
    expect(lateLost(760).ok).toBe(true);
    expect(lateLost(650).ok).toBe(false);
    // The same, but the first poll to succeed already shows the reconnect, so only the loss time
    // tells it from the connection that dropped.
    const firstPoll = (progressAt: number, between: ReturnType<typeof poll>[] = []) =>
      dropVerdict(
        "k1",
        [
          state(50, "running", 40),
          poll(750, ["k1"], 700),
          ...between,
          state(800, "lost", 40, 600),
          state(2000, "done", progressAt),
        ],
        1500
      );
    expect(firstPoll(760).ok).toBe(true);
    expect(firstPoll(650).ok).toBe(false);
    // Gone again before the `lost` answer lands: that connection is over, and nothing shows the next.
    expect(firstPoll(760, [poll(780, [])]).ok).toBe(false);
    // The replacement socket (700) registers before the old one's close marks the job lost (730):
    // only progress after that loss came over the replacement.
    const lateClose = (progressAt: number) =>
      dropVerdict(
        "k1",
        [
          state(50, "running", 40),
          poll(750, ["k1"], 700),
          state(760, "lost", 40, 730),
          state(2000, "done", progressAt),
        ],
        1500
      );
    expect(lateClose(780).ok).toBe(true);
    expect(lateClose(720).ok).toBe(false);
  });

  test("a job still going at the cutoff is a timeout, not an end", () => {
    const v = dropVerdict("k1", [
      state(100, "running", 90),
      state(400, "lost", 90),
      state(900, "running", 850),
      state(180_000, "stalled", 950),
    ]);
    expect(v.ok).toBe(false);
    expect(v.reason).toContain("timed out with the job still stalled");
    expect(v.reason).not.toContain("ended");
  });

  test("a job still lost at the cutoff timed out: it could yet re-attach", () => {
    const v = dropVerdict("k1", [state(100, "running"), state(500, "lost")]);
    expect(v.ok).toBe(false);
    expect(v.reason).toContain("timed out with the job still lost");
    expect(v.reason).not.toContain("ended");
  });
});

describe("a probe's exit code", () => {
  const answer = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

  test("an answer that is still running or queued is not a pass", () => {
    expect(unfinishedState(answer({ state: "running", jobId: "j1" }))).toBe("running");
    expect(unfinishedState(answer({ state: "queued", jobId: "j1" }))).toBe("queued");
  });

  test("a finished answer, or data that only looks like one, passes", () => {
    expect(unfinishedState(answer({ ok: true, value: 1 }))).toBeUndefined();
    expect(unfinishedState(answer({ state: "running" }))).toBeUndefined();
    expect(unfinishedState(answer(null))).toBeUndefined();
    expect(unfinishedState({ content: [{ type: "text", text: "plain" }] })).toBeUndefined();
    expect(unfinishedState({ content: [{ type: "image", data: "" }] })).toBeUndefined();
  });
});
