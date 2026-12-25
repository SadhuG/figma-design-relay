/**
 * The request types the bridge may send to a file it only guessed: a stale, expired or departed
 * fileKey, a file's name, or the only open file. Each reads the document or the account and
 * changes nothing, in the file or in the editor (selection, viewport, current page).
 *
 * Every other request type needs a fileKey connected right now, or no fileKey with exactly one
 * file open. `reads.test.ts` fails when the plugin handles a request type that is in neither
 * list, so a new tool must be classified. Server-only tools (`process_image`) never reach the
 * bridge and are in neither list.
 *
 * Even a read is forgiven only so far: a departed durable `relay-…` or `-w…` key is answered
 * by that exact key alone (see `relaunchCandidates` in `bridge.ts`).
 */
export const READ_REQUESTS: ReadonlySet<string> = new Set([
  // Reads the node's page (loadAsync) and its layers; never changes the current page.
  "check_layout",
  "find_free_space",
  "get_context_for_code_connect",
  "get_design_context",
  "get_document",
  "get_layout_tree",
  "get_libraries",
  "get_metadata",
  "get_motion_styles",
  "get_node",
  "get_node_motion",
  "get_prototype_connections",
  "get_screenshot",
  "get_selection",
  "get_styles",
  "get_variable_defs",
  // The fonts installed for this account; `refresh` re-reads that list, nothing in the file.
  "list_fonts",
  "search_design_system",
  "trace_prototype_flow",
  "whoami",
]);

/** Request types that change the file or the editor's state: never sent on a guess. */
export const CHANGING_REQUESTS: ReadonlySet<string> = new Set([
  "add_component_property",
  "align_to_grid",
  "apply_animation_style",
  "apply_effect_style",
  "apply_manual_keyframe_track",
  "apply_paint_style",
  "apply_text_style",
  "bind_variables",
  // Stops a script in exactly the job's file: never forgiven onto another file.
  "cancel_job",
  "clear_paints",
  "combine_as_variants",
  "create_component_from_node",
  "create_connector",
  "create_effect_style",
  "create_frame",
  "create_image",
  "create_instance",
  "create_page",
  "create_paint_style",
  "create_section",
  "create_shape",
  "create_shape_with_text",
  "create_sticky",
  "create_svg",
  "create_text",
  "create_text_style",
  "create_variable_collection",
  "create_variables",
  "create_variant_matrix",
  "delete_component_property",
  "delete_nodes",
  "delete_styles",
  "delete_variables",
  "distribute_horizontally",
  "distribute_vertically",
  "duplicate_nodes",
  "duplicate_with_offset",
  "edit_component_property",
  // `read` changes nothing, but append and replace write to the file; one name covers all three.
  "file_notes",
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
  "run_script_fonts",
  // `list` changes nothing, but save and delete write to the file; one name covers all three.
  "script_helpers",
  "scroll_and_zoom_into_view",
  "set_auto_layout",
  "set_effects",
  "set_flow_starting_points",
  "set_gradient_fill",
  "set_image_fill",
  "set_instance_properties",
  "set_layout_sizing",
  "set_node_constraints",
  "set_node_properties",
  "set_node_visibility",
  "set_reactions",
  "set_selection",
  "set_solid_fill",
  "set_stroke_properties",
  "set_text_content",
  "set_text_properties",
  "set_timeline_duration",
  "set_variable_mode",
  "ungroup_node",
  "update_style",
  "update_variable_collection",
  "update_variables",
]);

/** Whether a request type only reads, so a guessed file may answer it. Unknown types do not. */
export const isReadRequest = (requestType: string): boolean => READ_REQUESTS.has(requestType);
