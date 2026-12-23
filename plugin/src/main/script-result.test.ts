import { expect, test } from "bun:test";
import { toJsonSafe } from "./script-result";

const node = { id: "1:2", name: "Card", type: "FRAME", width: 100, setPluginData() {} };
const card = { id: "1:2", name: "Card", type: "FRAME" };
const loop: Record<string, unknown> = { name: "a" };
loop.self = loop;
const shared = { k: 1 };
const unreadable = () => {
  throw new Error("node removed");
};
const broken = Object.defineProperty({ ok: 1 }, "type", { enumerable: true, get: unreadable });
/** Plugin API objects that are not nodes expose everything through prototype getters. */
class Variable {
  get id() {
    return "VariableID:1:2";
  }
  get valuesByMode() {
    return { "1:0": { r: 1 } };
  }
  get removed(): boolean {
    return unreadable();
  }
  getPublishStatusAsync() {}
}
const variable = {
  id: "VariableID:1:2",
  valuesByMode: { "1:0": { r: 1 } },
  removed: "[unreadable]",
};

test.each<[string, unknown, unknown]>([
  ["plain values", ["hi", 42, true, null, undefined, {}], ["hi", 42, true, null, undefined, {}]],
  ["nodes, by id, name and type", { created: [node], n: 1 }, { created: [card], n: 1 }],
  ["a node without a name", { ...node, name: 5 }, { id: "1:2", type: "FRAME" }],
  ["figma.mixed and other symbols", { weight: Symbol("figma.mixed") }, { weight: "mixed" }],
  ["a circular reference", loop, { name: "a", self: "[circular]" }],
  ["a repeated sibling, which is not circular", { x: shared, y: shared }, { x: shared, y: shared }],
  [
    "what JSON cannot say",
    { fn: () => 1, big: 10n, nan: NaN, inf: Infinity },
    { fn: "[function]", big: "10", nan: "NaN", inf: "Infinity" },
  ],
  ["the rest beside a getter that throws", broken, { ok: 1, type: "[unreadable]" }],
  ["objects of prototype getters", [new Variable()], [variable]],
])("toJsonSafe keeps %s", (_name, value, expected) => {
  expect(toJsonSafe(value)).toEqual(expected);
});

test("depth stops at 12 and arrays at 500", () => {
  let deep: object = { leaf: true };
  for (let i = 0; i < 14; i++) deep = { next: deep };
  const text = JSON.stringify(toJsonSafe(deep));
  expect(text).toEndWith('"[max depth]"' + "}".repeat(12));
  const items = toJsonSafe(Array.from({ length: 505 }, (_, i) => i)) as unknown[];
  expect([items.length, items[499], items[500]]).toEqual([501, 499, "[+5 more]"]);
});
