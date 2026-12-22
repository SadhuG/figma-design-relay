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
  "cancel_job",
  "get_libraries",
  "search_design_system",
  "list_fonts",
  "check_layout",
  "find_free_space",
]);

describe("capability guard", () => {
  const source = readFileSync(new URL("./code.ts", import.meta.url), "utf8");
  const table = source.slice(
    source.indexOf("\nconst handlers = {"),
    source.indexOf("\n} satisfies ")
  );
  const cases = [...table.matchAll(/^ {2}([a-z_]+): /gm)].map((m) => m[1]);

  test("the dispatcher scan finds the cases", () => {
    expect(cases.length).toBe(66);
    expect(cases).toContain("run_script");
  });

  // A script that names fonts arrives as its own request type, so a plugin that does not know
  // it refuses before running the script; this one runs it exactly like run_script.
  test("run_script_fonts is dispatched and gated like run_script", () => {
    expect(cases).toContain("run_script_fonts");
    expect(CAPABILITIES.run_script_fonts.editors).toEqual(CAPABILITIES.run_script.editors);
    // Its refusals name the tool the agent called.
    expect(CAPABILITIES.run_script_fonts.tool).toBe("run_script");
  });

  test("every writing case has a capability entry that excludes Dev Mode", () => {
    const ungated = cases.filter((c) => {
      if (READ_ONLY_CASES.has(c)) return false;
      const cap = CAPABILITIES[c];
      return !cap || cap.editors.includes("dev");
    });
    expect(ungated).toEqual([]);
  });
});
