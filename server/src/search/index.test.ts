import { describe, expect, test } from "bun:test";
import { NO_STORED_JOB_CODE, type BridgeResponse, type ListedFile } from "../types.js";
import { searchAcrossFiles, type SearchIo } from "./index.js";

// Listed as a current relay lists them for the fan-out: each with its plugin session.
const system: ListedFile = {
  fileKey: "k-sys",
  fileName: "Acme Design System",
  editorType: "figma",
  session: "s-sys",
};
const checkout: ListedFile = {
  fileKey: "k-co",
  fileName: "Checkout Screens",
  editorType: "figma",
  session: "s-co",
};
const board: ListedFile = {
  fileKey: "k-fj",
  fileName: "Q3 Brainstorm",
  editorType: "figjam",
  session: "s-fj",
};

const ok = (data: unknown): BridgeResponse => ({
  type: "search_design_system",
  requestId: "r",
  data,
});
const empty = { results: [], searched: ["components and component instances on the current page"] };

const stub = (files: ListedFile[], reply: (fileKey: string) => Promise<BridgeResponse>) => {
  const sent: Array<{ fileKey: string; params: Record<string, unknown> }> = [];
  /** Whether each request asked for exact routing, in send order. */
  const exact: boolean[] = [];
  const io: SearchIo = {
    listFiles: async () => files,
    send: async (params, fileKey, options) => {
      sent.push({ fileKey, params });
      exact.push(options?.exact === true);
      const answer = await reply(fileKey);
      // As the bridge labels a pinned answer: the key and session it was sent to, unless the
      // reply names its own.
      return options?.session !== undefined
        ? { fileKey, session: options.session, ...answer }
        : answer;
    },
  };
  return { io, sent, exact };
};

// The fan-out dispatches against the listing it selected from: each file's request carries the
// plugin session it was listed under, so a key that passed to another session since (the file
// closed, and a copy holding the same id connected) is refused and reported, never searched.
describe("searchAcrossFiles and the listing's plugin sessions", () => {
  const sys = system;
  const co = checkout;
  const { session: _unpinned, ...checkoutWithoutSession } = checkout;

  test("each listed file is sent with the session it was listed under", async () => {
    const sessions: Array<string | undefined> = [];
    const io: SearchIo = {
      listFiles: async () => [sys, co],
      send: async (_params, fileKey, options) => {
        sessions.push(options?.session);
        return { ...ok(empty), fileKey, session: fileKey === "k-sys" ? "s-sys" : "s-co" };
      },
    };
    await searchAcrossFiles(io, { query: "button" });
    expect(sessions).toEqual(["s-sys", "s-co"]);
  });

  // An older leader can ignore the pin and answer from whichever session holds the key now.
  // The answer names that session, so it is checked before anything is taken from it.
  test("an answer from another session or key than listed is reported, its hits never used", async () => {
    const hit = {
      results: [{ id: "9:9", name: "Copy Button", kind: "component", key: "k9", remote: false }],
      searched: ["components and component instances on the current page"],
    };
    const io: SearchIo = {
      listFiles: async () => [sys, co],
      send: async (_params, fileKey) =>
        fileKey === "k-sys"
          ? { ...ok(hit), fileKey, session: "s-copy" }
          : { ...ok(hit), fileKey: "k-other", session: "s-co" },
    };
    const err = await searchAcrossFiles(io, { query: "button" }).catch((e: Error) => e);
    // Nothing usable answered, so the search fails, and says why for each file.
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("not the plugin session");
  });

  test("a listed file without a session is skipped, not sent", async () => {
    const sent: string[] = [];
    const io: SearchIo = {
      listFiles: async () => [sys, checkoutWithoutSession],
      send: async (_params, fileKey) => {
        sent.push(fileKey);
        return { ...ok(empty), fileKey, session: "s-sys" };
      },
    };
    const result = await searchAcrossFiles(io, { query: "button" });
    expect(sent).toEqual(["k-sys"]);
    expect(result.files.skipped).toEqual([
      {
        fileKey: "k-co",
        fileName: "Checkout Screens",
        reason: expect.stringContaining("plugin session"),
      },
    ]);
  });

  test("a key that passed to another session since the listing is refused and reported", async () => {
    const { Leader } = await import("../leader.js");
    const { WebSocket } = await import("ws");
    const leader = new Leader(0);
    await leader.start();
    const port = leader.address()!.port;
    const open = (session: string) =>
      new Promise<InstanceType<typeof WebSocket>>((resolve, reject) => {
        const socket = new WebSocket(
          `ws://127.0.0.1:${port}/ws?fileKey=k-sys&fileName=Acme&editorType=figma&session=${session}&durable=1`
        );
        socket.once("open", () => resolve(socket));
        socket.once("error", reject);
      });
    const bridge = leader.getBridge();
    const first = await open("s1");
    let replacement: InstanceType<typeof WebSocket> | undefined;
    let searchedByReplacement = false;
    try {
      const io: SearchIo = {
        listFiles: async () => {
          const listed = bridge.listConnectedFiles(true);
          // Between the listing and the send, the file closes and another session takes its key.
          first.close();
          for (let i = 0; i < 200 && bridge.listConnectedFiles().length > 0; i++) {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          replacement = await open("s2");
          replacement.on("message", () => {
            searchedByReplacement = true;
          });
          return listed;
        },
        send: (params, fileKey, options) =>
          bridge.sendWithParams(
            "search_design_system",
            undefined,
            params,
            fileKey,
            undefined,
            undefined,
            options
          ),
      };
      const err = await searchAcrossFiles(io, { query: "button" }).catch((e: Error) => e);
      // The only file was refused, so nothing answered; the reason says why.
      expect((err as Error).message).toContain("another plugin session");
      expect(searchedByReplacement).toBe(false);
    } finally {
      first.terminate();
      replacement?.terminate();
      leader.stop();
    }
  });
});

describe("searchAcrossFiles routing", () => {
  // The fan-out searches the files it listed, by their keys: the bridge must never forgive one
  // of them onto another file, or that file is searched twice and listed in its own alsoIn.
  test("each listed file is searched exactly by its own key", async () => {
    const { io, exact } = stub([system, checkout], async () => ok(empty));
    await searchAcrossFiles(io, { query: "button" });
    expect(exact).toEqual([true, true]);
  });

  test("a blank fileKey is refused before anything is sent", async () => {
    const { io, sent } = stub([system], async () => ok(empty));
    for (const fileKey of ["", " \t "]) {
      await expect(searchAcrossFiles(io, { query: "button", fileKey })).rejects.toThrow(
        /fileKey is empty/
      );
    }
    expect(sent).toEqual([]);
  });

  test("the caller's own fileKey is the one request the bridge may forgive", async () => {
    const { io, exact } = stub([system], async () => ({ ...ok(empty), fileKey: "k-sys" }));
    await searchAcrossFiles(io, { query: "button", fileKey: "stale" });
    expect(exact).toEqual([false]);
  });

  test("a listed file that closed before its search is skipped, never substituted", async () => {
    const { io } = stub([system, checkout], async (fileKey) => {
      if (fileKey === "k-co") {
        throw new Error(
          'The file with fileKey "k-co" is no longer connected, so this request was not sent ' +
            "to another file. Relaunch the relay plugin in that file, then call the tool again."
        );
      }
      return { ...ok(empty), fileKey, fileName: "Acme Design System" };
    });
    const result = await searchAcrossFiles(io, { query: "button" });
    expect(result.files.searched.map((file) => file.fileKey)).toEqual(["k-sys"]);
    expect(result.files.skipped).toEqual([
      { fileKey: "k-co", fileName: "Checkout Screens", reason: expect.stringContaining("k-co") },
    ]);
  });
});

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

  // The bridge resolves a key that is not connected, and refuses a disconnected file's key, so
  // a fileKey search goes out under the caller's key and is labelled with the file that answered.
  test("a stale fileKey goes to the bridge as given, and keeps the bridge's notice", async () => {
    const notice =
      'Note: "stale" is not a connected fileKey, so this call used "Acme Design System".';
    const { io, sent } = stub([system], async () => ({
      ...ok(empty),
      fileKey: "k-sys",
      fileName: "Acme Design System",
      notice,
    }));
    const result = await searchAcrossFiles(io, { query: "button", fileKey: "stale" });
    expect(sent.map((s) => s.fileKey)).toEqual(["stale"]);
    expect(result.notice).toBe(notice);
    expect(result.files.searched).toEqual([{ fileKey: "k-sys", fileName: "Acme Design System" }]);
    expect(result.files.skipped).toEqual([]);
  });

  test("a fileKey searches exactly that file, whatever its editor", async () => {
    const { io, sent } = stub([system, board], async () => ({
      ...ok(empty),
      fileKey: "k-fj",
      fileName: "Q3 Brainstorm",
    }));
    const result = await searchAcrossFiles(io, { query: "button", fileKey: "k-fj" });
    expect(sent.map((s) => s.fileKey)).toEqual(["k-fj"]);
    expect(result.files.searched).toEqual([{ fileKey: "k-fj", fileName: "Q3 Brainstorm" }]);
    expect(result.notice).toBeUndefined();
  });

  // A failure that reached a file names it; the caller's stale key is not a file to show.
  test("a failed search is labelled with the file it reached, not the stale key", async () => {
    const { io } = stub([system], async () => {
      throw Object.assign(new Error("Plugin disconnected: Acme Design System (k-sys)"), {
        fileKey: "k-sys",
        fileName: "Acme Design System",
      });
    });
    const err = await searchAcrossFiles(io, { query: "button", fileKey: "stale" }).catch(
      (e: Error) => e
    );
    expect((err as Error).message).toContain('"Acme Design System": Plugin disconnected');
    expect((err as Error).message).not.toContain('"stale":');
  });

  // An older leader answers without naming the file: an exact key still has a name to show.
  test("an answer without file identity is labelled from the connection list", async () => {
    const { io } = stub([system, checkout], async () => ok(empty));
    const result = await searchAcrossFiles(io, { query: "button", fileKey: "k-co" });
    expect(result.files.searched).toEqual([{ fileKey: "k-co", fileName: "Checkout Screens" }]);
  });

  test("a fileKey the bridge refuses fails the search with the bridge's reason", async () => {
    const refusal =
      '"Acme Design System" (fileKey: k-old) disconnected, so this call was not sent to another ' +
      'file. Relaunch the relay plugin in "Acme Design System", then retry.';
    const { io } = stub([checkout], async () => {
      throw new Error(refusal);
    });
    await expect(searchAcrossFiles(io, { query: "button", fileKey: "k-old" })).rejects.toThrow(
      refusal
    );
  });

  test("labels each hit with the file the bridge actually used, and keeps its notice", async () => {
    const notice =
      'Note: "Checkout Screens" (fileKey: k-co) disconnected and reconnected as fileKey k-co-2.';
    const hit = { id: "4:4", name: "Button", kind: "component", score: 10 };
    const { io } = stub([system, checkout], async (fileKey) =>
      fileKey === "k-co"
        ? {
            ...ok({ results: [hit], searched: empty.searched }),
            fileKey: "k-co-2",
            fileName: "Checkout Screens",
            notice,
          }
        : { ...ok(empty), fileKey, fileName: "Acme Design System" }
    );
    // Only the caller's own fileKey may be answered by another key: the fan-out's requests are
    // pinned to the key and session they were listed under (see the session tests above).
    const result = await searchAcrossFiles(io, { query: "button", fileKey: "k-co" });
    expect(result.results[0]).toMatchObject({ id: "4:4", fileKey: "k-co-2" });
    expect(result.files.searched.map((file) => file.fileKey)).toEqual(["k-co-2"]);
    expect(result.notice).toBe(notice);
  });

  test("a search where no file answered still carries the file-lookup notice", async () => {
    const notice =
      'Note: "stale" is not a connected fileKey, so this call used "Checkout Screens".';
    const { io } = stub([checkout], async () => ({
      ...ok({ unreadable: true }),
      fileKey: "k-co",
      fileName: "Checkout Screens",
      notice,
    }));
    const err = await searchAcrossFiles(io, { query: "button", fileKey: "stale" }).catch(
      (e: Error) => e
    );
    expect((err as Error).message).toContain("No file could be searched");
    expect((err as Error).message).toContain(notice);
  });

  test("a connected fileKey adds no notice", async () => {
    const { io } = stub([system, checkout], async () => ok(empty));
    const result = await searchAcrossFiles(io, { query: "button", fileKey: "k-co" });
    expect(result.notice).toBeUndefined();
  });

  describe("a keyed retry to one file answers from its stored job first", () => {
    const hit = { id: "1:2", name: "Button", kind: "component", key: "abc", score: 10 };
    /**
     * No file connected. `stored` is the relay's answer to the storedOnly request: the stored
     * job's answer (after its tool and parameter checks, labelled with where its run is now),
     * or the no-stored-job error. `live` answers any other request.
     */
    const withStored = (stored: BridgeResponse, live: BridgeResponse = ok(empty)) => {
      const sent: Array<{ fileKey: string; storedOnly: boolean; exact: boolean }> = [];
      const io: SearchIo = {
        listFiles: async () => [system],
        send: async (_params, fileKey, options) => {
          sent.push({
            fileKey,
            storedOnly: options?.storedOnly === true,
            exact: options?.exact === true,
          });
          return options?.storedOnly ? stored : live;
        },
      };
      return { io, sent };
    };
    const none: BridgeResponse = {
      type: "search_design_system",
      requestId: "",
      code: NO_STORED_JOB_CODE,
      error: 'No stored search_design_system job has requestKey "k"; nothing was sent.',
    };

    test("a same-parameter retry gets the stored hits in one request, labelled where its run is", async () => {
      const { io, sent } = withStored({
        ...ok({ results: [hit], searched: empty.searched, duplicate: true }),
        fileKey: "k-sys-w1",
        fileName: "Acme Design System",
      });
      const result = await searchAcrossFiles(io, {
        query: "button",
        fileKey: "k-sys",
        requestKey: "k",
      });
      // One request, answered only from the record: nothing else is sent.
      expect(sent).toEqual([{ fileKey: "k-sys", storedOnly: true, exact: true }]);
      expect(result.duplicate).toBe(true);
      expect(result.results.map((each) => [each.name, each.fileKey])).toEqual([
        ["Button", "k-sys-w1"],
      ]);
      expect(result.files.searched).toEqual([
        { fileKey: "k-sys-w1", fileName: "Acme Design System", duplicate: true },
      ]);
    });

    test("a retry with different parameters gets the relay's refusal, not the stored hits", async () => {
      const { io, sent } = withStored({
        type: "search_design_system",
        requestId: "j1",
        error: 'requestKey "k" was already used for job j1 with different parameters.',
      });
      await expect(
        searchAcrossFiles(io, {
          query: "banner",
          allPages: true,
          fileKey: "k-sys",
          requestKey: "k",
        })
      ).rejects.toThrow("different parameters");
      expect(sent).toHaveLength(1);
    });

    test("a search job still running is named, marked duplicate", async () => {
      const { io } = withStored({
        ...ok({ state: "running", jobId: "j2", elapsedMs: 1, message: "m", duplicate: true }),
        fileKey: "k-sys",
        fileName: "Acme Design System",
      });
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

    // The relay keeps the job's record but no longer its hits: say that, not "rebuild".
    test("a stored search whose hits were dropped names its job and what to do", async () => {
      const dropped = {
        ...ok({
          state: "done",
          jobId: "j3",
          resultDropped: true,
          message: "no longer kept",
          duplicate: true,
        }),
        fileKey: "k-sys",
        fileName: "Acme Design System",
      };
      const { io } = withStored(dropped);
      const single = await searchAcrossFiles(io, {
        query: "button",
        fileKey: "k-sys",
        requestKey: "k",
      }).catch((err: Error) => err);
      const { io: many } = stub([system, checkout], async (fileKey) =>
        fileKey === "k-sys" ? dropped : ok(empty)
      );
      const fanOut = await searchAcrossFiles(many, { query: "button", requestKey: "k" });
      for (const text of [(single as Error).message, fanOut.files.skipped[0]?.reason]) {
        expect(text).toContain("job j3");
        expect(text).toContain("no longer kept");
        expect(text).toContain("new requestKey");
        expect(text).not.toContain("Rebuild");
      }
    });

    // A key given as the file's name, or one with no stored job: the relay sent nothing, so the
    // search runs live, where the relay resolves the key and checks the requestKey again.
    test("no stored job falls back to the live search", async () => {
      const { io, sent } = withStored(none);
      await searchAcrossFiles(io, { query: "button", fileKey: "Design", requestKey: "k" });
      expect(sent).toEqual([
        { fileKey: "Design", storedOnly: true, exact: true },
        { fileKey: "Design", storedOnly: false, exact: false },
      ]);
    });

    test("without a requestKey or a fileKey no stored answer is asked for", async () => {
      const { io, sent } = withStored(none);
      await searchAcrossFiles(io, { query: "button", fileKey: "k-sys" }).catch(() => {});
      await searchAcrossFiles(io, { query: "button", requestKey: "k" }).catch(() => {});
      expect(sent).toHaveLength(2);
      expect(sent.some((each) => each.storedOnly)).toBe(false);
    });
  });
});
