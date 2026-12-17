import { describe, expect, test } from "bun:test";
import type { ConnectedFile } from "../types.js";
import { selectSearchFiles } from "./select-files.js";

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
const deck: ConnectedFile = { fileKey: "k-sl", fileName: "Pitch", editorType: "slides" };
const devMode: ConnectedFile = { fileKey: "k-dev", fileName: "Handoff", editorType: "dev" };
const legacy: ConnectedFile = { fileKey: "k-old", fileName: "Old Plugin File" };

const keys = (files: ConnectedFile[]) => files.map((file) => file.fileKey);

describe("selectSearchFiles by default", () => {
  test("selects every design file and skips FigJam and Slides with a reason", () => {
    const { selected, skipped } = selectSearchFiles([system, board, checkout, deck], {});
    expect(keys(selected)).toEqual(["k-sys", "k-co"]);
    expect(skipped).toEqual([
      {
        fileKey: "k-fj",
        fileName: "Q3 Brainstorm",
        reason: expect.stringContaining("FigJam board"),
      },
      { fileKey: "k-sl", fileName: "Pitch", reason: expect.stringContaining("Slides deck") },
    ]);
  });

  test("searches Dev Mode files and files whose plugin reports no editor", () => {
    expect(keys(selectSearchFiles([devMode, legacy], {}).selected)).toEqual(["k-dev", "k-old"]);
  });

  test("selects nothing and skips nothing when nothing is connected", () => {
    expect(selectSearchFiles([], {})).toEqual({ selected: [], skipped: [] });
  });
});

describe("selectSearchFiles with files", () => {
  test("matches names case-insensitively after trimming, and fileKeys exactly", () => {
    const { selected } = selectSearchFiles([system, checkout], {
      files: ["  acme design SYSTEM "],
    });
    expect(keys(selected)).toEqual(["k-sys"]);
    expect(keys(selectSearchFiles([system, checkout], { files: ["k-co"] }).selected)).toEqual([
      "k-co",
    ]);
  });

  test("selects every file sharing a name", () => {
    const a: ConnectedFile = { fileKey: "u1", fileName: "Untitled", editorType: "figma" };
    const b: ConnectedFile = { fileKey: "u2", fileName: "Untitled", editorType: "figma" };
    expect(keys(selectSearchFiles([a, b, system], { files: ["untitled"] }).selected)).toEqual([
      "u1",
      "u2",
    ]);
  });

  test("searches a file once when it is named twice", () => {
    const { selected } = selectSearchFiles([system], { files: ["Acme Design System", "k-sys"] });
    expect(keys(selected)).toEqual(["k-sys"]);
  });

  test("reports a name that is not open, listing the open files", () => {
    const { selected, skipped } = selectSearchFiles([system, checkout], { files: ["Acme DS v2"] });
    expect(selected).toEqual([]);
    expect(skipped).toHaveLength(1);
    expect(skipped[0].fileName).toBe("Acme DS v2");
    expect(skipped[0].reason).toContain("Not open");
    expect(skipped[0].reason).toContain(
      '"Acme Design System" (fileKey: k-sys), "Checkout Screens"'
    );
  });

  test("still skips a named FigJam board", () => {
    const { selected, skipped } = selectSearchFiles([board], { files: ["Q3 Brainstorm"] });
    expect(selected).toEqual([]);
    expect(skipped[0].reason).toContain("FigJam board");
  });
});

// Final review fixes.
describe("selectSearchFiles after review", () => {
  test("lists each open file's fileKey when a named file is not open", () => {
    const { skipped } = selectSearchFiles([system, checkout], { files: ["nope"] });
    expect(skipped[0].reason).toContain('"Acme Design System" (fileKey: k-sys)');
  });

  test("tells the agent what to do about a skipped FigJam board", () => {
    const { skipped } = selectSearchFiles([board], {});
    expect(skipped[0].reason).toContain("Open a design file");
    expect(skipped[0].reason).toContain("pass it as `fileKey`");
  });
});

describe("selectSearchFiles after the merge review", () => {
  test("returns named files in connection order, not the order they were named", () => {
    const { selected } = selectSearchFiles([system, checkout], {
      files: ["Checkout Screens", "Acme Design System"],
    });
    expect(keys(selected)).toEqual(["k-sys", "k-co"]);
  });

  test("reports a missing name once however it is repeated", () => {
    const { skipped } = selectSearchFiles([system], { files: ["Foo", " foo "] });
    expect(skipped.map((entry) => entry.fileName)).toEqual(["Foo"]);
  });
});

// Round 10: a closed relay- key in `files` matched another open file displayed under exactly
// that text. A reserved relay key (relay-…, …-w…) names one document: it needs that exact
// connected key, and is otherwise reported as skipped, never matched by name.
describe("selectSearchFiles with a reserved relay key", () => {
  const closed = "relay-mhx2k3-ab12cd34";
  const impostor: ConnectedFile = { fileKey: "k-imp", fileName: closed, editorType: "figma" };

  test("a closed relay- key is skipped, not matched to a file displayed under it", () => {
    for (const entry of [closed, ` ${closed} `, "AbCdEfGhIjKlMnOpQrStUv-wq7z0"]) {
      const impostorNamed = { ...impostor, fileName: entry.trim() };
      const { selected, skipped } = selectSearchFiles([impostorNamed, system], {
        files: [entry],
      });
      expect(selected).toEqual([]);
      expect(skipped).toEqual([{ fileName: entry, reason: expect.stringContaining("Not open") }]);
    }
  });

  test("an open relay- key is selected by that exact key", () => {
    const open: ConnectedFile = { fileKey: closed, fileName: "Kit", editorType: "figma" };
    const { selected } = selectSearchFiles([open, impostor], { files: [` ${closed}`] });
    expect(keys(selected)).toEqual([closed]);
  });
});
