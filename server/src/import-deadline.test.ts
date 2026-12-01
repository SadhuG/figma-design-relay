import { expect, test } from "bun:test";
import { HTML_IMPORT_DEADLINE_MS } from "../../plugin/src/html-figma/figma/images";
import { REQUEST_TIMEOUT_MS } from "./bridge.js";

// The relay stops waiting at REQUEST_TIMEOUT_MS without telling the plugin. An HTML import must
// stop on its own before then, with room for one Figma call already in flight (about 10 s) and
// the reply to travel back.
test("the HTML import deadline stays safely under the relay's request timeout", () => {
  expect(HTML_IMPORT_DEADLINE_MS + 20_000).toBeLessThanOrEqual(REQUEST_TIMEOUT_MS);
});
