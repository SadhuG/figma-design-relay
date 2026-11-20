/**
 * The request types that edit a file: the plugin's capability-table entries that do not run in
 * Dev Mode (`isEditingRequest` in `plugin/src/main/undo.ts`). The bridge never sends one of
 * these to a file it only assumes is the one the caller meant. `editing.test.ts` keeps this list
 * equal to the plugin's.
 */
export const EDITING_REQUESTS: ReadonlySet<string> = new Set([
  "align_to_grid",
  "apply_animation_style",
  "apply_manual_keyframe_track",
  "create_connector",
  "create_frame",
  "create_image",
  "create_page",
  "create_section",
  "create_shape",
  "create_shape_with_text",
  "create_sticky",
  "create_svg",
  "create_text",
  "delete_nodes",
  "distribute_horizontally",
  "distribute_vertically",
  "duplicate_nodes",
  "duplicate_with_offset",
  "fit_to_content",
  "group_nodes",
  "import_html_layers",
  "import_library_asset",
  "place_below",
  "place_right_of",
  "remove_animation_style",
  "remove_manual_keyframe_track",
  "render_diagram",
  "reparent_nodes",
  "run_script",
  "set_auto_layout",
  "set_effects",
  "set_gradient_fill",
  "set_node_properties",
  "set_node_visibility",
  "set_solid_fill",
  "set_stroke_properties",
  "set_text_content",
  "set_text_properties",
  "set_timeline_duration",
  "ungroup_node",
]);

/** Whether a request type edits the file it is sent to. */
export const isEditingRequestType = (requestType: string): boolean =>
  EDITING_REQUESTS.has(requestType);
