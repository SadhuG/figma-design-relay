import { runBatch } from "../batch";
import { getSceneNodeById } from "../figma/lookup";
import type { OperationInput } from "../registry";
import { buildGradientPaint, readTransform, solidPaint } from "./paints";
import type { GradientPaintType } from "./paints";

export type PaintTarget = "fill" | "stroke";

/** Replaces the node's fills or strokes. */
export const applyPaints = (node: SceneNode, paints: Paint[], target: PaintTarget): void => {
  if (target === "stroke") {
    if (!("strokes" in node)) {
      throw new Error(`Node does not support strokes: ${node.id}`);
    }
    node.strokes = paints;
    return;
  }

  if (!("fills" in node)) {
    throw new Error(`Node does not support fills: ${node.id}`);
  }
  node.fills = paints;
};

/** Replaces the node's fills or strokes with a single paint. */
export const applyPaint = (node: SceneNode, paint: Paint, target: PaintTarget): void =>
  applyPaints(node, [paint], target);

/**
 * Replaces the node's fills or strokes, for a list that may hold a pattern. Figma's setters refuse
 * one; its async calls take it, since they load the layer it repeats first.
 */
export const writePaints = async (
  node: SceneNode,
  paints: Paint[],
  target: PaintTarget
): Promise<void> => {
  if (!paints.some(({ type }) => type === "PATTERN")) return applyPaints(node, paints, target);
  if (target === "stroke" && "strokes" in node) return node.setStrokesAsync(paints);
  if (target === "fill" && "fills" in node) return node.setFillsAsync(paints);
  throw new Error(`Node does not support ${target}s: ${node.id}`);
};

/** The node's fills or strokes; "mixed" across text ranges is reported as a symbol. */
export const readPaints = (node: SceneNode, target: PaintTarget) => {
  if (target === "stroke" && "strokes" in node) return node.strokes;
  if (target === "fill" && "fills" in node) return node.fills;
  throw new Error(`Node does not support ${target}s: ${node.id} (${node.type})`);
};

type PaintSnapshot = { paints: readonly Paint[]; styleId?: string };
type PaintRange = PaintSnapshot & { start: number; end: number };

const withStyle = (paints: readonly Paint[], styleId: unknown): PaintSnapshot =>
  typeof styleId === "string" && styleId !== "" ? { paints, styleId } : { paints };

/**
 * What a paint replacement is about to lose, in Figma's own paint format so it can be written
 * back unchanged: the paints and linked style, or both per range for text that mixes them.
 * Throws, before anything changes, for a shape whose regions have different fills.
 */
export const snapshotPaints = (
  node: SceneNode,
  target: PaintTarget
): PaintSnapshot | { ranges: PaintRange[] } => {
  const paints = readPaints(node, target);
  const styleField = target === "stroke" ? "strokeStyleId" : "fillStyleId";
  const styleId: unknown = styleField in node ? Reflect.get(node, styleField) : undefined;
  if (typeof paints !== "symbol" && typeof styleId !== "symbol") return withStyle(paints, styleId);
  if (node.type !== "TEXT") {
    throw new Error(
      `${node.id} (${node.type}) has different ${target}s in different regions, which cannot be returned for restoring, so it was left unchanged. Replace them with run_script.`
    );
  }
  return {
    ranges: node
      .getStyledTextSegments(["fills", "fillStyleId"])
      .map(({ start, end, fills, fillStyleId }) => ({
        start,
        end,
        ...withStyle(fills, fillStyleId),
      })),
  };
};

/** A snapshot as reply fields; `paintsField` names the paints as the tool documents them. */
export const previousPaintFields = (
  snapshot: ReturnType<typeof snapshotPaints>,
  paintsField: "previousPaints" | "previousFills"
) =>
  "ranges" in snapshot
    ? { previousRanges: snapshot.ranges }
    : {
        [paintsField]: snapshot.paints,
        ...(snapshot.styleId === undefined ? {} : { previousStyleId: snapshot.styleId }),
      };

export const clearPaints = async ({ nodeIds, params }: OperationInput<"clear_paints">) => {
  const toolName = "clear_paints";
  const target = params.target ?? "fill";
  return runBatch(toolName, nodeIds, async (nodeId) => {
    const node = await getSceneNodeById(nodeId);
    const previous = snapshotPaints(node, target);
    applyPaints(node, [], target);
    const remaining = readPaints(node, target);
    if (typeof remaining === "symbol" || remaining.length > 0) {
      throw new Error(`Figma did not confirm clearing the ${target}s on ${node.id}`);
    }
    return {
      nodeId: node.id,
      nodeName: node.name,
      target,
      ...previousPaintFields(previous, "previousPaints"),
      verified: true,
    };
  });
};

export const applySolidPaint = (
  node: SceneNode,
  hex: string,
  opacity?: number,
  target: PaintTarget = "fill"
): void => applyPaint(node, solidPaint(hex, opacity), target);

export const setSolidFill = async ({ nodeIds, params }: OperationInput<"set_solid_fill">) => {
  const nodeId = nodeIds[0];
  if (!nodeId) {
    throw new Error("nodeIds is required for set_solid_fill");
  }

  const node = await getSceneNodeById(nodeId);

  const target = params.target ?? "fill";
  const { opacity } = params;

  applySolidPaint(node, params.hex, opacity, target);

  return {
    nodeId: node.id,
    nodeName: node.name,
    applied: {
      target,
      hex: params.hex,
      opacity: opacity ?? 1,
    },
  };
};

export const setGradientFill = async ({ nodeIds, params }: OperationInput<"set_gradient_fill">) => {
  const nodeId = nodeIds[0];
  if (!nodeId) {
    throw new Error("nodeIds is required for set_gradient_fill");
  }

  const node = await getSceneNodeById(nodeId);

  const target = params.target ?? "fill";
  if (target === "fill" && !("fills" in node)) {
    throw new Error(`Node does not support fills: ${node.id}`);
  }
  if (target === "stroke" && !("strokes" in node)) {
    throw new Error(`Node does not support strokes: ${node.id}`);
  }

  const gradientType = params.gradientType ?? "LINEAR";
  const paintType: GradientPaintType = `GRADIENT_${gradientType}`;
  const paint = buildGradientPaint(
    paintType,
    params.gradientStops,
    readTransform(params.gradientTransform),
    params.opacity
  );
  applyPaint(node, paint, target);

  return {
    nodeId: node.id,
    nodeName: node.name,
    applied: {
      target,
      gradientType: paintType,
      stops: paint.gradientStops.length,
    },
  };
};
