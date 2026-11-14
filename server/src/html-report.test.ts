import { expect, test } from "bun:test";
import { addHtmlImportReport } from "./html-report.js";

const none = { skipped: {}, notes: [] };

test("an import with nothing skipped returns the plugin's fields untouched", () => {
  const data = { nodeId: "1:2", layerCount: 3 };
  expect(addHtmlImportReport(data, none, { relaySerializer: true, port: 1994 })).toEqual(data);
});

test("the server's image counts merge into the plugin's skipped list", () => {
  const data = {
    nodeId: "1:2",
    skipped: [
      { feature: "gradient", count: 4 },
      { feature: "image-not-loaded", count: 1 },
    ],
  };
  const images = { skipped: { "image-not-loaded": 2 }, notes: [] };
  expect(addHtmlImportReport(data, images, { relaySerializer: true, port: 1994 })).toEqual({
    nodeId: "1:2",
    skipped: [
      { feature: "image-not-loaded", count: 3 },
      { feature: "gradient", count: 4 },
    ].sort((a, b) => b.count - a.count),
  });
});

test("server-only skips create the list; ties sort by name", () => {
  const images = { skipped: { "image-not-loaded": 2 }, notes: [] };
  const out = addHtmlImportReport({ nodeId: "1:2" }, images, { relaySerializer: true, port: 1 });
  expect(out).toEqual({ nodeId: "1:2", skipped: [{ feature: "image-not-loaded", count: 2 }] });
  const tie = addHtmlImportReport({ skipped: [{ feature: "transform", count: 2 }] }, images, {
    relaySerializer: true,
    port: 1,
  }) as { skipped: Array<{ feature: string }> };
  expect(tie.skipped.map((s) => s.feature)).toEqual(["image-not-loaded", "transform"]);
});

test("the image notes reach the agent only when there are some", () => {
  const images = { skipped: {}, notes: ["Image not loaded (a.png): offline"] };
  expect(addHtmlImportReport({ nodeId: "1" }, images, { relaySerializer: true, port: 1 })).toEqual({
    nodeId: "1",
    notes: ["Image not loaded (a.png): offline"],
  });
});

test("JSON made without the relay's serializer gets a note naming where to get it", () => {
  const out = addHtmlImportReport({ nodeId: "1" }, none, {
    relaySerializer: false,
    port: 1994,
  }) as {
    note: string;
  };
  expect(out.note).toContain("http://127.0.0.1:1994/html-to-figma.js");
  expect(out.note).toContain("htmlFigma.htmlToFigmaAsync('body')");
});

test("a result that is not an object is left alone", () => {
  expect(addHtmlImportReport(undefined, none, { relaySerializer: false, port: 1 })).toBeUndefined();
});
