import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CAPABILITIES } from "./capabilities";

/** Dispatcher cases that never write to the document. Everything else must be gated. */
const READ_ONLY_CASES = new Set([
  "get_document",
  "get_selection",
  "get_layout_tree",
  "get_node",
  "get_prototype_connections",
  "trace_prototype_flow",
  "get_styles",
  "get_metadata",
  "get_design_context",
  "get_variable_defs",
  "get_screenshot",
  "set_selection",
  "scroll_and_zoom_into_view",
  "get_motion_styles",
  "get_node_motion",
  "get_context_for_code_connect",
  "whoami",
  "get_libraries",
  "search_design_system",
  "process_image",
]);

describe("capability guard", () => {
  const source = readFileSync(new URL("./code.ts", import.meta.url), "utf8");
  const cases = [...source.matchAll(/^ {6}case "([a-z_]+)"/gm)].map((m) => m[1]);

  test("the dispatcher scan finds the cases", () => {
    expect(cases.length).toBeGreaterThan(40);
    expect(cases).toContain("run_script");
  });

  test("every writing case has a capability entry that excludes Dev Mode", () => {
    const ungated = cases.filter((c) => {
      if (READ_ONLY_CASES.has(c)) return false;
      const cap = CAPABILITIES[c];
      return !cap || cap.editors.includes("dev");
    });
    expect(ungated).toEqual([]);
  });

  test("process_image is read-only and runs in every editor", () => {
    expect(cases).toContain("process_image");
    expect(CAPABILITIES.process_image).toBeUndefined();
  });
});
