/**
 * The seven layout helpers. Positions are a node's local x/y, so a helper that relates nodes to
 * each other asks for unrotated siblings under one freely positioned parent. Every input is found
 * and checked before the first write, and duplicates are removed if any step fails.
 */
import { removeOnFailure } from "./diagram";
import { fail, isNumber } from "./util";

export type LayoutRequestType =
  | "fit_to_content"
  | "distribute_horizontally"
  | "distribute_vertically"
  | "align_to_grid"
  | "place_below"
  | "place_right_of"
  | "duplicate_with_offset";

export interface LayoutParams {
  padding?: number;
  gridSize?: number;
  relativeToId?: string;
  gap?: number;
  align?: "start" | "center";
  offsetX?: number;
  offsetY?: number;
}

export interface LayoutApi {
  /** Resolves a scene node, throwing an actionable error when it does not exist. */
  getSceneNodeById(id: string): Promise<SceneNode>;
}

type Positioned = FrameNode;

/** The nodes of a list that names each once. */
const resolveDistinct = async (
  type: string,
  ids: readonly string[],
  api: LayoutApi
): Promise<Positioned[]> => {
  const twice = ids.find((id, i) => ids.indexOf(id) !== i);
  if (twice !== undefined) fail(`${type} lists ${twice} twice. Pass each node once.`);
  const nodes: Positioned[] = [];
  for (const id of ids) nodes.push((await api.getSceneNodeById(id)) as Positioned);
  return nodes;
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

/** Siblings under one parent, freely positioned and unrotated. */
const assertArrangeable = (type: string, nodes: Positioned[]): void => {
  for (const node of nodes) {
    if (node.parent?.id !== nodes[0].parent?.id) {
      fail(
        `${type} needs nodes with the same parent, since x/y are relative to it. ${node.id} has a different parent from ${nodes[0].id}; reparent_nodes can bring them together.`
      );
    }
    assertFreelyPositioned(type, node);
    assertUnrotated(type, node);
  }
};

/** An axis's position and size keys, so one body serves both directions. */
const AXES = {
  x: { at: "x", size: "width" },
  y: { at: "y", size: "height" },
} as const;

/** Equalizes the gaps between siblings. The first and last stay put. */
async function distribute(type: LayoutRequestType, ids: readonly string[], api: LayoutApi) {
  if (ids.length < 3) fail(`${type} needs at least 3 nodes; the first and last stay put.`);
  const nodes = await resolveDistinct(type, ids, api);
  assertArrangeable(type, nodes);
  const horizontal = type === "distribute_horizontally";
  const { at, size } = horizontal ? AXES.x : AXES.y;
  const sorted = [...nodes].sort((a, b) => a[at] - b[at]);
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const filled = sorted.reduce((sum, node) => sum + node[size], 0);
  const gap = (last[at] + last[size] - first[at] - filled) / (sorted.length - 1);

  let cursor = first[at] + first[size];
  const results = sorted.slice(1, -1).map((node) => {
    const next = cursor + gap;
    node[at] = next;
    cursor = next + node[size];
    return { nodeId: node.id, [at]: next };
  });
  const axis = horizontal ? "horizontal" : "vertical";
  return { axis, gap, movedCount: results.length, results };
}

/** Snaps freely positioned nodes to a grid in their own parent's coordinates. */
async function alignToGrid(ids: readonly string[], { gridSize }: LayoutParams, api: LayoutApi) {
  if (!isNumber(gridSize) || gridSize <= 0) {
    return fail("align_to_grid needs a positive gridSize.");
  }
  if (ids.length === 0) fail("align_to_grid needs at least one node id.");
  const nodes = await resolveDistinct("align_to_grid", ids, api);
  for (const node of nodes) assertFreelyPositioned("align_to_grid", node);
  // `+ 0` turns -0, which reads as a bug in results, into 0.
  const snap = (value: number) => Math.round(value / gridSize) * gridSize + 0;
  const results = nodes.map((node) => {
    node.x = snap(node.x);
    node.y = snap(node.y);
    return { nodeId: node.id, x: node.x, y: node.y };
  });
  return { gridSize, updatedCount: results.length, results };
}

/** Places a node below or right of a sibling, start-aligned or centred on it. */
async function placeRelative(
  type: LayoutRequestType,
  [nodeId]: readonly string[],
  { relativeToId, gap = 0, align }: LayoutParams,
  api: LayoutApi
) {
  if (!nodeId) fail(`${type} needs the id of the node to move.`);
  if (typeof relativeToId !== "string") {
    return fail(`${type} needs relativeToId, the reference node.`);
  }
  if (relativeToId === nodeId) fail(`${type} cannot place ${nodeId} relative to itself.`);
  if (!isNumber(gap) || gap < 0) fail(`${type} needs a gap of 0 or more.`);
  const [target, reference] = await resolveDistinct(type, [nodeId, relativeToId], api);
  assertArrangeable(type, [reference, target]);
  const [main, cross] = type === "place_below" ? [AXES.y, AXES.x] : [AXES.x, AXES.y];
  target[main.at] = reference[main.at] + reference[main.size] + gap;
  const inset = align === "center" ? (reference[cross.size] - target[cross.size]) / 2 : 0;
  target[cross.at] = reference[cross.at] + inset;
  return { nodeId: target.id, nodeName: target.name, x: target.x, y: target.y };
}

/** Fits a section around its children. It keeps its origin; the children move to the padding. */
async function fitToContent(
  [nodeId]: readonly string[],
  { padding = 0 }: LayoutParams,
  api: LayoutApi
) {
  if (!nodeId) fail("fit_to_content needs a section id.");
  if (!isNumber(padding) || padding < 0) fail("fit_to_content needs a padding of 0 or more.");
  const section = await api.getSceneNodeById(nodeId);
  if (section.type !== "SECTION") {
    return fail(
      `fit_to_content only supports SECTION nodes (got ${section.type}: ${nodeId}). For a frame, use set_auto_layout with hug sizing.`
    );
  }
  const children = [...section.children] as Positioned[];
  for (const node of children) assertUnrotated("fit_to_content", node);
  /** Moves the children on one axis and returns the section's size along it. */
  const fit = ({ at, size }: (typeof AXES)["x" | "y"]): number => {
    if (children.length === 0) return Math.max(padding * 2, 0.01);
    const min = Math.min(...children.map((child) => child[at]));
    const max = Math.max(...children.map((child) => child[at] + child[size]));
    if (min !== padding) for (const child of children) child[at] += padding - min;
    return Math.max(max - min + padding * 2, 0.01);
  };
  section.resizeWithoutConstraints(fit(AXES.x), fit(AXES.y));
  const { id, name, x, y, width, height } = section;
  return { nodeId: id, nodeName: name, x, y, width, height, childCount: children.length };
}

/** Refuses a layer inside an instance: Figma accepts no new children anywhere in one. */
export function assertDuplicableInPlace(type: string, node: BaseNode): void {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === "INSTANCE") {
      fail(
        `${type}: ${node.id} sits inside the instance ${parent.id}, and Figma cannot add a copy there. Duplicate the instance instead, or detach it first.`
      );
    }
  }
}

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

async function duplicateWithOffset(
  ids: readonly string[],
  { offsetX: x, offsetY: y }: LayoutParams,
  api: LayoutApi
) {
  const type = "duplicate_with_offset";
  if (!isNumber(x) || !isNumber(y)) return fail(`${type} needs numeric offsetX and offsetY.`);
  if (ids.length === 0) fail(`${type} needs at least one node id.`);
  const nodes = await resolveDistinct(type, ids, api);
  for (const node of nodes) {
    if (typeof node.clone !== "function") {
      fail(`${type}: ${node.id} (${node.type}) does not support duplication.`);
    }
    assertFreelyPositioned(type, node);
    assertDuplicableInPlace(type, node);
  }
  return duplicateInPlace(nodes, { x, y });
}

/**
 * Runs one layout helper on the request's node ids.
 * @throws Before any write when an input cannot be honoured.
 */
export async function executeLayoutAction(
  type: LayoutRequestType,
  nodeIds: readonly string[],
  params: LayoutParams,
  api: LayoutApi
): Promise<Record<string, unknown>> {
  switch (type) {
    case "distribute_horizontally":
    case "distribute_vertically":
      return distribute(type, nodeIds, api);
    case "align_to_grid":
      return alignToGrid(nodeIds, params, api);
    case "place_below":
    case "place_right_of":
      return placeRelative(type, nodeIds, params, api);
    case "fit_to_content":
      return fitToContent(nodeIds, params, api);
    case "duplicate_with_offset":
      return duplicateWithOffset(nodeIds, params, api);
  }
}
