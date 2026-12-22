import { expect, test } from "bun:test";
import { buildRelayReport } from "./html-report.js";

const none = { skipped: {}, notes: [] };

test("an import with nothing to report builds no report", () => {
  expect(buildRelayReport(none, { relaySerializer: true, port: 1994 })).toBeUndefined();
});

test("the image counts and reasons go into the report", () => {
  const images = {
    skipped: { "image-not-loaded": 2 },
    notes: ["Image not loaded (a.png): offline"],
  };
  expect(buildRelayReport(images, { relaySerializer: true, port: 1 })).toEqual({
    skipped: { "image-not-loaded": 2 },
    notes: ["Image not loaded (a.png): offline"],
  });
});

test("JSON made without the relay's serializer gets a note naming where to get it", () => {
  const report = buildRelayReport(none, { relaySerializer: false, port: 1994 })!;
  expect(report.note).toContain("http://127.0.0.1:1994/html-to-figma.js");
  expect(report.note).toContain("htmlFigma.htmlToFigmaAsync('body')");
});
