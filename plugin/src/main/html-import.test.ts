import { expect, test } from "bun:test";
import { buildImportReport, countLayers, takeRelayFields } from "./html-import";

test("takeRelayFields takes the relay's keys off the root, keeping only valid values", () => {
  const root = {
    type: "FRAME",
    name: "body",
    relayImages: { i0: "AQ==", i1: 5 },
    relaySerializer: 1,
    relaySkipped: { gradient: 2, transform: "many", half: 1.5, less: -1, none: 0, inf: Infinity },
  };
  expect(takeRelayFields(root)).toEqual({
    images: { i0: "AQ==" },
    skipped: new Map([["gradient", 2]]),
  });
  expect(root as object).toEqual({ type: "FRAME", name: "body" });
  expect(takeRelayFields({ relayImages: ["x"] })).toEqual({ images: {}, skipped: new Map() });
});

test("a crafted relaySkipped is bounded in names and in their length", () => {
  const many = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`feature-${i}`, 1]));
  expect(takeRelayFields({ relaySkipped: many }).skipped.size).toBe(32);
  const long = { ["x".repeat(500)]: 2, ["x".repeat(400)]: 3 };
  expect([...takeRelayFields({ relaySkipped: long }).skipped]).toEqual([["x".repeat(64), 5]]);
});

test("countLayers counts every layer, and refuses a tree deeper than 500 without recursing", () => {
  const nested = (depth: number) => {
    let tree: object = { type: "FRAME" };
    for (let i = 0; i < depth; i++) tree = { type: "FRAME", children: [tree, { type: "TEXT" }, 1] };
    return tree;
  };
  expect(countLayers({ type: "FRAME", children: "none" })).toBe(1);
  expect(countLayers(nested(500))).toBe(1001);
  expect(() => countLayers(nested(501))).toThrow("nested 501 levels deep");
  expect(() => countLayers(nested(50_000))).toThrow("nested 50000 levels deep");
});

test("the report sums the serializer's, the server's and Figma's halves, biggest first", () => {
  const css = new Map(Object.entries({ transform: 1, gradient: 5, "image-not-loaded": 1 }));
  const server = {
    skipped: { "image-not-loaded": 3, filter: 1, bad: "x" },
    notes: ["n1", 1],
    note: "made elsewhere",
  };
  expect(buildImportReport(css, server, 2)).toEqual({
    skipped: [
      { feature: "image-not-loaded", count: 6 },
      { feature: "gradient", count: 5 },
      { feature: "filter", count: 1 },
      { feature: "transform", count: 1 },
    ],
    notes: ["n1"],
    note: "made elsewhere",
  });
  expect(buildImportReport(new Map(), { skipped: "x", notes: [], note: 5 })).toEqual({});
});

test("Figma's reason for a refused image is never the note cut", () => {
  const notes = ["a", "b", "c", "d", "e", "f"];
  expect(buildImportReport(new Map(), { notes }, 1, "bad").notes).toEqual([
    ...notes.slice(0, 4),
    "Figma refused an image: bad",
  ]);
  expect(buildImportReport(new Map(), { notes }).notes).toHaveLength(5);
});
