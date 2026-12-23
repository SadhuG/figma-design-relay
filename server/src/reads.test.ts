import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { CAPABILITIES } from "../../plugin/src/main/capabilities";
import { layoutActions } from "../../plugin/src/main/layout-actions";
import { isEditingRequest } from "../../plugin/src/main/undo";
import { CHANGING_REQUESTS, READ_REQUESTS, isReadRequest } from "./reads.js";

/**
 * Every key of the dispatcher's `handlers` table, plain, quoted or a method, whatever characters it
 * holds (digits included), so no request type escapes classification. A spread is returned as
 * `...name`: its keys are elsewhere.
 */
const requestTypesIn = (source: string): string[] => {
  const start = source.indexOf("\nconst handlers = {");
  const end = source.indexOf("\n} satisfies ", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const keys = source
    .slice(start, end)
    .matchAll(/^ {2}(?:async )?(?:(["'`])([^"'`]+)\1|((?:\.{3})?[\w$]+))\s*[:(,]/gm);
  return [...new Set([...keys].map((match) => match[2] ?? match[3]))].sort();
};

/** Every request type the plugin's dispatcher handles: its table and the layout actions. */
const pluginRequestTypes = (): string[] => {
  const code = path.join(import.meta.dir, "..", "..", "plugin", "src", "main", "code.ts");
  // The one spread, built from `layoutActions`. Another one would fail the test below.
  return requestTypesIn(readFileSync(code, "utf8"))
    .flatMap((key) => (key === "...layoutHandlers" ? Object.keys(layoutActions) : key))
    .sort();
};

test("the table reader finds quoted keys, methods, digits, shorthands and spreads", () => {
  const source =
    '\nconst handlers = {\n  get_node: 1,\n    inner: 2,\n  "v2-read": 3,\n  create_3d_shape() {},\n  async paged() {},\n  whoami,\n  ...more,\n} satisfies X';
  expect(requestTypesIn(source)).toEqual([
    "...more",
    "create_3d_shape",
    "get_node",
    "paged",
    "v2-read",
    "whoami",
  ]);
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
