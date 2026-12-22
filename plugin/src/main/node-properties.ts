/**
 * set_node_properties' patch, split into a check and an apply so a batch checks every node before
 * it writes to any. The Plugin API has no rollback, so a setter Figma itself rejects mid-batch can
 * still leave earlier nodes written.
 */
import { assign, compact, fail } from "./util";

export interface NodePropertyPatch {
  name?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  rotation?: number;
  opacity?: number;
  visible?: boolean;
  cornerRadius?: number;
}

/** FigJam reports cornerRadius on these, but read-only. */
const READONLY_CORNER_RADIUS = new Set(["SHAPE_WITH_TEXT", "CONNECTOR"]);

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

const has = (patch: NodePropertyPatch, ...keys: (keyof NodePropertyPatch)[]): boolean =>
  keys.some((key) => patch[key] !== undefined);

/** Throws, naming the node and the property, if `node` cannot take the patch. Writes nothing. */
export const preflightNodeProperties = (node: SceneNode, patch: NodePropertyPatch): void => {
  const refuse = (what: string) =>
    fail(
      `Node ${node.id} (${node.type}) does not support ${what}. Remove it from the patch or leave that node out of nodeIds.`
    );
  const lacks = (key: string) => !(key in node);
  if (has(patch, "x", "y") && (lacks("x") || lacks("y"))) refuse("x/y positioning");
  if (has(patch, "width", "height") && typeof (node as Partial<FrameNode>).resize !== "function")
    refuse("resizing");
  if (has(patch, "rotation") && lacks("rotation")) refuse("rotation");
  if (has(patch, "opacity") && lacks("opacity")) refuse("opacity");
  if (
    has(patch, "cornerRadius") &&
    (lacks("cornerRadius") || READONLY_CORNER_RADIUS.has(node.type))
  ) {
    refuse("setting cornerRadius");
  }
};

/** Applies a checked patch and returns what was set, read back from the node. */
export const applyNodeProperties = (
  node: SceneNode,
  patch: NodePropertyPatch
): Record<string, unknown> => {
  const { width, height, rotation, opacity, cornerRadius, ...first } = patch;
  Object.assign(node, first);
  if (has(patch, "width", "height")) {
    (node as FrameNode).resize(width ?? node.width, height ?? node.height);
  }
  const last = compact({ rotation, opacity, cornerRadius });
  Object.assign(node, last);
  const keys = new Set(Object.keys({ ...first, ...last }));
  if (has(patch, "x", "y")) keys.add("x").add("y");
  if (has(patch, "width", "height")) keys.add("width").add("height");
  const live = node as unknown as Record<string, unknown>;
  return Object.fromEntries([...keys].map((key) => [key, live[key]]));
};
