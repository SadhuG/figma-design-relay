import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { CAPABILITIES } from "../../plugin/src/main/capabilities";
import { isEditingRequest } from "../../plugin/src/main/undo";
import { CHANGING_REQUESTS, READ_REQUESTS, isReadRequest } from "./reads.js";

/**
 * Every string-literal case in the dispatcher's `switch (request.type)`, whatever characters it
 * holds (digits included), so no request type escapes classification.
 */
const requestTypesIn = (source: string): string[] => {
  const start = source.indexOf("switch (request.type)");
  expect(start).toBeGreaterThan(-1);
  const cases = source.slice(start).matchAll(/case\s+(["'`])([^"'`]+)\1\s*:/g);
  return [...new Set([...cases].map((match) => match[2]))].sort();
};

/** Every request type the plugin's dispatcher handles, read from its switch. */
const pluginRequestTypes = (): string[] =>
  requestTypesIn(
    readFileSync(path.join(import.meta.dir, "..", "..", "plugin", "src", "main", "code.ts"), "utf8")
  );

test("the case reader finds request types with digits and other characters", () => {
  const source =
    'switch (request.type) {\n  case "get_node":\n  case "create_3d_shape":\n  case "v2-read": {';
  expect(requestTypesIn(source)).toEqual(["create_3d_shape", "get_node", "v2-read"]);
});

// The bridge forgives a wrong fileKey only for a read. A new request type must be classified,
// or this fails: unclassified, it would be refused a forgiven key, never quietly let through.
test("every request the plugin handles is classified as a read or a change", () => {
  const classified = [...READ_REQUESTS, ...CHANGING_REQUESTS].sort();
  expect(classified).toEqual(pluginRequestTypes());
});

test("no request type is both a read and a change", () => {
  for (const type of READ_REQUESTS) expect(CHANGING_REQUESTS.has(type)).toBe(false);
});

test("nothing the plugin's capability table calls editing is a read", () => {
  for (const type of Object.keys(CAPABILITIES).filter(isEditingRequest)) {
    expect(isReadRequest(type)).toBe(false);
  }
});

test("selection and viewport changes are not reads", () => {
  expect(isReadRequest("set_selection")).toBe(false);
  expect(isReadRequest("scroll_and_zoom_into_view")).toBe(false);
  expect(isReadRequest("get_node")).toBe(true);
  expect(isReadRequest("some_future_tool")).toBe(false);
});

// Release 2's plugin cases: two reads, and one tool that never reaches the plugin.
test("check_layout and list_fonts are reads; process_image is server-only", () => {
  expect(isReadRequest("check_layout")).toBe(true);
  expect(isReadRequest("list_fonts")).toBe(true);
  expect(pluginRequestTypes()).not.toContain("process_image");
  expect(isReadRequest("process_image")).toBe(false);
  expect(CHANGING_REQUESTS.has("process_image")).toBe(false);
});
