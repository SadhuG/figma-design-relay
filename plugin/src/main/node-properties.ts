/**
 * set_node_properties' patch, split into a check and an apply so a batch checks every node before
 * it writes to any. The Plugin API has no rollback, so a setter Figma itself rejects mid-batch can
 * still leave earlier nodes written.
 */
import { assign, compact, fail, pick, type Layer } from "./util";

export type NodePropertyPatch = Partial<
  Pick<Layer, "name" | "x" | "y" | "width" | "height" | "rotation" | "opacity" | "visible">
> & { cornerRadius?: number };

/** Picks the patch's known keys out of request params, ignoring anything else. */
export const readNodePropertyPatch = (params: Record<string, unknown>): NodePropertyPatch =>
  assign({}, params, {
    name: "string",
    x: "number",
    y: "number",
    width: "number",
    height: "number",
    rotation: "number",
    opacity: "number",
    cornerRadius: "number",
    visible: "boolean",
  });

/** Throws, naming the node and the property, if `node` cannot take the patch. Writes nothing. */
export const preflightNodeProperties = (node: SceneNode, patch: NodePropertyPatch): void => {
  const refuseUnless = (able: boolean, keys: (keyof NodePropertyPatch)[], what: string) => {
    if (able || keys.every((key) => patch[key] === undefined)) return;
    fail(
      `Node ${node.id} (${node.type}) does not support ${what}. Remove it from the patch or leave that node out of nodeIds.`
    );
  };
  refuseUnless("x" in node && "y" in node, ["x", "y"], "x/y positioning");
  refuseUnless("resize" in node, ["width", "height"], "resizing");
  refuseUnless("rotation" in node, ["rotation"], "rotation");
  refuseUnless("opacity" in node, ["opacity"], "opacity");
  // FigJam reports cornerRadius on these, but read-only.
  const readOnly = node.type === "SHAPE_WITH_TEXT" || node.type === "CONNECTOR";
  refuseUnless("cornerRadius" in node && !readOnly, ["cornerRadius"], "setting cornerRadius");
};

/** Applies a checked patch and returns what was set, read back from the node. */
export const applyNodeProperties = (node: SceneNode, patch: NodePropertyPatch) => {
  const { width, height, rotation, opacity, cornerRadius, ...first } = patch;
  Object.assign(node, first);
  const resized = width !== undefined || height !== undefined;
  if (resized) (node as FrameNode).resize(width ?? node.width, height ?? node.height);
  const last = compact({ rotation, opacity, cornerRadius });
  Object.assign(node, last);
  // One of a pair answers with both.
  const moved = first.x !== undefined || first.y !== undefined;
  const pairs = [...(moved ? ["x", "y"] : []), ...(resized ? ["width", "height"] : [])];
  return pick(node, ...Object.keys({ ...first, ...last }), ...pairs);
};
