/**
 * The request types the bridge may send to a file it only guessed (a stale fileKey, a file's
 * name, the only open file): each changes nothing, in the file or in the editor. Every other one
 * needs an exact fileKey, or none with one file open. `reads.test.ts` fails when the plugin
 * handles a type that is in neither list.
 */
export const READ_REQUESTS: ReadonlySet<string> = new Set(
  `check_layout find_free_space get_context_for_code_connect get_design_context get_document
  get_layout_tree get_libraries get_metadata get_motion_styles get_node get_node_motion
  get_prototype_connections get_screenshot get_selection get_styles get_variable_defs list_fonts
  search_design_system trace_prototype_flow whoami`.split(/\s+/)
);

/** Never sent on a guess. A tool with one reading mode (file_notes, script_helpers) is here too. */
export const CHANGING_REQUESTS: ReadonlySet<string> = new Set(
  `align_to_grid apply_animation_style apply_manual_keyframe_track cancel_job create_connector
  create_frame create_image create_page create_section create_shape create_shape_with_text
  create_sticky create_svg create_text delete_nodes distribute_horizontally distribute_vertically
  duplicate_nodes duplicate_with_offset file_notes fit_to_content group_nodes import_html_layers
  import_library_asset place_below place_right_of remove_animation_style
  remove_manual_keyframe_track render_diagram reparent_nodes run_script run_script_fonts
  script_helpers scroll_and_zoom_into_view set_auto_layout set_effects set_gradient_fill
  set_node_properties set_node_visibility set_selection set_solid_fill set_stroke_properties
  set_text_content set_text_properties set_timeline_duration ungroup_node`.split(/\s+/)
);

export const isReadRequest = (requestType: string): boolean => READ_REQUESTS.has(requestType);
