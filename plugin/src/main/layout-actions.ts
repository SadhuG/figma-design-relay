/**
 * The seven layout helpers. Positions are a node's local x/y, so a helper that relates nodes to
 * each other asks for unrotated siblings under one freely positioned parent. Every input is found
 * and checked before the first write, and duplicates are removed if any step fails.
 */
import { removeOnFailure } from "./diagram";
import { fail, isNumber } from "./util";

/** One call: which tool, its node ids and params, and how to find a node (or throw). */
export interface LayoutCall {
  type: string;
  ids: readonly string[];
  params: Record<string, any>;
  find: (id: string) => Promise<SceneNode>;
}

type Positioned = FrameNode;

/** The nodes of a list that names each once, in the order given. */
const resolveDistinct = async ({ type, ids, find }: LayoutCall): Promise<Positioned[]> => {
  if (ids.length === 0) fail(`${type} needs at least one node id.`);
  const twice = ids.find((id, i) => ids.indexOf(id) !== i);
  if (twice !== undefined) fail(`${type} lists ${twice} twice. Pass each node once.`);
  return (await Promise.all(ids.map(find))) as Positioned[];
};

const assertFreelyPositioned = (type: string, node: Positioned): void => {
  const { id } = node;
  if (!("x" in node) || !("y" in node)) fail(`${type}: ${id} cannot be positioned.`);
  const mode = (node.parent as Partial<FrameNode> | null)?.layoutMode;
  if (typeof mode === "string" && mode !== "NONE" && node.layoutPositioning !== "ABSOLUTE") {
    fail(
      `${type}: ${id} sits in an auto-layout frame, which positions it. Use set_auto_layout to change spacing there, or move it out first.`
    );
  }
};

const assertUnrotated = (type: string, node: Positioned): void => {
  if (isNumber(node.rotation) && Math.abs(node.rotation) > 1e-9) {
    fail(
      `${type}: ${node.id} is rotated, so its width and height are not its extent on the canvas. Set its rotation to 0 first.`
    );
  }
};

/** The call's nodes: siblings under one parent, freely positioned and unrotated. */
const resolveSiblings = async (call: LayoutCall): Promise<Positioned[]> => {
  const { type } = call;
  const nodes = await resolveDistinct(call);
  for (const node of nodes) {
    if (node.parent?.id !== nodes[0].parent?.id) {
      fail(
        `${type} needs nodes with the same parent, since x/y are relative to it. ${node.id} has a different parent from ${nodes[0].id}; reparent_nodes can bring them together.`
      );
    }
    assertFreelyPositioned(type, node);
    assertUnrotated(type, node);
  }
  return nodes;
};

/** An axis's position and size keys, so one body serves both directions. */
const AXES = {
  x: { at: "x", size: "width" },
  y: { at: "y", size: "height" },
} as const;
type Axis = (typeof AXES)["x" | "y"];

/** Equalizes the gaps between siblings. The first and last stay put. */
const distribute =
  (axis: string, { at, size }: Axis) =>
  async (call: LayoutCall) => {
    if (call.ids.length < 3)
      fail(`${call.type} needs at least 3 nodes; the first and last stay put.`);
    const sorted = (await resolveSiblings(call)).sort((a, b) => a[at] - b[at]);
    const last = sorted[sorted.length - 1];
    const filled = sorted.reduce((sum, node) => sum + node[size], 0);
    const gap = (last[at] + last[size] - sorted[0][at] - filled) / (sorted.length - 1);
    let cursor = sorted[0][at] + sorted[0][size];
    const results = sorted.slice(1, -1).map((node) => {
      const next = cursor + gap;
      node[at] = next;
      cursor = next + node[size];
      return { nodeId: node.id, [at]: next };
    });
    return { axis, gap, movedCount: results.length, results };
  };

/** Places a node after a sibling on one axis, start-aligned or centred on it on the other. */
const placeAfter = (main: Axis, cross: Axis) => async (call: LayoutCall) => {
  const { type, ids, params } = call;
  const { relativeToId, gap = 0, align } = params;
  if (!ids[0]) fail(`${type} needs the id of the node to move.`);
  if (typeof relativeToId !== "string") fail(`${type} needs relativeToId, the reference node.`);
  if (relativeToId === ids[0]) fail(`${type} cannot place ${ids[0]} relative to itself.`);
  if (!isNumber(gap) || gap < 0) fail(`${type} needs a gap of 0 or more.`);
  const [reference, target] = await resolveSiblings({ ...call, ids: [relativeToId, ids[0]] });
  target[main.at] = reference[main.at] + reference[main.size] + gap;
  const inset = align === "center" ? (reference[cross.size] - target[cross.size]) / 2 : 0;
  target[cross.at] = reference[cross.at] + inset;
  return { nodeId: target.id, nodeName: target.name, x: target.x, y: target.y };
};

/** Snaps freely positioned nodes to a grid in their own parent's coordinates. */
const alignToGrid = async (call: LayoutCall) => {
  const { gridSize } = call.params;
  if (!isNumber(gridSize) || gridSize <= 0) fail("align_to_grid needs a positive gridSize.");
  const nodes = await resolveDistinct(call);
  for (const node of nodes) assertFreelyPositioned(call.type, node);
  // `+ 0` turns -0, which reads as a bug in results, into 0.
  const snap = (value: number) => Math.round(value / gridSize) * gridSize + 0;
  const results = nodes.map((node) => {
    node.x = snap(node.x);
    node.y = snap(node.y);
    return { nodeId: node.id, x: node.x, y: node.y };
  });
  return { gridSize, updatedCount: results.length, results };
};

/** Fits a section around its children. It keeps its origin; the children move to the padding. */
const fitToContent = async ({ type, ids: [nodeId], params, find }: LayoutCall) => {
  const { padding = 0 } = params;
  if (!nodeId) fail(`${type} needs a section id.`);
  if (!isNumber(padding) || padding < 0) fail(`${type} needs a padding of 0 or more.`);
  const section = await find(nodeId);
  if (section.type !== "SECTION") {
    return fail(
      `${type} only supports SECTION nodes (got ${section.type}: ${nodeId}). For a frame, use set_auto_layout with hug sizing.`
    );
  }
  const children = [...section.children] as Positioned[];
  for (const node of children) assertUnrotated(type, node);
  /** Moves the children on one axis and returns the section's size along it. */
  const fit = ({ at, size }: Axis): number => {
    if (children.length === 0) return Math.max(padding * 2, 0.01);
    const min = Math.min(...children.map((child) => child[at]));
    const max = Math.max(...children.map((child) => child[at] + child[size]));
    if (min !== padding) for (const child of children) child[at] += padding - min;
    return Math.max(max - min + padding * 2, 0.01);
  };
  section.resizeWithoutConstraints(fit(AXES.x), fit(AXES.y));
  const { id, name, x, y, width, height } = section;
  return { nodeId: id, nodeName: name, x, y, width, height, childCount: children.length };
};

/** Refuses a node Figma cannot clone, or one in an instance, which accepts no new children. */
export const assertDuplicable = (type: string, node: BaseNode): void => {
  if (!("clone" in node)) {
    fail(`${type}: ${node.id} (${node.type}) does not support duplication.`);
  }
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === "INSTANCE") {
      fail(
        `${type}: ${node.id} sits inside the instance ${parent.id}, and Figma cannot add a copy there. Duplicate the instance instead, or detach it first.`
      );
    }
  }
};

/**
 * Copies checked nodes beside their originals, moved by `offset` when given, and removes every
 * copy if one fails. Figma puts the clone of a node on another page on the current page (seen
 * live), so each copy is moved back next to its original first.
 */
export const duplicateInPlace = async (
  nodes: readonly SceneNode[],
  offset?: { x: number; y: number }
) => {
  const created: SceneNode[] = [];
  const duplicates = await removeOnFailure(created, async () =>
    nodes.map((node) => {
      const copy = (node as Positioned).clone();
      created.push(copy);
      const parent = node.parent as Positioned | null;
      if (parent && copy.parent?.id !== parent.id) {
        parent.insertChild(parent.children.findIndex((child) => child.id === node.id) + 1, copy);
      }
      if (offset) {
        copy.x = node.x + offset.x;
        copy.y = node.y + offset.y;
      }
      return {
        sourceNodeId: node.id,
        nodeId: copy.id,
        nodeName: copy.name,
        parentId: copy.parent?.id,
        ...(offset ? { x: copy.x, y: copy.y } : {}),
      };
    })
  );
  return { duplicatedCount: duplicates.length, duplicates };
};

const duplicateWithOffset = async (call: LayoutCall) => {
  const { type, params } = call;
  const { offsetX: x, offsetY: y } = params;
  if (!isNumber(x) || !isNumber(y)) return fail(`${type} needs numeric offsetX and offsetY.`);
  const nodes = await resolveDistinct(call);
  for (const node of nodes) {
    assertDuplicable(type, node);
    assertFreelyPositioned(type, node);
  }
  return duplicateInPlace(nodes, { x, y });
};

/** Each throws before any write when an input cannot be honoured. */
export const layoutActions = {
  fit_to_content: fitToContent,
  distribute_horizontally: distribute("horizontal", AXES.x),
  distribute_vertically: distribute("vertical", AXES.y),
  align_to_grid: alignToGrid,
  place_below: placeAfter(AXES.y, AXES.x),
  place_right_of: placeAfter(AXES.x, AXES.y),
  duplicate_with_offset: duplicateWithOffset,
};
