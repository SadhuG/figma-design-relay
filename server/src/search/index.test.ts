import { describe, expect, test } from "bun:test";
import type { BridgeResponse, ConnectedFile } from "../types.js";
import { searchAcrossFiles, type SearchIo } from "./index.js";

const system: ConnectedFile = {
  fileKey: "k-sys",
  fileName: "Acme Design System",
  editorType: "figma",
};
const checkout: ConnectedFile = {
  fileKey: "k-co",
  fileName: "Checkout Screens",
  editorType: "figma",
};
const board: ConnectedFile = { fileKey: "k-fj", fileName: "Q3 Brainstorm", editorType: "figjam" };

const ok = (data: unknown): BridgeResponse => ({
  type: "search_design_system",
  requestId: "r",
  data,
});
const empty = { results: [], searched: ["components and component instances on the current page"] };

const stub = (files: ConnectedFile[], reply: (fileKey: string) => Promise<BridgeResponse>) => {
  const sent: Array<{ fileKey: string; params: Record<string, unknown> }> = [];
  const io: SearchIo = {
    listFiles: async () => files,
    send: (params, fileKey) => {
      sent.push({ fileKey, params });
      return reply(fileKey);
    },
  };
  return { io, sent };
};

describe("searchAcrossFiles", () => {
  test("sends today's single-file request to every selected file", async () => {
    const { io, sent } = stub([system, checkout, board], async () => ok(empty));
    const result = await searchAcrossFiles(io, { query: "button", limit: 5, allPages: true });
    expect(sent).toEqual([
      { fileKey: "k-sys", params: { query: "button", limit: 5, allPages: true } },
      { fileKey: "k-co", params: { query: "button", limit: 5, allPages: true } },
    ]);
    expect(result.files.skipped.map((file) => file.fileName)).toEqual(["Q3 Brainstorm"]);
  });

  test("searches only the files named", async () => {
    const { io, sent } = stub([system, checkout], async () => ok(empty));
    await searchAcrossFiles(io, { query: "button", files: ["acme design system"] });
    expect(sent.map((call) => call.fileKey)).toEqual(["k-sys"]);
  });

  test("refuses fileKey and files together, before sending anything", async () => {
    const { io, sent } = stub([system], async () => ok(empty));
    await expect(
      searchAcrossFiles(io, { query: "b", fileKey: "k-sys", files: ["x"] })
    ).rejects.toThrow(/fileKey or files, not both/);
    expect(sent).toEqual([]);
  });

  test("turns a rejected request and a plugin error into skipped files", async () => {
    const third: ConnectedFile = { ...checkout, fileKey: "k-3", fileName: "Third" };
    const { io } = stub([system, checkout, third], async (fileKey) => {
      if (fileKey === "k-co") throw new Error("Plugin disconnected: Checkout Screens (k-co)");
      if (fileKey === "k-3") return { type: "search_design_system", requestId: "r", error: "boom" };
      return ok(empty);
    });
    const result = await searchAcrossFiles(io, { query: "button" });
    expect(result.files.searched.map((file) => file.fileName)).toEqual(["Acme Design System"]);
    expect(result.files.skipped.map((file) => [file.fileName, file.reason])).toEqual([
      ["Checkout Screens", expect.stringContaining("Run the plugin in that file again")],
      ["Third", "boom"],
    ]);
  });

  const runningAnswer = (jobId: string, extra: Record<string, unknown> = {}) =>
    ok({ state: "running", jobId, elapsedMs: 170000, message: "m", ...extra });

  test("lists a file still running as a job instead of reading it as a result", async () => {
    const { io } = stub([system, checkout], async (fileKey) =>
      fileKey === "k-co" ? runningAnswer("req-101010-4-ab12") : ok(empty)
    );
    const result = await searchAcrossFiles(io, { query: "button" });
    expect(result.files.searched.map((file) => file.fileName)).toEqual(["Acme Design System"]);
    expect(result.files.skipped).toEqual([]);
    expect(result.jobs).toEqual([
      {
        fileKey: "k-co",
        fileName: "Checkout Screens",
        jobId: "req-101010-4-ab12",
        state: "running",
      },
    ]);
    expect(result.note).toContain(
      "Checkout Screens is still being searched as job req-101010-4-ab12"
    );
    expect(result.note).toContain("get_job");
  });

  test("a one-file search past the wait limit is a normal result naming its job", async () => {
    const { io } = stub([system], async () => runningAnswer("req-101010-5-ab12"));
    const result = await searchAcrossFiles(io, { query: "button", allPages: true });
    expect(result.results).toEqual([]);
    expect(result.files).toEqual({ searched: [], skipped: [] });
    expect(result.jobs).toEqual([
      {
        fileKey: "k-sys",
        fileName: "Acme Design System",
        jobId: "req-101010-5-ab12",
        state: "running",
      },
    ]);
    expect(result.note).toContain("get_job");
    expect(result.note).toContain("req-101010-5-ab12");
    expect(result.note).toContain("do not re-run");
  });

  test("when every file is still working, each job is named", async () => {
    const { io } = stub([system, checkout], async (fileKey) =>
      fileKey === "k-co"
        ? ok({ state: "queued", queuePosition: 1, jobId: "j-co", elapsedMs: 1, message: "m" })
        : runningAnswer("j-sys")
    );
    const result = await searchAcrossFiles(io, { query: "button" });
    expect(result.jobs?.map((job) => [job.jobId, job.state])).toEqual([
      ["j-sys", "running"],
      ["j-co", "queued"],
    ]);
    expect(result.note).toContain("j-sys");
    expect(result.note).toContain("j-co");
  });

  test("a repeated requestKey keeps duplicate: true on the result and on its file", async () => {
    const hit = { id: "1:2", name: "Button", kind: "component", key: "abc", score: 10 };
    const { io } = stub([system], async () =>
      ok({ results: [hit], searched: empty.searched, duplicate: true })
    );
    const result = await searchAcrossFiles(io, { query: "button", requestKey: "k" });
    expect(result.duplicate).toBe(true);
    expect(result.files.searched).toEqual([
      { fileKey: "k-sys", fileName: "Acme Design System", duplicate: true },
    ]);
    expect(result.results.map((each) => each.name)).toEqual(["Button"]);
    expect(result.results[0]).not.toHaveProperty("duplicate");
  });

  test("a fresh search carries no duplicate flag", async () => {
    const { io } = stub([system], async () => ok(empty));
    const result = await searchAcrossFiles(io, { query: "button" });
    expect(result).not.toHaveProperty("duplicate");
    expect(result.files.searched).toEqual([{ fileKey: "k-sys", fileName: "Acme Design System" }]);
  });

  test("a repeated requestKey for a search still running names the job as a duplicate", async () => {
    const { io } = stub([system], async () => runningAnswer("j-dup", { duplicate: true }));
    const result = await searchAcrossFiles(io, { query: "button", requestKey: "k" });
    expect(result.jobs).toEqual([
      {
        fileKey: "k-sys",
        fileName: "Acme Design System",
        jobId: "j-dup",
        state: "running",
        duplicate: true,
      },
    ]);
    expect(result.duplicate).toBe(true);
  });

  test("with only a FigJam board open, says it was skipped as one", async () => {
    const { io } = stub([board], async () => ok(empty));
    await expect(searchAcrossFiles(io, { query: "button" })).rejects.toThrow(
      /Q3 Brainstorm.*FigJam board/
    );
  });

  test("a stale fileKey with one design file open searches it and says so", async () => {
    const { io, sent } = stub([system], async () => ok(empty));
    const result = await searchAcrossFiles(io, { query: "button", fileKey: "stale" });
    expect(sent.map((s) => s.fileKey)).toEqual(["k-sys"]);
    expect(result.notice).toContain("Acme Design System");
    expect(result.notice).toContain("stale");
    expect(result.files.skipped).toEqual([]);
  });

  test("a connected fileKey adds no notice", async () => {
    const { io } = stub([system, checkout], async () => ok(empty));
    const result = await searchAcrossFiles(io, { query: "button", fileKey: "k-co" });
    expect(result.notice).toBeUndefined();
  });

  describe("a keyed retry to one file answers from its stored job first", () => {
    const hit = { id: "1:2", name: "Button", kind: "component", key: "abc", score: 10 };
    /** No file connected; `stored` is what get_job finds for the key. */
    const disconnected = (stored: unknown) => {
      const { io, sent } = stub([], async () => ok(empty));
      const lookups: Array<[string, string]> = [];
      io.lookup = async (fileKey, requestKey) => {
        lookups.push([fileKey, requestKey]);
        return stored;
      };
      return { io, sent, lookups };
    };

    test("a done job's hits come back marked duplicate while the file is disconnected", async () => {
      const { io, sent, lookups } = disconnected({
        jobId: "j1",
        state: "done",
        fileName: "Acme Design System",
        data: { results: [hit], searched: empty.searched },
      });
      const result = await searchAcrossFiles(io, {
        query: "button",
        fileKey: "k-sys",
        requestKey: "k",
      });
      expect(lookups).toEqual([["k-sys", "k"]]);
      expect(sent).toEqual([]);
      expect(result.duplicate).toBe(true);
      expect(result.results.map((each) => each.name)).toEqual(["Button"]);
      expect(result.files.searched).toEqual([
        { fileKey: "k-sys", fileName: "Acme Design System", duplicate: true },
      ]);
    });

    test("a job still running is named, marked duplicate", async () => {
      const { io } = disconnected({ jobId: "j2", state: "stalled", fileName: "Acme" });
      const result = await searchAcrossFiles(io, {
        query: "button",
        fileKey: "k-sys",
        requestKey: "k",
      });
      expect(result.jobs).toEqual([
        { fileKey: "k-sys", fileName: "Acme", jobId: "j2", state: "running", duplicate: true },
      ]);
    });

    test("a lost job says searching again is safe with a new key", async () => {
      const { io } = disconnected({
        jobId: "j3",
        state: "lost",
        fileName: "Acme",
        reason: "Plugin disconnected",
      });
      await expect(
        searchAcrossFiles(io, { query: "button", fileKey: "k-sys", requestKey: "k" })
      ).rejects.toThrow(/Plugin disconnected.*j3.*new requestKey/);
    });

    test("no stored job falls back to the live search", async () => {
      const { io, sent } = disconnected({ state: "none", requestKey: "k" });
      io.listFiles = async () => [system];
      await searchAcrossFiles(io, { query: "button", fileKey: "k-sys", requestKey: "k" });
      expect(sent.map((s) => s.fileKey)).toEqual(["k-sys"]);
    });

    test("without a requestKey or a fileKey nothing is looked up", async () => {
      const { io, lookups } = disconnected({ state: "done" });
      io.listFiles = async () => [system];
      await searchAcrossFiles(io, { query: "button", fileKey: "k-sys" });
      await searchAcrossFiles(io, { query: "button", requestKey: "k" });
      expect(lookups).toEqual([]);
    });
  });
});
