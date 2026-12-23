import { describe, expect, test } from "bun:test";
import { noMatchHint, pickFields } from "./fields.js";

const pick = (reply: unknown, ...fields: string[]) => pickFields(reply, fields);

describe("pickFields", () => {
  // [what it shows, the reply, the fields, what is left, whether anything matched]
  test.each<[string, unknown, string[], unknown, boolean]>([
    [
      "listed keys stay at every depth; children need no listing",
      { id: "1", name: "A", fills: [1], children: [{ id: "2", name: "B", fills: [2] }] },
      ["id", "name"],
      { id: "1", name: "A", children: [{ id: "2", name: "B" }] },
      true,
    ],
    [
      "lists go item by item",
      [{ id: "1", x: 1 }, { id: "2" }],
      ["id"],
      [{ id: "1" }, { id: "2" }],
      true,
    ],
    [
      "children alone is no match",
      { id: "1", children: [{ id: "2" }] },
      ["children"],
      { children: [{}] },
      false,
    ],
    ["nested values too", { fills: [{ type: "SOLID", c: 1 }] }, ["fills"], { fills: [{}] }, true],
    [
      "nested values, listed",
      { fills: [{ type: "SOLID", c: 1 }] },
      ["fills", "type"],
      { fills: [{ type: "SOLID" }] },
      true,
    ],
    ["a wrapper must be listed", { nodes: [{ id: "1" }] }, ["id"], {}, false],
    [
      "a listed wrapper",
      { nodes: [{ id: "1", x: 5 }] },
      ["nodes", "id"],
      { nodes: [{ id: "1" }] },
      true,
    ],
    ["null values pass", { id: "1", name: null, fills: null }, ["name"], { name: null }, true],
    ["null is no match", null, ["id"], null, false],
    ["odd children: null", { children: null }, ["id"], { children: null }, false],
    ["odd children: text", { children: "none" }, ["id"], { children: "none" }, false],
    [
      "odd children: an object",
      { children: { id: "2", x: 1 } },
      ["id"],
      { children: { id: "2" } },
      true,
    ],
    [
      "lists of plain values pass whole",
      { tags: [1, "a", null] },
      ["tags"],
      { tags: [1, "a", null] },
      true,
    ],
    ["plain values as children", { children: [1, "a"] }, ["id"], { children: [1, "a"] }, false],
    ["a plain list", [1, 2, 3], ["id"], [1, 2, 3], false],
  ])("%s", (_name, reply, fields, value, matched) => {
    expect(pick(reply, ...fields)).toEqual({ value, matched });
  });
});

test("a hint names the top-level keys, or says there is nothing to filter", () => {
  const hints: Array<[unknown, string]> = [
    [{ id: "1", name: "A" }, "Keys at the top level: id, name."],
    [[{ id: "1", type: "X" }, { other: 1 }], "Keys at the top level: id, type."],
    [{}, "Nothing to filter: the reply is empty."],
    [[], "Nothing to filter: the reply is empty."],
    ["text", "Nothing to filter: the reply has no objects."],
    [[1, 2], "Nothing to filter: the reply has no objects."],
    [null, "Nothing to filter: the reply has no objects."],
  ];
  for (const [reply, hint] of hints) {
    expect(noMatchHint(reply)).toBe(`None of these fields exist here. ${hint}`);
  }
});
