import { resolveBoundVariables, resolveStyleRef } from "./references";
import { serializeComponentIdentity, serializeInstanceIdentity } from "./component-identity";
import {
  serializeAnnotations,
  serializeExportSettings,
  serializeLayoutIntent,
  serializeReactions,
  serializeRenderBounds,
} from "./intent";
import { serializeFigJamNode } from "./figjam-serializer";
import { acquire, charge, checkBudget, release, type ReadBudget } from "./paged-read";
import { compact, orNothing, pick } from "./util";

type Raw = Record<string, any>;

/** A serialized node. docs/reference/serialized-nodes.md documents every field. */
export type SerializedNode = {
  id: string;
  name: string;
  type: string;
  children?: SerializedNode[];
  /** Visible children, in place of `children` at the depth limit. */
  childCount?: number;
  [field: string]: unknown;
};

/** `figma.mixed` is a symbol. */
const unmix = (value: unknown): unknown => (typeof value === "symbol" ? "mixed" : value);

const toHex = ({ r, g, b }: RGB): string =>
  `#${[r, g, b]
    .map((v) => Math.min(255, Math.max(0, Math.round(v * 255))))
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("")}`;

const serializePaint = (paint: Paint): Raw[] => {
  switch (paint.type) {
    case "SOLID":
      return [{ type: "SOLID", color: toHex(paint.color), opacity: paint.opacity }];
    case "GRADIENT_LINEAR":
    case "GRADIENT_RADIAL":
    case "GRADIENT_ANGULAR":
    case "GRADIENT_DIAMOND":
      return [
        {
          ...pick(paint, "type", "gradientTransform", "opacity"),
          gradientStops: paint.gradientStops.map(({ color, position }) => ({
            color: toHex(color),
            opacity: color.a,
            position,
          })),
        },
      ];
    case "IMAGE":
      return [pick(paint, "type", "scaleMode", "imageHash", "imageTransform", "opacity")];
    default:
      return [];
  }
};

const serializeEffect = (effect: Effect): Raw[] => {
  switch (effect.type) {
    case "DROP_SHADOW":
    case "INNER_SHADOW":
      return [
        {
          ...pick(effect, "type", "offset", "radius", "spread", "blendMode"),
          color: toHex(effect.color),
          opacity: effect.color.a,
        },
      ];
    case "LAYER_BLUR":
    case "BACKGROUND_BLUR":
      return [pick(effect, "type", "radius")];
    default:
      return [];
  }
};

/** The visible entries of a paint or effect list. */
const shown = <T extends { visible?: boolean }>(
  list: unknown,
  describe: (entry: T) => Raw[]
): Raw[] | "mixed" => {
  if (typeof list === "symbol") return "mixed";
  return (Array.isArray(list) ? (list as T[]) : [])
    .filter((entry) => entry.visible !== false)
    .flatMap(describe);
};

/** Text styles that go out as they are, or as "mixed". */
const TEXT_STYLES = [
  "fontSize",
  "fontWeight",
  "textDecoration",
  "textAlignHorizontal",
  "textAlignVertical",
  "textAutoResize",
];

const textStyles = (node: Raw): Raw => {
  const measure = (value: Raw | symbol) =>
    typeof value === "symbol" ? "mixed" : compact({ value: value.value, unit: value.unit });
  const mixedFont = typeof node.fontName === "symbol";
  return {
    ...Object.fromEntries(TEXT_STYLES.map((key) => [key, unmix(node[key])])),
    fontFamily: mixedFont ? "mixed" : node.fontName?.family,
    fontStyle: mixedFont ? "mixed" : node.fontName?.style,
    lineHeight: measure(node.lineHeight),
    letterSpacing: measure(node.letterSpacing),
  };
};

/** Styles that go out as they are, or as "mixed", when the node has them. */
const PLAIN_STYLES = [
  "opacity",
  "blendMode",
  "visible",
  "strokeWeight",
  "strokeAlign",
  "cornerRadius",
  "clipsContent",
];

const serializeStyles = (node: Raw): Raw => {
  const styles: Raw = {};
  for (const key of PLAIN_STYLES) if (key in node) styles[key] = unmix(node[key]);
  for (const key of ["fills", "strokes"]) {
    if (key in node) styles[key] = shown(node[key], serializePaint);
  }
  if (node.dashPattern?.length > 0) styles.dashPattern = [...node.dashPattern];
  if (node.effects?.length > 0) styles.effects = shown(node.effects, serializeEffect);
  if ("topLeftRadius" in node) {
    const radii = {
      topLeft: node.topLeftRadius,
      topRight: node.topRightRadius,
      bottomRight: node.bottomRightRadius,
      bottomLeft: node.bottomLeftRadius,
    };
    if (new Set(Object.values(radii)).size > 1) styles.cornerRadii = radii;
  }
  if (node.cornerSmoothing > 0) styles.cornerSmoothing = node.cornerSmoothing;
  if ("layoutMode" in node && node.layoutMode !== "NONE") {
    styles.autoLayout = {
      direction: node.layoutMode,
      gap: node.itemSpacing,
      primaryAxisAlign: node.primaryAxisAlignItems,
      counterAxisAlign: node.counterAxisAlignItems,
      primaryAxisSizing: node.primaryAxisSizingMode,
      counterAxisSizing: node.counterAxisSizingMode,
      wrap: node.layoutWrap,
      counterAxisSpacing: node.counterAxisSpacing,
    };
  }
  const { paddingTop: top, paddingRight: right, paddingBottom: bottom, paddingLeft: left } = node;
  if ([top, right, bottom, left].some((side) => side > 0)) {
    styles.padding = { top, right, bottom, left };
  }
  if ("rotation" in node && node.rotation !== 0) styles.rotation = node.rotation;
  if ("constraints" in node) styles.constraints = pick(node.constraints, "horizontal", "vertical");
  return styles;
};

const STYLE_FIELDS = {
  fill: "fillStyleId",
  stroke: "strokeStyleId",
  effect: "effectStyleId",
  grid: "gridStyleId",
  text: "textStyleId",
};

/**
 * A lookup that treats a failure as unresolved. Library assets are fetched from Figma's servers on
 * first use, and one unreachable token must not fail a whole document read: it keeps its bare id.
 */
const orNull =
  <A extends unknown[], T>(lookup: (...args: A) => Promise<T | null | undefined>) =>
  async (...args: A): Promise<T | null> => {
    try {
      return (await lookup(...args)) ?? null;
    } catch {
      return null;
    }
  };

const lookupVariable = orNull((id: string) => figma.variables.getVariableByIdAsync(id));
const lookupCollection = orNull((id: string) => figma.variables.getVariableCollectionByIdAsync(id));
const lookupStyle = orNull((id: string) => figma.getStyleByIdAsync(id));
const instanceIdentity = orNull(serializeInstanceIdentity);

/** Awaits a checkpoint's pause, if it opened one. */
const pass = async (checkpoint: SerializeOptions["onNode"]) => {
  const pause = checkpoint?.();
  if (pause) await pause;
};

/** What ties a node to the design system: component identity, bound variables and styles. */
const serializeDesign = async (
  node: Raw,
  checkpoint: SerializeOptions["onNode"]
): Promise<Raw | undefined> => {
  const identity =
    node.type === "INSTANCE"
      ? await instanceIdentity(node as never)
      : serializeComponentIdentity(node as never);
  await pass(checkpoint);
  const boundVariables = await resolveBoundVariables(
    node.boundVariables,
    lookupVariable,
    lookupCollection
  );
  await pass(checkpoint);
  // Concurrently: a slow library style then costs one round trip per node, not one per field.
  const refs = await Promise.all(
    Object.entries(STYLE_FIELDS).map(
      async ([name, field]) => [name, await resolveStyleRef(node[field], lookupStyle)] as const
    )
  );
  const styles = orNothing(compact(Object.fromEntries(refs)));
  return orNothing(compact({ ...identity, boundVariables, styles }));
};

export interface SerializeOptions {
  /** How many levels of children to descend; omit to walk the whole tree. */
  maxDepth?: number;
  /**
   * Called at each of a node's CHECKPOINTS_PER_NODE checkpoints, for the panel's read progress. A
   * returned promise is awaited, which lets the walk yield to Figma.
   */
  onNode?: () => Promise<void> | undefined | void;
  /**
   * A paged read's character budget. Each finished node adds its own length, so `spent` ends as
   * the subtree's exact JSON length, and the walk throws OverBudget once it passes `limit`.
   */
  budget?: ReadBudget;
}

/**
 * Where a walk can yield: on entry and after each design lookup. A parent starts all its children
 * at once and their lookups resolve together, so the work after each await is one burst across the
 * whole tree unless it can pause there.
 */
export const CHECKPOINTS_PER_NODE = 4;

/** A node's own fields: everything but its children. */
const serializeOwn = async (
  node: SceneNode | PageNode,
  { onNode, budget }: SerializeOptions
): Promise<SerializedNode> => {
  await pass(onNode);
  checkBudget(budget);
  const raw = node as unknown as Raw;
  const bounds = ["x", "y", "width", "height"];
  const styles = serializeStyles(raw);
  const design = await serializeDesign(raw, onNode);
  await pass(onNode);
  checkBudget(budget);
  return compact({
    id: node.id,
    name: node.name,
    type: node.type,
    bounds: bounds.every((key) => key in raw) ? pick(raw, ...bounds) : undefined,
    styles: node.type === "TEXT" ? { ...styles, ...textStyles(raw) } : styles,
    design,
    layout: serializeLayoutIntent(raw),
    reactions: serializeReactions(raw),
    annotations: serializeAnnotations(raw),
    exportSettings: serializeExportSettings(raw),
    renderBounds: serializeRenderBounds(raw),
    ...serializeFigJamNode(raw),
    ...(node.type === "TEXT" ? { characters: node.characters } : {}),
  });
};

/** A node with `children: []` to fill, or `childCount` at the depth limit, and the children. */
const openNode = async (node: SceneNode | PageNode, options: SerializeOptions, depth: number) => {
  const own = await serializeOwn(node, options);
  if (node.type === "TEXT" || !("children" in node)) return { shell: own, children: [] };
  const children = node.children.filter((child) => child.visible !== false);
  if (options.maxDepth !== undefined && depth >= options.maxDepth) {
    return { shell: { ...own, childCount: children.length }, children: [] };
  }
  return { shell: { ...own, children: [] }, children };
};

export const serializeNode = async (
  node: SceneNode | PageNode,
  options: SerializeOptions = {},
  depth = 0
): Promise<SerializedNode> => {
  const { budget } = options;
  // A budgeted walk holds a place in its window while it serializes this node, and gives it back
  // before the children start, so a parent never blocks its own children.
  if (budget) await acquire(budget);
  let opened: Awaited<ReturnType<typeof openNode>>;
  try {
    opened = await openNode(node, options, depth);
    // The children's lengths, plus a comma between each, complete the parent's.
    const commas = Math.max(0, opened.children.length - 1);
    if (budget) charge(budget, JSON.stringify(opened.shell).length + commas);
  } finally {
    if (budget) release(budget);
  }
  const { shell, children } = opened;
  if (!("children" in shell)) return shell;
  return {
    ...shell,
    children: await Promise.all(children.map((child) => serializeNode(child, options, depth + 1))),
  };
};

/** A node without its children, for a paged read that sends them as items of their own. */
export const serializeShell = async (
  node: SceneNode | PageNode,
  options: SerializeOptions = {},
  depth = 0
): Promise<SerializedNode> =>
  (await openNode(node, { ...options, budget: undefined }, depth)).shell;
