import { runBatch } from "../batch";
import { getSceneNodeById, isSceneNode } from "../figma/lookup";
import type { OperationInput } from "../registry";
import { previousPaintFields, readPaints, snapshotPaints, writePaints } from "./fills";

/** Whether `id` is the node itself or a layer it sits in. */
const isWithin = (node: BaseNode, id: string): boolean => {
  for (let at: BaseNode | null = node; at; at = at.parent) if (at.id === id) return true;
  return false;
};

export const setPatternFill = async ({ nodeIds, params }: OperationInput<"set_pattern_fill">) => {
  const { sourceNodeId, target = "fill" } = params;
  // Figma's own error for a missing source says nothing.
  if (!isSceneNode(await figma.getNodeByIdAsync(sourceNodeId))) {
    throw new Error(
      `No layer with id "${sourceNodeId}" to repeat. Call find_layers for its id. Nothing was changed.`
    );
  }
  // `verticalAlignment` is missing from Figma's typings, not from Figma.
  const pattern: PatternPaint & { verticalAlignment: string } = {
    type: "PATTERN",
    sourceNodeId,
    tileType: params.tileType ?? "RECTANGULAR",
    scalingFactor: params.scale ?? 1,
    spacing: params.spacing ?? { x: 0, y: 0 },
    horizontalAlignment: params.horizontalAlign ?? "START",
    verticalAlignment: params.verticalAlign ?? "START",
    opacity: params.opacity ?? 1,
  };
  return runBatch("set_pattern_fill", nodeIds, async (nodeId) => {
    const node = await getSceneNodeById(nodeId);
    if (isWithin(node, sourceNodeId)) throw new Error("A layer can't repeat inside itself.");
    const previous = snapshotPaints(node, target);
    await writePaints(node, [pattern], target);
    const written = readPaints(node, target);
    if (typeof written === "symbol" || written[0]?.type !== "PATTERN") {
      throw new Error(`Figma did not confirm the pattern ${target} on ${node.id}`);
    }
    return {
      nodeId: node.id,
      nodeName: node.name,
      target,
      sourceNodeId,
      ...previousPaintFields(previous, "previousPaints"),
      verified: true,
    };
  });
};
