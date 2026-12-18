import { describe, expect, test } from "bun:test";
import { noMatchHint, pickFields } from "./fields.js";

const box = { x: 1, y: 2, width: 100, height: 40 };

function buildTree(total: number): Record<string, unknown> {
  let made = 0;
  const make = (depth: number): Record<string, unknown> => {
    made += 1;
    const n: Record<string, unknown> = {
      id: `1:${made}`,
      name: `Layer ${made}`,
      type: "FRAME",
      visible: true,
      opacity: 1,
      fills: [{ type: "SOLID", color: { r: 0.1, g: 0.2, b: 0.3 }, opacity: 1 }],
      strokes: [],
      absoluteBoundingBox: box,
      layoutMode: "VERTICAL",
      itemSpacing: 8,
    };
    const kids: Record<string, unknown>[] = [];
    while (depth < 4 && kids.length < 5 && made < total) kids.push(make(depth + 1));
    if (kids.length > 0) n.children = kids;
    return n;
  };
  const root = make(0);
  const kids = (root.children ??= []) as Record<string, unknown>[];
  while (made < total) kids.push(make(1));
  return root;
}

function countNodes(v: any): number {
  return 1 + (v.children ?? []).reduce((s: number, c: any) => s + countNodes(c), 0);
}

describe("pickFields", () => {
  test("keeps listed keys at every depth", () => {
    const input = {
      id: "1",
      name: "A",
      type: "FRAME",
      fills: [1],
      children: [{ id: "2", name: "B", fills: [2] }],
    };
    const { value, matched } = pickFields(input, ["id", "name"]);
    expect(value).toEqual({ id: "1", name: "A", children: [{ id: "2", name: "B" }] });
    expect(matched).toBe(true);
  });

  test("children survive without being listed", () => {
    const { value } = pickFields({ id: "1", children: [{ id: "2", x: 1 }] }, ["id"]);
    expect(value).toEqual({ id: "1", children: [{ id: "2" }] });
  });

  test("arrays of objects are filtered element by element", () => {
    const { value, matched } = pickFields(
      [
        { id: "1", fills: [] },
        { id: "2", fills: [] },
      ],
      ["id"]
    );
    expect(value).toEqual([{ id: "1" }, { id: "2" }]);
    expect(matched).toBe(true);
  });

  test("listing only children is not a match", () => {
    const { matched } = pickFields({ id: "1", children: [{ id: "2" }] }, ["children"]);
    expect(matched).toBe(false);
  });

  test("nested values are filtered by the same list", () => {
    const input = { fills: [{ type: "SOLID", color: { r: 1 } }] };
    expect(pickFields(input, ["fills"]).value).toEqual({ fills: [{}] });
    expect(pickFields(input, ["fills", "type"]).value).toEqual({ fills: [{ type: "SOLID" }] });
  });

  test("wrapper keys must be listed to survive", () => {
    const reply = { truncated: false, nodes: [{ id: "1", x: 5 }] };
    expect(pickFields(reply, ["id"]).value).toEqual({});
    expect(pickFields(reply, ["nodes", "id"]).value).toEqual({ nodes: [{ id: "1" }] });
  });

  test("no match reports the top-level keys", () => {
    const input = { id: "1", name: "A" };
    const { value, matched } = pickFields(input, ["bogus"]);
    expect(matched).toBe(false);
    expect(value).toEqual({});
    expect(noMatchHint(input)).toBe(
      "None of these fields exist here. Keys at the top level: id, name."
    );
    expect(noMatchHint([{ id: "1", type: "X" }, { other: 1 }])).toBe(
      "None of these fields exist here. Keys at the top level: id, type."
    );
  });

  test("an empty object or list says the reply is empty", () => {
    const hint = "None of these fields exist here. Nothing to filter: the reply is empty.";
    expect(noMatchHint({})).toBe(hint);
    expect(noMatchHint([])).toBe(hint);
  });

  test("a reply with no objects in it says so", () => {
    const hint = "None of these fields exist here. Nothing to filter: the reply has no objects.";
    expect(noMatchHint("text")).toBe(hint);
    expect(noMatchHint([1, 2])).toBe(hint);
    expect(noMatchHint(null)).toBe(hint);
  });

  test("null values pass through, and null itself is not a match", () => {
    const { value, matched } = pickFields({ id: "1", name: null, fills: null }, ["name"]);
    expect(value).toEqual({ name: null });
    expect(matched).toBe(true);
    expect(pickFields(null, ["id"])).toEqual({ value: null, matched: false });
    expect(pickFields({ id: "1", children: null }, ["id"]).value).toEqual({
      id: "1",
      children: null,
    });
  });

  test("a children value that is not an array is kept as it is, filtered if it is an object", () => {
    expect(pickFields({ id: "1", children: "none" }, ["id"]).value).toEqual({
      id: "1",
      children: "none",
    });
    expect(pickFields({ id: "1", children: { id: "2", x: 1 } }, ["id"]).value).toEqual({
      id: "1",
      children: { id: "2" },
    });
  });

  test("arrays of primitives pass through whole, listed or inside children", () => {
    expect(pickFields({ id: "1", tags: [1, "a", null] }, ["tags"]).value).toEqual({
      tags: [1, "a", null],
    });
    expect(pickFields({ children: [1, "a"] }, ["id"]).value).toEqual({ children: [1, "a"] });
    expect(pickFields([1, 2, 3], ["id"])).toEqual({ value: [1, 2, 3], matched: false });
  });

  test("a 1,000-node fixture filtered to id and name is under half its JSON length", () => {
    const tree = buildTree(1000);
    expect(countNodes(tree)).toBe(1000);
    const before = JSON.stringify(tree).length;
    const { value } = pickFields(tree, ["id", "name"]);
    const after = JSON.stringify(value).length;
    expect(countNodes(value)).toBe(1000);
    expect(after).toBeLessThan(before / 2);
  });
});
