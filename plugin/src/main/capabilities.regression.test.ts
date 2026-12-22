import { describe, expect, test } from "bun:test";
import { assertEditorSupports, CAPABILITIES } from "./capabilities";

/**
 * Asserts properties rather than a list, so it keeps working as tools are
 * added: nothing may become design-only, or reach Dev Mode, without a decision
 * written down here.
 */

/** Tools that are legitimately design-only. Adding to this list is a decision. */
const DESIGN_ONLY_BY_DESIGN = new Set([
  "set_gradient_fill",
  "set_effects",
  "set_stroke_properties",
  "set_auto_layout",
  "create_page",
  "create_frame",
  "create_shape",
  "create_image",
  "create_svg",
  "import_html_layers",
  "import_library_asset",
  "apply_animation_style",
  "remove_animation_style",
  "apply_manual_keyframe_track",
  "remove_manual_keyframe_track",
  "set_timeline_duration",
  "add_component_property",
  "apply_effect_style",
  "apply_paint_style",
  "apply_text_style",
  "bind_variables",
  "combine_as_variants",
  "create_component_from_node",
  "create_effect_style",
  "create_instance",
  "create_paint_style",
  "create_text_style",
  "create_variable_collection",
  "create_variables",
  "create_variant_matrix",
  "delete_component_property",
  "delete_styles",
  "delete_variables",
  "edit_component_property",
  "set_flow_starting_points",
  "set_instance_properties",
  "set_layout_sizing",
  "set_node_constraints",
  "set_reactions",
  "set_variable_mode",
  "update_style",
  "update_variable_collection",
  "update_variables",
]);

/** Gated reads that Dev Mode may run. Every other entry in the table is a write. */
const DEV_MODE_READS = new Set([
  "get_prototype_connections",
  "trace_prototype_flow",
  "get_node_prototype",
]);

describe("capability regression", () => {
  test("no tool became design-only without being listed", () => {
    for (const [tool, capability] of Object.entries(CAPABILITIES)) {
      if (capability.editors.length === 1 && capability.editors[0] === "figma") {
        expect(DESIGN_ONLY_BY_DESIGN.has(tool), `${tool} is design-only but not listed`).toBe(true);
      }
    }
  });

  test("every listed design-only tool still works in design files", () => {
    for (const tool of DESIGN_ONLY_BY_DESIGN) {
      expect(() => assertEditorSupports(tool, "figma")).not.toThrow();
    }
  });

  test("no tool is allowed in Dev Mode by accident", () => {
    for (const [tool, capability] of Object.entries(CAPABILITIES)) {
      if (DEV_MODE_READS.has(tool)) continue;
      expect(capability.editors.includes("dev"), `${tool} allows writes in Dev Mode`).toBe(false);
    }
  });

  test("the Dev Mode reads are exactly the prototype reads", () => {
    const allowed = Object.entries(CAPABILITIES)
      .filter(([, capability]) => capability.editors.includes("dev"))
      .map(([tool]) => tool)
      .sort();
    expect(allowed).toEqual([...DEV_MODE_READS].sort());
  });

  test("every FigJam-only tool refuses the design editor with a FigJam message", () => {
    for (const [tool, capability] of Object.entries(CAPABILITIES)) {
      if (capability.editors.length === 1 && capability.editors[0] === "figjam") {
        expect(() => assertEditorSupports(tool, "figma")).toThrow(/FigJam/);
      }
    }
  });
});
