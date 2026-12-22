import { expect, spyOn, test } from "bun:test";
import {
  MAX_NOTES_CHARS,
  NOTES_KEY,
  appendNote,
  hasNotes,
  readNotes,
  replaceNotes,
  type NotesRoot,
} from "./file-notes";

const fakeRoot = (initial?: string): NotesRoot & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  if (initial !== undefined) data.set(NOTES_KEY, initial);
  return {
    data,
    getPluginData: (key) => data.get(key) ?? "",
    setPluginData: (key, value) => {
      if (value === "") data.delete(key);
      else data.set(key, value);
    },
  };
};

const at = new Date("2026-11-14T10:00:00.000Z");

test("append adds time and agent", () => {
  const root = fakeRoot();
  const result = appendNote(root, "Built the header", "claude-code", at);
  expect(result.entries).toEqual([
    { at: "2026-11-14T10:00:00.000Z", agent: "claude-code", text: "Built the header" },
  ]);
  const again = appendNote(root, "Footer left", undefined, at);
  expect(again.entries.map((e) => e.agent)).toEqual(["claude-code", "unknown agent"]);
  expect(readNotes(root).entries).toHaveLength(2);
  expect(readNotes(root).totalChars).toBe(root.data.get(NOTES_KEY)!.length);
  expect(readNotes(root).limit).toBe(MAX_NOTES_CHARS);
  expect(hasNotes(root)).toBe(true);
});

test("cap refuses with the size", () => {
  const root = fakeRoot();
  for (let i = 0; i < 4; i++) appendNote(root, "x".repeat(4000), "a", at);
  const before = root.data.get(NOTES_KEY)!;
  let message = "";
  try {
    for (let i = 0; i < 2; i++) appendNote(root, "y".repeat(4000), "a", at);
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toMatch(
    /^Notes are \d+ characters; this entry would make \d+, over the 20000 limit\. Call file_notes with action replace to rewrite them shorter\.$/
  );
  expect(message).toContain(`Notes are ${root.data.get(NOTES_KEY)!.length} characters`);
  expect(root.data.get(NOTES_KEY)!.length).toBeLessThanOrEqual(MAX_NOTES_CHARS);
  expect(before.length).toBeLessThanOrEqual(root.data.get(NOTES_KEY)!.length);
});

test("replace overwrites", () => {
  const root = fakeRoot();
  appendNote(root, "one", "a", at);
  appendNote(root, "two", "a", at);
  const result = replaceNotes(root, "summary", "b", at);
  expect(result.entries).toEqual([{ at: at.toISOString(), agent: "b", text: "summary" }]);
  expect(readNotes(root).entries).toHaveLength(1);
});

test("replace with empty text clears", () => {
  const root = fakeRoot();
  appendNote(root, "one", "a", at);
  const result = replaceNotes(root, "", "a", at);
  expect(result.entries).toEqual([]);
  expect(root.data.has(NOTES_KEY)).toBe(false);
  expect(hasNotes(root)).toBe(false);
});

test("corrupt value reads empty with a note", () => {
  const root = fakeRoot("{not json");
  const read = readNotes(root);
  expect(read.entries).toEqual([]);
  expect(read.note).toContain("unreadable");
  expect(hasNotes(root)).toBe(false);
  // The next append overwrites it.
  appendNote(root, "fresh", "a", at);
  expect(readNotes(root).note).toBeUndefined();
  expect(readNotes(root).entries).toHaveLength(1);
});

test("hasNotes parses the stored text only when it changes", () => {
  const root = fakeRoot();
  appendNote(root, "x".repeat(3000), "a", at);
  const parse = spyOn(JSON, "parse");
  try {
    // A selection change asks again and again: the same stored text is parsed once.
    for (let i = 0; i < 50; i++) expect(hasNotes(root)).toBe(true);
    expect(parse.mock.calls.length).toBeLessThanOrEqual(1);
    // A designer's undo (or any write) changes the text, and the answer follows it.
    root.data.delete(NOTES_KEY);
    expect(hasNotes(root)).toBe(false);
    root.data.set(NOTES_KEY, "{not json");
    expect(hasNotes(root)).toBe(false);
    root.data.set(NOTES_KEY, JSON.stringify([{ at: "t", agent: "a", text: "back" }]));
    expect(hasNotes(root)).toBe(true);
    expect(parse.mock.calls.length).toBeLessThanOrEqual(3);
  } finally {
    parse.mockRestore();
  }
});

test("a stored value of the wrong shape reads as unreadable", () => {
  expect(readNotes(fakeRoot('[{"at":1}]')).note).toBeDefined();
  expect(readNotes(fakeRoot('{"a":1}')).note).toBeDefined();
});

test("append needs text and refuses over-long text", () => {
  const root = fakeRoot();
  expect(() => appendNote(root, "  ", "a", at)).toThrow("non-empty");
  expect(() => appendNote(root, undefined, "a", at)).toThrow("non-empty");
  expect(() => appendNote(root, "x".repeat(4001), "a", at)).toThrow("4000");
  expect(() => replaceNotes(root, undefined, "a", at)).toThrow("requires `text`");
});

test("a plugin-data failure names the reason", () => {
  const root: NotesRoot = {
    getPluginData: () => "",
    setPluginData: () => {
      throw new Error("Data too large.");
    },
  };
  expect(() => appendNote(root, "x", "a", at)).toThrow("Data too large");
});
