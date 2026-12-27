import { describe, expect, test } from "bun:test";
import { errorOf, startRelay } from "../testing/harness.js";
import { NO_STORED_JOB_CODE, type BridgeResponse, type ListedFile } from "../types.js";
import { searchAcrossFiles, type SearchIo } from "./index.js";
import { mergeSearchResults, type FileHit, type FileOutcome } from "./merge.js";
import { selectSearchFiles } from "./select-files.js";

const file = (fileKey: string, fileName: string, editorType = "figma"): ListedFile =>
  ({ fileKey, fileName, editorType, session: `s-${fileKey}` }) as ListedFile;
const system = file("k-sys", "Acme Design System");
const checkout = file("k-co", "Checkout Screens");
const onboarding = file("k-on", "Onboarding");
const board = file("k-fj", "Q3 Brainstorm", "figjam");
const deck = file("k-sl", "Pitch", "slides");
const named = ({ fileKey, fileName }: ListedFile) => ({ fileKey, fileName });
const keys = (files: Array<{ fileKey?: string }>) => files.map((each) => each.fileKey);

describe("selectSearchFiles", () => {
  const relayKey = "relay-mhx2k3-ab12cd34";
  const legacy = { fileKey: "k-old", fileName: "Old Plugin File" };
  const twins = [file("u1", "Untitled"), file("u2", "Untitled")];
  test.each<[string, any[], string[] | undefined, string[], string[]]>([
    [
      "design files only",
      [system, board, checkout, deck],
      undefined,
      ["k-sys", "k-co"],
      ["Q3 Brainstorm", "Pitch"],
    ],
    [
      "Dev Mode and no editor",
      [file("k-dev", "Handoff", "dev"), legacy],
      undefined,
      ["k-dev", "k-old"],
      [],
    ],
    ["nothing connected", [], undefined, [], []],
    ["a name, any case, trimmed", [system, checkout], ["  acme design SYSTEM "], ["k-sys"], []],
    ["a fileKey", [system, checkout], ["k-co"], ["k-co"], []],
    ["every file sharing a name", [...twins, system], ["untitled"], ["u1", "u2"], []],
    ["a file named twice, once", [system], ["Acme Design System", "k-sys"], ["k-sys"], []],
    ["connection order", [system, checkout], ["Checkout Screens", "k-sys"], ["k-sys", "k-co"], []],
    ["a missing name once", [system], ["Foo", " foo "], [], ["Foo"]],
    ["a named FigJam board", [board], ["Q3 Brainstorm"], [], ["Q3 Brainstorm"]],
    [
      "what is left out, in the order it was named",
      [board, system, deck],
      ["Pitch", "Missing", "Q3 Brainstorm", "Acme Design System"],
      ["k-sys"],
      ["Pitch", "Missing", "Q3 Brainstorm"],
    ],
    // A reserved relay key names one document, never a file displayed under that text.
    [
      "a closed relay- key",
      [file("k", relayKey), system],
      [` ${relayKey} `],
      [],
      [` ${relayKey} `],
    ],
    [
      "a closed -w key",
      [file("k", "AbCdEfGhIjKlMnOpQrStUv-wq7z0")],
      ["AbCdEfGhIjKlMnOpQrStUv-wq7z0"],
      [],
      ["AbCdEfGhIjKlMnOpQrStUv-wq7z0"],
    ],
    [
      "an open relay- key",
      [file(relayKey, "Kit"), file("k", relayKey)],
      [` ${relayKey}`],
      [relayKey],
      [],
    ],
  ])("%s", (_name, connected, files, selected, skipped) => {
    const result = selectSearchFiles(connected, { files });
    expect(keys(result.selected)).toEqual(selected);
    expect(result.skipped.map((each) => each.fileName)).toEqual(skipped);
  });

  test("each reason says what is open, or what to do", () => {
    const reason = (connected: ListedFile[], files?: string[]) =>
      selectSearchFiles(connected, { files }).skipped[0].reason;
    expect(reason([system, checkout], ["nope"])).toBe(
      'Not open with the plugin. Open files: "Acme Design System" (fileKey: k-sys), "Checkout Screens" (fileKey: k-co).'
    );
    expect(reason([], ["nope"])).toBe(
      "Not open with the plugin. No files are open with the plugin."
    );
    expect(reason([board])).toMatch(/a FigJam board.*Open a design file.*pass it as `fileKey`/);
    expect(reason([deck])).toContain("a Slides deck");
  });
});

const SCOPES = ["components and component instances on the current page", "published variables"];
const answered = (from: ListedFile, results: FileHit[], extra: object = {}): FileOutcome => ({
  file: from,
  result: { results, searched: SCOPES, ...extra },
});
const hit = (id: string, extra: Partial<FileHit> = {}): FileHit => ({
  ...{ id, name: "Button", kind: "componentSet", key: "btn", score: 1 },
  ...extra,
});
const component = (name: string, extra: Partial<FileHit> = {}): FileHit =>
  hit(name, { name, kind: "component", key: name, ...extra });
const mergeOf = (outcomes: FileOutcome[], extra: object = {}) =>
  mergeSearchResults({ outcomes, skipped: [], ...extra });

describe("mergeSearchResults", () => {
  const remote = { remote: true };

  test("one entry per component, pointing at the original, the other files under alsoIn", () => {
    const merged = mergeOf([
      answered(checkout, [hit("5:1", { ...remote, score: 3 })]),
      answered(system, [hit("1:1")]),
      answered(onboarding, [hit("7:1", remote)]),
    ]);
    const alsoIn = [
      { ...named(checkout), id: "5:1" },
      { ...named(onboarding), id: "7:1" },
    ];
    expect(merged.results).toEqual([{ ...hit("1:1", { score: 3 }), ...named(system), alsoIn }]);
  });

  test("points at the first file's copy when no open file holds the original", () => {
    const copies = [checkout, onboarding].map((from) =>
      answered(from, [hit(from.fileKey, remote)])
    );
    expect(mergeOf(copies).results).toEqual([
      {
        ...hit("k-co", remote),
        ...named(checkout),
        alsoIn: [{ ...named(onboarding), id: "k-on" }],
      },
    ]);
  });

  test("never merges hits without a key, the same key of another kind, or a file with itself", () => {
    const unkeyed = hit("9:1", { key: undefined });
    const { results } = mergeOf([
      answered(system, [hit("1:1"), unkeyed]),
      answered(checkout, [hit("2:2", { kind: "component" }), unkeyed]),
      answered(system, [hit("s1", remote)]),
    ]);
    expect(results.map((each) => `${each.fileKey}/${each.id}`).sort()).toEqual([
      ...["k-co/2:2", "k-co/9:1", "k-sys/1:1", "k-sys/9:1"],
    ]);
    expect(results.every((each) => each.alsoIn === undefined)).toBe(true);
  });

  test("orders by score, then originals before library copies, then name as the plugin does", () => {
    const hits = [
      component("Zeta"),
      component("Alpha", remote),
      component("apple"),
      component("Top", { score: 2 }),
      component("Banana"),
    ];
    const { results } = mergeOf([answered(system, hits)]);
    expect(results.map((each) => each.name)).toEqual(["Top", "apple", "Banana", "Zeta", "Alpha"]);
  });

  const abc = ["A", "B", "C"].map((name) => component(name));
  const many = Array.from({ length: 51 }, (_, index) => component(`N${index}`));
  test.each<[string, FileOutcome[], number | undefined, number, number | undefined, string]>([
    ["over the limit", [answered(system, abc)], 2, 2, 3, "Only the 2 strongest of 3 hits"],
    ["nothing cut", [answered(system, abc)], 3, 3, undefined, "Only each file's current page"],
    [
      "the default limit",
      [answered(system, many)],
      undefined,
      50,
      51,
      "Only the 50 strongest of 51",
    ],
    [
      "cut by its plugin",
      [answered(system, abc, { total: 120 })],
      3,
      3,
      120,
      "Only the 3 strongest of 120 hits",
    ],
    [
      "one of several cut by its plugin",
      [answered(system, abc, { total: 120 }), answered(checkout, [])],
      2,
      2,
      120,
      "Only the 2 strongest of at least 120 hits",
    ],
  ])("caps %s and says so", (_name, outcomes, limit, count, total, note) => {
    const merged = mergeOf(outcomes, { limit });
    expect([merged.results.length, merged.total]).toEqual([count, total]);
    expect(merged.note).toContain(note);
    expect(merged.note.includes("strongest")).toBe(total !== undefined);
  });

  test.each<[string, Partial<FileOutcome>, RegExp]>([
    [
      "a dropped socket",
      { error: "Plugin disconnected: x (k)" },
      /^Plugin disconnected: x \(k\) Run the plugin in that file again, then retry\.$/,
    ],
    [
      "no plugin",
      { error: 'No plugin connected for fileKey "k-co".' },
      /Run the plugin in that file again, then retry\.$/,
    ],
    // allPages on a large file can cause a timeout, so it also suggests a lighter search.
    ["a timeout", { error: "Request timed out (3 minutes)" }, /Run the plugin.*without allPages/],
    ["an aborted request", { error: "The operation was aborted due to timeout" }, /Run the plugin/],
    ["an outdated plugin", { error: "Unknown request type: search" }, /Rebuild the plugin/],
    [
      "a refusal that already says what to do",
      { error: "It disconnected. Relaunch it, then retry." },
      /^It disconnected\. Relaunch it, then retry\.$/,
    ],
    ["any other error", { error: "boom" }, /^boom$/],
    ["another shape", { result: { hits: [] } }, /cannot read\. Rebuild/],
    ["no result", {}, /cannot read\. Rebuild/],
    ["a null hit", { result: { results: [null], searched: [] } }, /Rebuild/],
    [
      "a hit's field of the wrong type",
      { result: { results: [{ ...abc[0], score: "1" }], searched: [] } },
      /Rebuild/,
    ],
  ])("skips a file after %s, with the next step", (_name, outcome, reason) => {
    const before = { ...named(board), reason: "Skipped: a FigJam board." };
    const merged = mergeOf([answered(system, [hit("1:1")]), { file: checkout, ...outcome }], {
      skipped: [before],
    });
    expect(merged.results).toHaveLength(1);
    expect(merged.files).toEqual({
      searched: [named(system)],
      skipped: [before, { ...named(checkout), reason: expect.stringMatching(reason) }],
    });
    expect(merged.note).toContain("files.skipped");
  });

  test("throws when no file answered, naming every file's reason", () => {
    const skipped = [{ fileName: "Q3 Brainstorm", reason: "Skipped: a FigJam board." }];
    expect(() => mergeOf([{ file: checkout, error: "Request timed out" }], { skipped })).toThrow(
      /No file could be searched.*Q3 Brainstorm.*FigJam.*Checkout Screens.*timed out/s
    );
    expect(() => mergeOf([])).toThrow(/No plugin connected/);
  });

  test("reports libraryError once, each scope once, and instance errors by file", () => {
    const broken = (from: ListedFile) =>
      answered(from, [], { libraryError: "needs a plan", instanceError: `${from.fileKey} broke` });
    const two = mergeOf([broken(system), broken(checkout)]);
    expect(two).toMatchObject({ libraryError: "needs a plan", searched: SCOPES });
    expect(two.note).toContain("allPages: true");
    expect(two.instanceErrors).toEqual([
      { fileName: "Acme Design System", message: "k-sys broke" },
      { fileName: "Checkout Screens", message: "k-co broke" },
    ]);
    expect(two).not.toHaveProperty("instanceError");
    const one = mergeOf([broken(system)], { allPages: true });
    expect(one.instanceError).toBe("k-sys broke");
    expect(one).not.toHaveProperty("instanceErrors");
    expect(one.note).not.toContain("allPages: true");
  });
});

const ok = (data: unknown, extra: object = {}): BridgeResponse => ({
  ...{ type: "search_design_system", requestId: "r", data },
  ...extra,
});
const empty = { results: [], searched: SCOPES };
type Sent = { fileKey: string; params: unknown; options: unknown };

/** A relay with `files` open. As the bridge does, a pinned answer names the pin it was sent to. */
const relayWith = (
  files: ListedFile[],
  reply: (fileKey: string, storedOnly: boolean) => BridgeResponse = () => ok(empty)
) => {
  const sent: Sent[] = [];
  const io: SearchIo = {
    listFiles: async () => files,
    send: async (params, fileKey, options) => {
      sent.push({ fileKey, params, options });
      const answer = reply(fileKey, options?.storedOnly === true);
      return options?.session ? { fileKey, session: options.session, ...answer } : answer;
    },
  };
  const search = (args: object = {}) => searchAcrossFiles(io, { query: "button", ...args });
  const failure = async (args?: object) =>
    ((await search(args).catch((err: Error) => err)) as Error).message;
  return { sent, search, failure };
};

describe("searchAcrossFiles over the open files", () => {
  test("sends today's request to each design file, pinned to the session it was listed under", async () => {
    const { sent, search } = relayWith([system, checkout, board]);
    const result = await search({ limit: 5, allPages: true });
    const params = { query: "button", limit: 5, allPages: true };
    expect(sent).toEqual([
      { fileKey: "k-sys", params, options: { exact: true, session: "s-k-sys" } },
      { fileKey: "k-co", params, options: { exact: true, session: "s-k-co" } },
    ]);
    expect(result.files.searched).toEqual([named(system), named(checkout)]);
    expect(result.files.skipped.map((each) => each.fileName)).toEqual(["Q3 Brainstorm"]);
    expect(result).not.toHaveProperty("duplicate");
    expect(result).not.toHaveProperty("notice");
  });

  test("searches only the files named, and says why a lone board was not", async () => {
    const { sent, search } = relayWith([system, checkout]);
    await search({ files: ["acme design system"] });
    expect(keys(sent)).toEqual(["k-sys"]);
    expect(await relayWith([board]).failure()).toMatch(/Q3 Brainstorm.*FigJam board/);
  });

  test("a listed file without a session is skipped, not sent", async () => {
    const { session: _session, ...unpinned } = checkout;
    const { sent, search } = relayWith([system, unpinned]);
    const { files } = await search();
    expect(keys(sent)).toEqual(["k-sys"]);
    expect(files.skipped).toEqual([
      { ...named(checkout), reason: expect.stringContaining("plugin session") },
    ]);
  });

  // An older leader can ignore the pin and answer from whichever session holds the key now.
  test("an answer from another session or key than listed is never used", async () => {
    const found = { ...empty, results: [hit("9:9")] };
    const { failure } = relayWith([system, checkout], (fileKey) =>
      ok(found, fileKey === "k-sys" ? { session: "s-copy" } : { fileKey: "k-other" })
    );
    expect((await failure()).match(/not the plugin session/g)).toHaveLength(2);
  });

  test("a rejected request and a plugin error become skipped files", async () => {
    const { search } = relayWith([system, checkout, onboarding], (fileKey) => {
      if (fileKey === "k-co") throw new Error("Plugin disconnected: k-co");
      return fileKey === "k-on" ? { type: "t", requestId: "r", error: "boom" } : ok(empty);
    });
    const { files } = await search();
    expect(files.searched).toEqual([named(system)]);
    expect(files.skipped).toEqual([
      { ...named(checkout), reason: expect.stringContaining("Run the plugin in that file again") },
      { ...named(onboarding), reason: "boom" },
    ]);
  });

  test("a key that passed to another session since the listing is refused and reported", async () => {
    const relay = await startRelay();
    const open = (session: string) =>
      relay.plugin({ fileKey: "k-sys", fileName: "Acme", session, durable: "1" });
    const first = await open("s1");
    let replacement: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const io: SearchIo = {
        listFiles: async () => {
          const listed = relay.bridge.listConnectedFiles(true);
          // Between the listing and the send, the file closes and another session takes its key.
          await first.close();
          replacement = await open("s2");
          return listed;
        },
        send: (params, fileKey, options) =>
          relay.bridge.sendWithParams(
            ...["search_design_system", undefined, params, fileKey, undefined, undefined, options]
          ),
      };
      expect(await errorOf(searchAcrossFiles(io, { query: "button" }))).toContain(
        "another plugin session"
      );
      expect(replacement?.received).toEqual([]);
    } finally {
      await replacement?.close();
      relay.stop();
    }
  });
});

describe("searches still working, or repeated by requestKey", () => {
  const working = (state: string, jobId: string, extra: object = {}) =>
    ok({ state, jobId, elapsedMs: 1, message: "m", ...extra });

  test("a file still running is listed as a job, beside the files that answered", async () => {
    const { search } = relayWith([system, checkout], (fileKey) =>
      fileKey === "k-co" ? working("running", "j-co") : ok(empty)
    );
    const result = await search();
    expect(result.files).toEqual({ searched: [named(system)], skipped: [] });
    expect(result.jobs).toEqual([{ ...named(checkout), jobId: "j-co", state: "running" }]);
    expect(result.note).toMatch(
      /Checkout Screens is still being searched as job j-co\. Call get_job/
    );
  });

  test("when every file is still working, the result names each job", async () => {
    const { search } = relayWith([system, checkout, board], (fileKey) =>
      working(fileKey === "k-co" ? "queued" : "running", `j-${fileKey}`)
    );
    const result = await search();
    expect(result.results).toEqual([]);
    expect(result.jobs?.map((job) => [job.jobId, job.state])).toEqual([
      ["j-k-sys", "running"],
      ["j-k-co", "queued"],
    ]);
    expect(result.note).toMatch(
      /^No hits yet: .*job j-k-sys\. Checkout Screens is waiting in Figma to be searched as job j-k-co\..*do not re-run.*files\.skipped/
    );
    expect(result).not.toHaveProperty("duplicate");
  });

  test("a repeated requestKey marks the file and the result, not the hits", async () => {
    const data = { ...empty, results: [hit("1:2")], duplicate: true };
    const { sent, search } = relayWith([system], () => ok(data));
    const result = await search({ requestKey: "k" });
    expect(sent[0].params).toMatchObject({ requestKey: "k" });
    expect(result.duplicate).toBe(true);
    expect(result.files.searched).toEqual([{ ...named(system), duplicate: true }]);
    expect(result.results).toEqual([{ ...hit("1:2"), ...named(system) }]);
  });

  test("a repeated requestKey for a search still running names the job as a duplicate", async () => {
    const { search } = relayWith([system], () => working("running", "j", { duplicate: true }));
    const result = await search({ requestKey: "k" });
    const job = { ...named(system), jobId: "j", state: "running", duplicate: true };
    expect(result).toMatchObject({ duplicate: true, jobs: [job] });
  });
});

// The bridge resolves a key that is not connected, and refuses a disconnected file's key, so the
// caller's fileKey goes out as given and is labelled with the file that answered.
describe("searchAcrossFiles with a fileKey", () => {
  test("refuses fileKey with files, and a blank fileKey, before sending anything", async () => {
    const { sent, failure } = relayWith([system]);
    expect(await failure({ fileKey: "k-sys", files: ["x"] })).toMatch(/fileKey or files, not both/);
    for (const fileKey of ["", " \t "]) {
      expect(await failure({ fileKey })).toMatch(/fileKey is empty/);
    }
    expect(sent).toEqual([]);
  });

  const notice = 'Note: "stale" is not a connected fileKey.';
  test.each<[string, string, object, object, string | undefined]>([
    [
      "a stale key, forgiven by the bridge",
      "stale",
      { ...named(system), notice },
      named(system),
      notice,
    ],
    ["any editor's file", "k-fj", named(board), named(board), undefined],
    [
      "a key the file reconnected from",
      "k-co",
      { fileKey: "k-co-2", fileName: "C", notice },
      { fileKey: "k-co-2", fileName: "C" },
      notice,
    ],
    // An older leader answers without naming the file: an exact key still has a name to show.
    ["an answer that names no file", "k-co", {}, named(checkout), undefined],
    ["an answer nothing can name", "k-x", {}, { fileKey: "k-x", fileName: "k-x" }, undefined],
  ])("labels %s", async (_name, fileKey, answer, label, expected) => {
    const { sent, search } = relayWith([system, checkout, board], () =>
      ok({ ...empty, results: [hit("4:4")] }, answer)
    );
    const result = await search({ fileKey });
    // The caller's own fileKey is the one request the bridge may forgive.
    expect(sent.map((each) => [each.fileKey, each.options])).toEqual([[fileKey, {}]]);
    expect(result.files).toEqual({ searched: [label] as any, skipped: [] });
    expect(result.results[0]).toMatchObject({ id: "4:4", ...label });
    expect(result.notice).toBe(expected);
  });

  test("a failure names the file it reached, the bridge's reason and its notice", async () => {
    const lost = Object.assign(new Error("Plugin disconnected"), named(system));
    const thrown = await relayWith([system], () => {
      throw lost;
    }).failure({ fileKey: "stale" });
    expect(thrown).toContain('"Acme Design System": Plugin disconnected');
    expect(thrown).not.toContain('"stale":');
    const unreadable = relayWith([checkout], () => ok({}, { ...named(checkout), notice }));
    expect(await unreadable.failure({ fileKey: "stale" })).toMatch(
      /^No file could be searched[^]*\n\nNote: "stale"/
    );
  });

  describe("and a requestKey answers from the stored job first", () => {
    const none = { type: "t", requestId: "", code: NO_STORED_JOB_CODE, error: "No stored job" };
    const keyed = { fileKey: "k-sys", requestKey: "k" };
    const stored = { exact: true, storedOnly: true };
    const optionsOf = (sent: Sent[]) => sent.map((each) => each.options);

    test("in one request, labelled where the job's run is", async () => {
      const moved = { fileKey: "k-sys-w1", fileName: "Acme Design System" };
      const data = { ...empty, results: [hit("1:2")], duplicate: true };
      const { sent, search } = relayWith([system], () => ok(data, moved));
      const result = await search(keyed);
      expect(optionsOf(sent)).toEqual([stored]);
      expect(result.results[0]).toMatchObject(moved);
      expect(result.files.searched).toEqual([{ ...moved, duplicate: true }]);
    });

    test("a refusal is reported, not the stored hits", async () => {
      const refusal = { type: "t", requestId: "j1", error: 'requestKey "k" was already used' };
      const { sent, failure } = relayWith([system], () => refusal);
      expect(await failure(keyed)).toContain('requestKey "k" was already used');
      expect(sent).toHaveLength(1);
    });

    // The relay keeps the job's record but no longer its hits: say that, not "rebuild".
    test("a stored search whose hits were dropped names its job and what to do", async () => {
      const dropped = ok({ state: "done", jobId: "j3", resultDropped: true }, named(system));
      const { search, failure } = relayWith([system, checkout], (fileKey) =>
        fileKey === "k-sys" ? dropped : ok(empty)
      );
      const { files } = await search({ requestKey: "k" });
      for (const text of [await failure(keyed), files.skipped[0].reason]) {
        expect(text).toMatch(/job j3.*no longer kept.*new requestKey/);
        expect(text).not.toContain("Rebuild");
      }
    });

    test("no stored job falls back to the live search", async () => {
      const { sent, search } = relayWith([system], (_key, storedOnly) =>
        storedOnly ? none : ok(empty)
      );
      await search({ ...keyed, fileKey: "Design" });
      expect(optionsOf(sent)).toEqual([stored, {}]);
    });

    test("only with both a fileKey and a requestKey", async () => {
      const { sent, search } = relayWith([system]);
      await search({ fileKey: "k-sys" });
      await search({ requestKey: "k" });
      expect(optionsOf(sent)).toEqual([{}, { exact: true, session: "s-k-sys" }]);
    });
  });
});
