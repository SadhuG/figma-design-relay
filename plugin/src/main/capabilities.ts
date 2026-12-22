/**
 * Which tools work in which Figma editor.
 *
 * Before phase 6 the relay knew one fact — Dev Mode is read-only — because it
 * only ran in design files. Opening FigJam and Slides makes editor differences
 * structural: `figma.createPage()` does not exist outside design files, sticky
 * notes and connectors exist only in FigJam, slide nodes only in Slides.
 *
 * Anything absent from this table is allowed everywhere. That keeps read tools
 * and future additions working by default; only genuine restrictions are listed.
 *
 * `editor` is passed in rather than read from the `figma` global so the gate
 * stays unit-testable under Bun — Dev Mode needs a paid seat, so a test is the
 * only way its refusals get exercised.
 */

export type EditorType = "figma" | "figjam" | "slides" | "dev";

export interface Capability {
  editors: EditorType[];
  /** Appended to the refusal so the caller learns why, not just that. */
  reason?: string;
  /** The MCP tool to name in the refusal, when it differs from the request type. */
  tool?: string;
  /** Reachable editors to advertise when latent support is absent from the manifest. */
  guidanceEditors?: EditorType[];
}

const EDITOR_LABEL: Record<EditorType, string> = {
  figma: "design editor",
  figjam: "FigJam",
  slides: "Slides",
  dev: "Dev Mode",
};

/** Where the plugin is, as the refusal's sentence needs it. */
const CURRENT_LABEL: Record<EditorType, string> = {
  figma: "the design editor",
  figjam: "FigJam",
  slides: "Slides",
  dev: "Dev Mode",
};

/** What kind of file to open instead, for the refusal's next step. */
const FILE_LABEL: Record<EditorType, string> = {
  figma: "design file",
  figjam: "FigJam board",
  slides: "Slides deck",
  dev: "design file in Dev Mode",
};

/** Editors that can be written to at all. Dev Mode never can. */
const EDITABLE: EditorType[] = ["figma", "figjam", "slides"];

const DESIGN_ONLY: EditorType[] = ["figma"];
const FIGJAM_ONLY: EditorType[] = ["figjam"];

const designWrite = (reason?: string): Capability => ({ editors: DESIGN_ONLY, reason });

/** Prototypes live in design files; Dev Mode can read them too. */
const PROTOTYPE_READ: EditorType[] = ["figma", "dev"];
const NO_PROTOTYPES = "FigJam boards and Slides decks have no prototypes";

export const CAPABILITIES: Record<string, Capability> = {
  // Design writes. Every one of these existed before phase 6 and must keep
  // behaving identically in `figma` — see the regression test.
  set_node_visibility: { editors: EDITABLE },
  set_text_content: { editors: EDITABLE },
  // TEXT nodes and FigJam text sublayers; Slides keeps its text styling to itself.
  set_text_properties: { editors: ["figma", "figjam"] },
  set_node_properties: { editors: EDITABLE },
  set_solid_fill: { editors: EDITABLE },
  set_gradient_fill: designWrite(),
  set_effects: designWrite(),
  set_stroke_properties: designWrite(),
  set_auto_layout: designWrite(),
  create_page: designWrite("figma.createPage() does not exist outside design files"),
  create_frame: designWrite(),
  create_text: { editors: EDITABLE },
  create_shape: designWrite(),
  create_image: designWrite(),
  create_svg: designWrite(),
  import_html_layers: designWrite(),
  duplicate_nodes: { editors: EDITABLE },
  duplicate_with_offset: { editors: EDITABLE },
  distribute_horizontally: { editors: EDITABLE },
  distribute_vertically: { editors: EDITABLE },
  align_to_grid: { editors: EDITABLE },
  place_below: { editors: EDITABLE },
  place_right_of: { editors: EDITABLE },
  // Sections exist in design files and FigJam only.
  fit_to_content: { editors: ["figma", "figjam"] },
  reparent_nodes: { editors: EDITABLE },
  group_nodes: { editors: EDITABLE },
  ungroup_node: { editors: EDITABLE },
  delete_nodes: { editors: EDITABLE },
  run_script: { editors: EDITABLE },
  // Save and delete write plugin data on the file. Its `list` action only reads and skips the
  // gate in the dispatcher, so Dev Mode can still list helpers.
  script_helpers: { editors: EDITABLE },
  // Append and replace write plugin data; the read action skips the gate in the dispatcher.
  file_notes: { editors: EDITABLE },
  // run_script with fonts to preload: its own type, so an older plugin refuses it unrun.
  run_script_fonts: { editors: EDITABLE, tool: "run_script" },
  import_library_asset: designWrite(),

  // Components, styles, variables, sizing and prototypes, design only.
  add_component_property: designWrite(),
  apply_effect_style: designWrite(),
  apply_paint_style: designWrite(),
  apply_text_style: designWrite(),
  bind_variables: designWrite(),
  combine_as_variants: designWrite(),
  create_component_from_node: designWrite(),
  create_effect_style: designWrite(),
  create_instance: designWrite(),
  create_paint_style: designWrite(),
  create_text_style: designWrite(),
  create_variable_collection: designWrite(),
  create_variables: designWrite(),
  create_variant_matrix: designWrite(),
  delete_component_property: designWrite(),
  delete_styles: designWrite(),
  delete_variables: designWrite(),
  edit_component_property: designWrite(),
  set_flow_starting_points: designWrite(NO_PROTOTYPES),
  set_instance_properties: designWrite(),
  set_layout_sizing: designWrite(),
  set_node_constraints: designWrite(),
  set_reactions: designWrite(NO_PROTOTYPES),
  set_variable_mode: designWrite(),
  update_style: designWrite(),
  update_variable_collection: designWrite(),
  update_variables: designWrite(),
  clear_paints: { editors: EDITABLE },
  set_image_fill: { editors: ["figma", "figjam"] },

  // Motion, design only.
  apply_animation_style: designWrite(),
  remove_animation_style: designWrite(),
  apply_manual_keyframe_track: designWrite(),
  remove_manual_keyframe_track: designWrite(),
  set_timeline_duration: designWrite(),

  // Prototype reads. Reads, so Dev Mode is allowed — the only entries that list it.
  get_prototype_connections: {
    editors: PROTOTYPE_READ,
    reason: NO_PROTOTYPES,
    guidanceEditors: DESIGN_ONLY,
  },
  trace_prototype_flow: {
    editors: PROTOTYPE_READ,
    reason: NO_PROTOTYPES,
    guidanceEditors: DESIGN_ONLY,
  },
  // Checked only when get_node is called with includePrototype; plain get_node runs everywhere.
  get_node_prototype: {
    editors: PROTOTYPE_READ,
    reason: NO_PROTOTYPES,
    tool: "get_node includePrototype",
    guidanceEditors: DESIGN_ONLY,
  },

  // FigJam only.
  create_sticky: { editors: FIGJAM_ONLY, reason: "sticky notes exist only in FigJam" },
  create_connector: { editors: FIGJAM_ONLY, reason: "connectors exist only in FigJam" },
  create_shape_with_text: {
    editors: FIGJAM_ONLY,
    reason: "shapes-with-text exist only in FigJam",
  },
  create_section: { editors: ["figma", "figjam"] },
  // The request generate_diagram sends once the server has parsed and laid out the Mermaid.
  render_diagram: {
    editors: FIGJAM_ONLY,
    reason: "diagrams are rendered as FigJam boards",
    tool: "generate_diagram",
  },
};

/**
 * Refuses a tool the current editor cannot run.
 * @param tool - The request type.
 * @param editor - `figma.editorType`.
 * @throws When the tool is listed and the editor is not among its editors.
 */
export const assertEditorSupports = (tool: string, editor: EditorType): void => {
  const capability = CAPABILITIES[tool];
  if (!capability) return;
  if (capability.editors.includes(editor)) return;

  const guidanceEditors = capability.guidanceEditors ?? capability.editors;
  const wanted = guidanceEditors.map((allowed) => EDITOR_LABEL[allowed]).join(" or ");
  const because = capability.reason ? ` (${capability.reason})` : "";
  // Dev Mode sits on a design file, so a design write only needs a mode switch;
  // anything else needs a different file altogether.
  const next =
    editor === "dev" && capability.editors.includes("figma")
      ? "Dev Mode is read-only; switch to the design editor and re-run."
      : `Run the plugin in a ${guidanceEditors
          .map((allowed) => FILE_LABEL[allowed])
          .join(" or ")} and retry, passing that file's fileKey.`;

  throw new Error(
    `${capability.tool ?? tool} requires ${wanted}${because}, but the plugin is currently in ${CURRENT_LABEL[editor]}. ${next}`
  );
};
