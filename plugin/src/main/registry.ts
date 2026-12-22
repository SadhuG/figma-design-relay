/**
 * The operations ported from upstream (gethopp/figma-mcp-bridge) as modules, by request type.
 * Each keeps upstream's folder, so a later sync merges into the same file. `code.ts` runs them
 * from its own switch: the editor gate (capabilities.ts), the edit queue and the undo step apply
 * to them as to every other request.
 */
import type { PluginParamsMap } from "../../../server/src/schema";
import { setEffects } from "./appearance/effects";
import { clearPaints, setGradientFill, setSolidFill } from "./appearance/fills";
import { setStrokeProperties } from "./appearance/strokes";
import { createComponentFromNode } from "./components/fromNode";
import { createInstance, setInstanceProperties } from "./components/instances";
import {
  addComponentProperty,
  deleteComponentProperty,
  editComponentProperty,
} from "./components/properties";
import { combineAsVariants, createVariantMatrix } from "./components/variants";
import { setImageFill } from "./imports/image";
import { setFlowStartingPoints } from "./prototype/flows";
import { setReactions } from "./prototype/reactions";
import { setNodeConstraints } from "./layout/constraints";
import { setLayoutSizing } from "./layout/sizing";
import { applyPaintStyle } from "./styles/applyPaintStyle";
import {
  createEffectStyle,
  createPaintStyle,
  createTextStyle,
  deleteStyles,
  updateStyle,
} from "./styles/createStyles";
import { applyEffectStyle, applyTextStyle } from "./styles/linkStyle";
import {
  createVariableCollection,
  createVariables,
  deleteVariables,
  updateVariableCollection,
  updateVariables,
} from "./variables/authoring";
import { bindVariables, setVariableMode } from "./variables/bindings";

/** The tools handled here. */
export type RegistryTool = keyof typeof registry;

export type OperationInput<K extends keyof PluginParamsMap> = {
  nodeIds: string[];
  params: PluginParamsMap[K];
};

type Operation<K extends keyof PluginParamsMap> = (input: OperationInput<K>) => unknown;

export const registry = {
  set_solid_fill: setSolidFill,
  set_gradient_fill: setGradientFill,
  set_effects: setEffects,
  set_stroke_properties: setStrokeProperties,
  add_component_property: addComponentProperty,
  apply_effect_style: applyEffectStyle,
  apply_paint_style: applyPaintStyle,
  apply_text_style: applyTextStyle,
  bind_variables: bindVariables,
  clear_paints: clearPaints,
  combine_as_variants: combineAsVariants,
  create_component_from_node: createComponentFromNode,
  create_effect_style: createEffectStyle,
  create_instance: createInstance,
  create_paint_style: createPaintStyle,
  create_text_style: createTextStyle,
  create_variable_collection: createVariableCollection,
  create_variables: createVariables,
  create_variant_matrix: createVariantMatrix,
  delete_component_property: deleteComponentProperty,
  delete_styles: deleteStyles,
  delete_variables: deleteVariables,
  edit_component_property: editComponentProperty,
  set_flow_starting_points: setFlowStartingPoints,
  set_image_fill: setImageFill,
  set_instance_properties: setInstanceProperties,
  set_layout_sizing: setLayoutSizing,
  set_node_constraints: setNodeConstraints,
  set_reactions: setReactions,
  set_variable_mode: setVariableMode,
  update_style: updateStyle,
  update_variable_collection: updateVariableCollection,
  update_variables: updateVariables,
} satisfies { [K in keyof PluginParamsMap]?: Operation<K> };

/** Runs one of the operations above. The server has already validated the params. */
export const runOperation = async (
  type: RegistryTool,
  nodeIds: string[] | undefined,
  params: Record<string, unknown> | undefined
): Promise<unknown> => {
  // Safe: the relay sends only params its schema for this same tool accepted.
  const run = registry[type] as (input: { nodeIds: string[]; params: unknown }) => unknown;
  return run({ nodeIds: nodeIds ?? [], params: params ?? {} });
};
