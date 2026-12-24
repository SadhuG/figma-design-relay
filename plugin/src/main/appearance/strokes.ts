import { getSceneNodeById } from "../figma/lookup";
import type { OperationInput } from "../registry";

const SIDE_WEIGHTS = [
  "strokeTopWeight",
  "strokeRightWeight",
  "strokeBottomWeight",
  "strokeLeftWeight",
] as const satisfies readonly (keyof IndividualStrokesMixin)[];

/** In the order they are written: a side weight overrides the uniform one. */
const FIELDS = [
  "strokeWeight",
  ...SIDE_WEIGHTS,
  "strokeAlign",
  "dashPattern",
  "strokeCap",
  "strokeJoin",
] as const;

export const setStrokeProperties = async ({
  nodeIds,
  params,
}: OperationInput<"set_stroke_properties">) => {
  const nodeId = nodeIds[0];
  if (!nodeId) {
    throw new Error("nodeIds is required for set_stroke_properties");
  }

  const node = await getSceneNodeById(nodeId);
  const fields = FIELDS.filter((field) => params[field] !== undefined);
  // Every field is checked before the first write, so a refusal leaves the layer as it was.
  for (const field of fields) {
    if (field in node) continue;
    throw new Error(
      SIDE_WEIGHTS.some((side) => side === field)
        ? `Node does not support per-side stroke weights: ${node.id} (${node.type})`
        : `Node does not support ${field}: ${node.id}`
    );
  }

  const applied: Record<string, unknown> = {};
  for (const field of fields) {
    Object.assign(node, { [field]: params[field] });
    applied[field] = params[field];
  }

  return {
    nodeId: node.id,
    nodeName: node.name,
    applied,
  };
};
