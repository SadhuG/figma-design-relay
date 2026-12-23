import { describe, expect, test } from "bun:test";
import {
  MAX_HELPER_CHARS,
  MAX_USE,
  deleteHelper,
  listHelpers,
  loadHelpers,
  saveHelper,
} from "./helpers-store";

/** A stand-in for figma.root: plugin data in a Map. */
const fakeRoot = () => {
  const data = new Map<string, string>();
  return {
    data,
    getPluginData: (key: string) => data.get(key) ?? "",
    setPluginData: (key: string, value: string) => {
      if (value === "") data.delete(key);
      else data.set(key, value);
    },
    getPluginDataKeys: () => [...data.keys()],
  };
};

describe("script helper store", () => {
  test("save, list and delete round trip", () => {
    const root = fakeRoot();
    root.setPluginData("somethingElse", "keep");
    saveHelper(root, "slug-tools", "return { slug: (s) => s.toLowerCase() };");
    saveHelper(root, "colors", "return { red: { r: 1, g: 0, b: 0 } };");
    expect(root.data.has("relayHelper:colors")).toBe(true);
    expect(listHelpers(root).map((h) => h.name)).toEqual(["colors", "slug-tools"]);
    expect(listHelpers(root)[1]).toMatchObject({
      name: "slug-tools",
      characters: "return { slug: (s) => s.toLowerCase() };".length,
    });
    // Saving again replaces.
    saveHelper(root, "colors", "return {};");
    expect(loadHelpers(root, ["colors"])).toEqual([{ name: "colors", code: "return {};" }]);
    expect(deleteHelper(root, "colors")).toEqual({ deleted: true });
    expect(deleteHelper(root, "colors")).toEqual({ deleted: false });
    expect(listHelpers(root).map((h) => h.name)).toEqual(["slug-tools"]);
    expect(root.data.get("somethingElse")).toBe("keep");
  });

  test("name and size limits", () => {
    const root = fakeRoot();
    for (const bad of ["", "Upper", "1abc", "has space", "a".repeat(41), "under_score"]) {
      expect(() => saveHelper(root, bad, "return {};")).toThrow(/name/i);
    }
    expect(() => saveHelper(root, "a".repeat(40), "return {};")).not.toThrow();
    expect(() => saveHelper(root, "big", "x".repeat(MAX_HELPER_CHARS + 1))).toThrow(/50000/);
    expect(() => saveHelper(root, "big", "x".repeat(MAX_HELPER_CHARS))).not.toThrow();
    expect(() => saveHelper(root, "empty", "  ")).toThrow(/code/);
    expect(() => deleteHelper(root, "Bad Name")).toThrow(/name/i);
  });

  test("an unknown helper name says how to list them", () => {
    expect(() => loadHelpers(fakeRoot(), ["nope"])).toThrow(
      'No helper named "nope" in this file. Call script_helpers with action list.'
    );
  });

  test("use takes at most five helpers", () => {
    const root = fakeRoot();
    const names = ["a", "b", "c", "d", "e", "f"];
    for (const n of names) saveHelper(root, n, "return {};");
    expect(MAX_USE).toBe(5);
    expect(() => loadHelpers(root, names)).toThrow(/at most 5/);
    expect(loadHelpers(root, names.slice(0, 5))).toHaveLength(5);
  });
});

describe("saveHelper storage", () => {
  test("a failed save keeps Figma's message and gives the per-helper limit", () => {
    const root = fakeRoot();
    root.setPluginData = () => {
      throw new Error("data size exceeded");
    };
    expect(() => saveHelper(root, "a", "return {};")).toThrow(
      "data size exceeded. Figma stores at most 100 kB per helper; shorten this helper (non-ASCII characters take more room) or split it."
    );
  });
});
