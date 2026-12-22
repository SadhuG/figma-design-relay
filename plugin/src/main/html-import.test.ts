import { expect, test } from "bun:test";
import {
  buildImportReport,
  countLayers,
  htmlLayerDepth,
  skippedList,
  takeRelayFields,
} from "./html-import";

test("takeRelayFields takes the relay's keys off the root and keeps the rest", () => {
  const root: Record<string, unknown> = {
    type: "FRAME",
    name: "body",
    relayImages: { i0: "AQ==" },
    relaySerializer: 1,
    relaySkipped: { gradient: 2 },
  };
  expect(takeRelayFields(root)).toEqual({
    relayImages: { i0: "AQ==" },
    relaySerializer: 1,
    relaySkipped: { gradient: 2 },
  });
  expect(root).toEqual({ type: "FRAME", name: "body" });
});

test("takeRelayFields ignores malformed values", () => {
  const root: Record<string, unknown> = {
    type: "FRAME",
    relayImages: ["x"],
    relaySerializer: "1",
    relaySkipped: { gradient: "many", transform: 1 },
  };
  expect(takeRelayFields(root)).toEqual({ relaySkipped: { transform: 1 } });
  expect(root).toEqual({ type: "FRAME" });
});

test("takeRelayFields bounds a crafted relaySkipped", () => {
  const many: Record<string, unknown> = {};
  for (let i = 0; i < 100; i++) many[`feature-${String(i).padStart(3, "0")}`] = 1;
  const root: Record<string, unknown> = { type: "FRAME", relaySkipped: many };
  expect(Object.keys(takeRelayFields(root).relaySkipped!)).toHaveLength(32);

  const long = "x".repeat(500);
  const odd: Record<string, unknown> = {
    type: "FRAME",
    relaySkipped: { [long]: 2, half: 1.5, negative: -1, infinite: Infinity, zero: 0, ok: 3 },
  };
  expect(takeRelayFields(odd).relaySkipped).toEqual({ ["x".repeat(64)]: 2, ok: 3 });
});

test("skippedList merges the serializer's counts with dropped images, biggest first", () => {
  expect(skippedList({ transform: 2, gradient: 5, filter: 2 }, 3)).toEqual([
    { feature: "gradient", count: 5 },
    { feature: "image-not-loaded", count: 3 },
    { feature: "filter", count: 2 },
    { feature: "transform", count: 2 },
  ]);
});

test("skippedList is empty when nothing was skipped", () => {
  expect(skippedList(undefined, 0)).toEqual([]);
  expect(skippedList({}, undefined)).toEqual([]);
});

test("htmlLayerDepth counts levels without recursing", () => {
  let deep: Record<string, unknown> = { type: "FRAME" };
  for (let i = 0; i < 5000; i++) deep = { type: "FRAME", children: [deep] };
  expect(htmlLayerDepth({ type: "FRAME" })).toBe(0);
  expect(htmlLayerDepth(deep)).toBe(5000);
  expect(htmlLayerDepth({ children: [{ children: [{}] }, {}] })).toBe(2);
});

test("countLayers counts every layer without recursing", () => {
  let deep: Record<string, unknown> = { type: "FRAME" };
  for (let i = 0; i < 5000; i++) deep = { type: "FRAME", children: [deep, { type: "TEXT" }] };
  expect(countLayers(deep)).toBe(10001);
});

test("buildImportReport merges the server's half with the plugin's, summing a feature once", () => {
  const report = buildImportReport({ gradient: 5, "image-not-loaded": 1 }, 2, {
    skipped: { "image-not-loaded": 3, filter: 1 },
    notes: ["n1"],
    note: "made elsewhere",
  });
  expect(report).toEqual({
    skipped: [
      { feature: "image-not-loaded", count: 6 },
      { feature: "gradient", count: 5 },
      { feature: "filter", count: 1 },
    ],
    notes: ["n1"],
    note: "made elsewhere",
  });
});

test("buildImportReport adds Figma's first upload error to the server's notes, at most five", () => {
  expect(
    buildImportReport(undefined, 1, { notes: ["server note"] }, "Image type is unsupported").notes
  ).toEqual(["server note", "Figma refused an image: Image type is unsupported"]);
  const many = buildImportReport(
    undefined,
    1,
    { notes: ["a", "b", "c", "d", "e", "f"] },
    "Image type is unsupported"
  );
  expect(many.notes).toHaveLength(5);
  // Figma's own reason is never the one cut.
  expect(many.notes!.at(-1)).toBe("Figma refused an image: Image type is unsupported");
  expect(buildImportReport(undefined, 1, undefined, "bad").notes).toEqual([
    "Figma refused an image: bad",
  ]);
});

test("buildImportReport adds nothing when nothing was skipped, and ignores a malformed report", () => {
  expect(buildImportReport(undefined, 0, undefined)).toEqual({});
  expect(buildImportReport({}, undefined, { skipped: "x", notes: [1, "ok"], note: 5 })).toEqual({
    notes: ["ok"],
  });
});
