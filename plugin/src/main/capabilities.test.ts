import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { assertEditorSupports, CAPABILITIES, type EditorType } from "./capabilities";
import { layoutActions } from "./layout-actions";
import { registry } from "./registry";

const words = (text: string) => text.trim().split(/\s+/);

/** Tools that never write to the document. Every other one must be gated. */
const READS = words(`get_document get_selection get_layout_tree get_node get_prototype_connections
  trace_prototype_flow get_styles get_metadata get_design_context get_variable_defs get_screenshot
  set_selection scroll_and_zoom_into_view get_motion_styles get_node_motion
  get_context_for_code_connect whoami cancel_job get_libraries search_design_system list_fonts
  check_layout find_free_space find_layers`);
/** Reads a design file and Dev Mode have, and boards and decks do not. */
const PROTOTYPE_READS = words("get_node_prototype get_prototype_connections trace_prototype_flow");
/** Adding to one of these lists is a decision: nothing narrows by accident. */
const DESIGN_ONLY =
  words(`set_gradient_fill set_pattern_fill set_effects set_stroke_properties set_auto_layout
  place_in_grid  create_page create_frame create_shape create_image create_svg import_html_layers
  import_library_asset apply_animation_style remove_animation_style apply_manual_keyframe_track
  remove_manual_keyframe_track set_timeline_duration
  add_component_property apply_effect_style apply_paint_style apply_text_style bind_variables
  combine_as_variants create_component_from_node create_effect_style create_instance
  create_paint_style create_text_style create_variable_collection create_variables
  create_variant_matrix delete_component_property delete_styles delete_variables
  edit_component_property set_flow_starting_points set_instance_properties set_layout_sizing
  set_node_constraints set_reactions set_variable_mode update_style update_variable_collection
  update_variables`);
const FIGJAM_ONLY = words("create_sticky create_connector create_shape_with_text render_diagram");
/** Slides has no sections, image fills or text styling through the API. */
const NOT_IN_SLIDES = words("set_text_properties fit_to_content create_section set_image_fill");

const source = readFileSync(new URL("./code.ts", import.meta.url), "utf8");
const table = source.slice(
  source.indexOf("\nconst handlers = {"),
  source.indexOf("\n} satisfies ")
);
const requestTypes = [
  ...[...table.matchAll(/^ {2}([a-z_]+): /gm)].map((m) => m[1]),
  ...Object.keys(layoutActions),
  ...Object.keys(registry),
];

const editorsOf = (tool: string) =>
  (["figma", "figjam", "slides", "dev"] as EditorType[]).filter((editor) => {
    try {
      assertEditorSupports(tool, editor);
      return true;
    } catch {
      return false;
    }
  });

test("each request type runs exactly where it should", () => {
  expect(requestTypes).toHaveLength(98);
  const expected = (tool: string) => {
    if (PROTOTYPE_READS.includes(tool)) return ["figma", "dev"];
    if (READS.includes(tool)) return ["figma", "figjam", "slides", "dev"];
    if (DESIGN_ONLY.includes(tool)) return ["figma"];
    if (FIGJAM_ONLY.includes(tool)) return ["figjam"];
    return NOT_IN_SLIDES.includes(tool) ? ["figma", "figjam"] : ["figma", "figjam", "slides"];
  };
  const all = [...new Set([...requestTypes, ...Object.keys(CAPABILITIES)])];
  expect(Object.fromEntries(all.map((tool) => [tool, editorsOf(tool)]))).toEqual(
    Object.fromEntries(all.map((tool) => [tool, expected(tool)]))
  );
  expect(editorsOf("some_future_tool")).toHaveLength(4);
});

test.each<[string, EditorType, string]>([
  [
    "create_page",
    "figjam",
    "create_page requires design editor (figma.createPage() does not exist outside design files), but the plugin is currently in FigJam. Run the plugin in a design file and retry, passing that file's fileKey.",
  ],
  [
    "create_sticky",
    "figma",
    "create_sticky requires FigJam (sticky notes exist only in FigJam), but the plugin is currently in the design editor. Run the plugin in a FigJam board and retry, passing that file's fileKey.",
  ],
  // Dev Mode sits on a design file, so a design write only needs a mode switch; FigJam's do not.
  [
    "fit_to_content",
    "dev",
    "fit_to_content requires design editor or FigJam, but the plugin is currently in Dev Mode. Dev Mode is read-only; switch to the design editor and re-run.",
  ],
  [
    "create_connector",
    "dev",
    "create_connector requires FigJam (connectors exist only in FigJam), but the plugin is currently in Dev Mode. Run the plugin in a FigJam board and retry, passing that file's fileKey.",
  ],
  // Named as the agent called it, and sent to the design editor rather than Dev Mode.
  [
    "get_node_prototype",
    "slides",
    "get_node includePrototype requires design editor (FigJam boards and Slides decks have no prototypes), but the plugin is currently in Slides. Run the plugin in a design file and retry, passing that file's fileKey.",
  ],
])("%s in %s is refused in one instruction", (tool, editor, message) => {
  expect(() => assertEditorSupports(tool, editor)).toThrow(message);
});

test("an internal request type is refused under the tool the agent called", () => {
  expect(() => assertEditorSupports("render_diagram", "figma")).toThrow(
    /^generate_diagram requires/
  );
  expect(() => assertEditorSupports("run_script_fonts", "dev")).toThrow(/^run_script requires/);
});
