import { expect, spyOn, test } from "bun:test";
import { hasNotes, readNotes, writeNote } from "./file-notes";

const rootWith = (raw = "") => {
  const root = {
    raw,
    getPluginData: () => root.raw,
    setPluginData: (_key: string, value: string) => void (root.raw = value),
  };
  return root;
};
const entry = (text: string, agent = "a") => ({ at: expect.any(String), agent, text });
const UNREADABLE = /unreadable/;

test("append stamps the time and agent; replace leaves one entry, or none", () => {
  const root = rootWith();
  writeNote(root, "append", "Built the header", "claude-code");
  const two = writeNote(root, "append", "Footer left", " ");
  expect(two).toEqual({
    entries: [entry("Built the header", "claude-code"), entry("Footer left", "unknown agent")],
    totalChars: root.raw.length,
    limit: 20_000,
  });
  expect(Date.parse(two.entries[0].at)).toBeCloseTo(Date.now(), -4);
  expect(readNotes(root)).toEqual(two);
  expect(hasNotes(root)).toBe(true);
  expect(writeNote(root, "replace", "summary", "b").entries).toEqual([entry("summary", "b")]);
  expect(writeNote(root, "replace", "", "b")).toMatchObject({ entries: [], totalChars: 0 });
  expect([root.raw, hasNotes(root)]).toEqual(["", false]);
});

test("a full store refuses with the sizes, and bad text is refused", () => {
  const root = rootWith();
  const fill = () => {
    for (let i = 0; i < 6; i++) writeNote(root, "append", "x".repeat(4000), "a");
  };
  expect(fill).toThrow(
    /^Notes are \d+ characters; this entry would make \d+, over the 20000 limit\. Call file_notes with action replace/
  );
  expect(readNotes(root).entries).toHaveLength(4);
  for (const text of ["  ", undefined]) {
    expect(() => writeNote(root, "append", text)).toThrow("append requires a non-empty `text`");
  }
  expect(() => writeNote(root, "replace", undefined)).toThrow("replace requires `text`");
  expect(() => writeNote(root, "append", "x".repeat(4001))).toThrow(/at most 4000 .* is 4001/);
  root.setPluginData = () => {
    throw new Error("Data too large.");
  };
  expect(() => writeNote(root, "replace", "x")).toThrow("Data too large. Shorten the notes.");
});

test("an unreadable value reads as empty with a note, until the next write", () => {
  for (const raw of ["{not json", '[{"at":1}]', '{"a":1}']) {
    const root = rootWith(raw);
    expect(readNotes(root)).toMatchObject({
      entries: [],
      totalChars: 0,
      note: expect.stringMatching(UNREADABLE),
    });
    expect(hasNotes(root)).toBe(false);
    expect(writeNote(root, "append", "fresh", "a")).not.toHaveProperty("note");
    expect(readNotes(root).entries).toEqual([entry("fresh")]);
  }
});

// The status asks on every selection change.
test("hasNotes parses the stored text only when it changes", () => {
  const root = rootWith();
  writeNote(root, "append", "x", "a");
  const parse = spyOn(JSON, "parse");
  for (let i = 0; i < 50; i++) expect(hasNotes(root)).toBe(true);
  expect(parse.mock.calls.length).toBeLessThanOrEqual(1);
  parse.mockRestore();
  root.raw = "";
  expect(hasNotes(root)).toBe(false);
});
