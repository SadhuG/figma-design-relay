import { expect, test } from "bun:test";
import { countLayers, htmlLayerDepth, skippedList, takeRelayFields } from "./html-import";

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
