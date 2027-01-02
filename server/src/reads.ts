/**
 * The request types the bridge may send to a file it only guessed (a stale fileKey, a file's
 * name, the only open file): each changes nothing, in the file or in the editor. Every other one
 * needs an exact fileKey, or none with one file open. `reads.test.ts` fails when the plugin
 * handles a type that is in neither list.
 */
export const READ_REQUESTS: ReadonlySet<string> = new Set(
  `check_layout find_free_space find_layers get_context_for_code_connect get_design_context get_document
  get_layout_tree get_libraries get_metadata get_motion_styles get_node get_node_motion
  get_prototype_connections get_screenshot get_selection get_styles get_variable_defs list_fonts
  search_design_system trace_prototype_flow whoami`.split(/\s+/)
);

/** Never sent on a guess. A tool with one reading mode (file_notes, script_helpers) is here too. */
export const CHANGING_REQUESTS: ReadonlySet<string> = new Set(
  `add_component_property align_to_grid apply_animation_style apply_effect_style
  apply_manual_keyframe_track apply_paint_style apply_text_style bind_variables cancel_job
  clear_paints combine_as_variants create_component_from_node create_connector
  create_effect_style create_frame create_image create_instance create_page create_paint_style
  create_section create_shape create_shape_with_text create_sticky create_svg create_text
  create_text_style create_variable_collection create_variables create_variant_matrix
  delete_component_property delete_nodes delete_styles delete_variables distribute_horizontally
  distribute_vertically duplicate_nodes duplicate_with_offset edit_component_property file_notes
  fit_to_content group_nodes import_html_layers import_library_asset place_below place_in_grid place_right_of
  remove_animation_style remove_manual_keyframe_track render_diagram reparent_nodes run_script
  run_script_fonts script_helpers scroll_and_zoom_into_view set_auto_layout set_effects
  set_flow_starting_points set_gradient_fill set_image_fill set_instance_properties
  set_layout_sizing set_node_constraints set_node_properties set_node_visibility set_pattern_fill
  set_reactions set_selection set_solid_fill set_stroke_properties set_text_content set_text_properties
  set_timeline_duration set_variable_mode ungroup_node update_style update_variable_collection
  update_variables`.split(/\s+/)
);

export const isReadRequest = (requestType: string): boolean => READ_REQUESTS.has(requestType);
