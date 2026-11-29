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
    /**
     * No file connected. `stored` is what get_job finds for the key (its view, and a notice
     * when the key was resolved by name); `reply` is the bridge's answer to the keyed call,
     * which it gives from the record after its own tool and parameter checks.
     */
    const disconnected = (stored: unknown, reply: BridgeResponse = ok(empty), notice?: string) => {
      const { io, sent } = stub([], async () => reply);
      const lookups: Array<[string, string]> = [];
      io.lookup = async (fileKey, requestKey) => {
        lookups.push([fileKey, requestKey]);
        return { type: "get_job", requestId: "", data: stored, ...(notice ? { notice } : {}) };
      };
      return { io, sent, lookups };
    };
    const doneJob = {
      jobId: "j1",
      tool: "search_design_system",
      fileKey: "k-sys",
      state: "done",
      fileName: "Acme Design System",
    };

    test("a same-parameter retry gets the stored hits, checked by the bridge, while disconnected", async () => {
      const { io, sent, lookups } = disconnected(
        doneJob,
        ok({ results: [hit], searched: empty.searched, duplicate: true })
      );
      const result = await searchAcrossFiles(io, {
        query: "button",
        fileKey: "k-sys",
        requestKey: "k",
      });
      expect(lookups).toEqual([["k-sys", "k"]]);
      // The retry itself goes to the bridge, which answers from the record.
      expect(sent).toEqual([{ fileKey: "k-sys", params: { query: "button", requestKey: "k" } }]);
      expect(result.duplicate).toBe(true);
      expect(result.results.map((each) => [each.name, each.fileKey])).toEqual([
        ["Button", "k-sys"],
      ]);
      expect(result.files.searched).toEqual([
        { fileKey: "k-sys", fileName: "Acme Design System", duplicate: true },
      ]);
    });

    test("a retry with different parameters gets the bridge's refusal, not the stored hits", async () => {
      const refusal = {
        type: "search_design_system",
        requestId: "j1",
        error: 'requestKey "k" was already used for job j1 with different parameters.',
      };
      const { io } = disconnected(doneJob, refusal);
      await expect(
        searchAcrossFiles(io, {
          query: "banner",
          allPages: true,
          fileKey: "k-sys",
          requestKey: "k",
        })
      ).rejects.toThrow("different parameters");
    });

    test("a key a script used is refused, never read as a search job", async () => {
      const refusal = {
        type: "search_design_system",
        requestId: "j9",
        error: 'requestKey "k" was already used for job j9, a run_script call.',
      };
      const { io } = disconnected(
        { jobId: "j9", tool: "run_script", fileKey: "k-sys", state: "running", fileName: "A" },
        refusal
      );
      const outcome = await searchAcrossFiles(io, {
        query: "button",
        fileKey: "k-sys",
        requestKey: "k",
      }).catch((e: Error) => e);
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toContain("run_script");
    });

    test("a key given as the file's name answers on the stored job's own fileKey, with the notice", async () => {
      const { io, sent } = disconnected(
        doneJob,
        ok({ results: [hit], searched: empty.searched, duplicate: true }),
        'Note: "Design" is not a connected fileKey, so this call used "Acme Design System".'
      );
      const result = await searchAcrossFiles(io, {
        query: "button",
        fileKey: "Design",
        requestKey: "k",
      });
      expect(sent.map((s) => s.fileKey)).toEqual(["k-sys"]);
      expect(result.results[0].fileKey).toBe("k-sys");
      expect(result.files.searched[0].fileKey).toBe("k-sys");
      expect(result.notice).toContain('"Design" is not a connected fileKey');
    });

    test("a search job still running is named, marked duplicate", async () => {
      const { io } = disconnected(
        { ...doneJob, jobId: "j2", state: "stalled" },
        ok({ state: "running", jobId: "j2", elapsedMs: 1, message: "m", duplicate: true })
      );
      const result = await searchAcrossFiles(io, {
        query: "button",
        fileKey: "k-sys",
        requestKey: "k",
      });
      expect(result.jobs).toEqual([
        {
          fileKey: "k-sys",
          fileName: "Acme Design System",
          jobId: "j2",
          state: "running",
          duplicate: true,
        },
      ]);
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
