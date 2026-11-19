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
    const result = await searchAcrossFiles(io, { query: "button" });
    expect(result.results[0]).toMatchObject({ id: "4:4", fileKey: "k-co-2" });
    expect(result.files.searched.map((file) => file.fileKey)).toEqual(["k-sys", "k-co-2"]);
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
});
