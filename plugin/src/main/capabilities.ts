/** Which tools work in which Figma editor. Anything absent from the table is allowed everywhere. */
import { fail } from "./util";

export type EditorType = "figma" | "figjam" | "slides" | "dev";

export interface Capability {
  editors: EditorType[];
  /** Appended to the refusal so the caller learns why, not just that. */
  reason?: string;
  /** The MCP tool to name in the refusal, when it differs from the request type. */
  tool?: string;
  /** Editors to advertise in place of `editors`. */
  guidanceEditors?: EditorType[];
}

/** How a refusal names each editor: as a requirement, as where the plugin is, and as a file. */
const EDITORS: Record<EditorType, { needs: string; at: string; file: string }> = {
  figma: { needs: "design editor", at: "the design editor", file: "design file" },
  figjam: { needs: "FigJam", at: "FigJam", file: "FigJam board" },
  slides: { needs: "Slides", at: "Slides", file: "Slides deck" },
  dev: { needs: "Dev Mode", at: "Dev Mode", file: "design file in Dev Mode" },
};

const all = (editors: EditorType[], tools: string): Record<string, Capability> =>
  Object.fromEntries(tools.split(" ").map((tool) => [tool, { editors }]));

/** Every editor that can be written to: Dev Mode never can. */
const EDITABLE: EditorType[] = ["figma", "figjam", "slides"];

/** Prototypes live in design files; Dev Mode can read them too. */
const prototypeRead: Capability = {
  editors: ["figma", "dev"],
  reason: "FigJam boards and Slides decks have no prototypes",
  guidanceEditors: ["figma"],
};

const prototypeWrite: Capability = { editors: ["figma"], reason: prototypeRead.reason };

const figjamOnly = (reason: string): Capability => ({ editors: ["figjam"], reason });

export const CAPABILITIES: Record<string, Capability> = {
  // script_helpers' `list` and file_notes' `read` only read, and skip the gate in the dispatcher.
  ...all(
    EDITABLE,
    "set_node_visibility set_text_content set_node_properties set_solid_fill create_text duplicate_nodes duplicate_with_offset distribute_horizontally distribute_vertically align_to_grid place_below place_right_of reparent_nodes group_nodes ungroup_node delete_nodes run_script script_helpers file_notes clear_paints"
  ),
  // run_script with fonts to preload: its own type, so an older plugin refuses it unrun.
  run_script_fonts: { editors: EDITABLE, tool: "run_script" },
  ...all(["figma", "figjam"], "set_text_properties fit_to_content create_section set_image_fill"),
  ...all(
    ["figma"],
    "set_gradient_fill set_pattern_fill set_effects set_stroke_properties set_auto_layout place_in_grid create_frame create_shape create_image create_svg import_html_layers import_library_asset apply_animation_style remove_animation_style apply_manual_keyframe_track remove_manual_keyframe_track set_timeline_duration"
  ),
  // Components, styles, variables and sizing, from upstream.
  ...all(
    ["figma"],
    "add_component_property apply_effect_style apply_paint_style apply_text_style bind_variables combine_as_variants create_component_from_node create_effect_style create_instance create_paint_style create_text_style create_variable_collection create_variables create_variant_matrix delete_component_property delete_styles delete_variables edit_component_property set_instance_properties set_layout_sizing set_node_constraints set_variable_mode update_style update_variable_collection update_variables"
  ),
  set_flow_starting_points: prototypeWrite,
  set_reactions: prototypeWrite,
  create_page: {
    editors: ["figma"],
    reason: "figma.createPage() does not exist outside design files",
  },
  get_prototype_connections: prototypeRead,
  trace_prototype_flow: prototypeRead,
  // Checked only when get_node is called with includePrototype; plain get_node runs everywhere.
  get_node_prototype: { ...prototypeRead, tool: "get_node includePrototype" },
  create_sticky: figjamOnly("sticky notes exist only in FigJam"),
  create_connector: figjamOnly("connectors exist only in FigJam"),
  create_shape_with_text: figjamOnly("shapes-with-text exist only in FigJam"),
  render_diagram: {
    ...figjamOnly("diagrams are rendered as FigJam boards"),
    tool: "generate_diagram",
  },
};

/** Refuses a tool the current editor cannot run. */
export const assertEditorSupports = (tool: string, editor: EditorType): void => {
  const capability = CAPABILITIES[tool];
  if (!capability || capability.editors.includes(editor)) return;
  const { editors, reason, tool: name = tool, guidanceEditors = editors } = capability;
  const list = (key: "needs" | "file") =>
    guidanceEditors.map((allowed) => EDITORS[allowed][key]).join(" or ");
  // Dev Mode sits on a design file, so a design write only needs a mode switch.
  const next =
    editor === "dev" && editors.includes("figma")
      ? "Dev Mode is read-only; switch to the design editor and re-run."
      : `Run the plugin in a ${list("file")} and retry, passing that file's fileKey.`;
  fail(
    `${name} requires ${list("needs")}${reason ? ` (${reason})` : ""}, but the plugin is currently in ${EDITORS[editor].at}. ${next}`
  );
};
