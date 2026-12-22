/**
 * Layout intent, prototyping and annotations: what a node is for, not what it measures. Every
 * helper returns `undefined` when the node carries nothing worth saying.
 */
import { compact, orNothing } from "./util";

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

type Raw = Record<string, any>;

/** Each layout property: its name in the reply, and the default that goes unsaid. */
const LAYOUT: ReadonlyArray<[from: string, to: string, unsaid: string | number]> = [
  ["layoutSizingHorizontal", "sizingHorizontal", "FIXED"],
  ["layoutSizingVertical", "sizingVertical", "FIXED"],
  ["layoutGrow", "grow", 0],
  ["layoutAlign", "align", "INHERIT"],
  ["layoutPositioning", "positioning", "AUTO"],
];

/** Hug, fill and grow intent, and the min-max constraints. */
export const serializeLayoutIntent = (node: Raw): Raw | undefined => {
  const intent: Raw = {};
  for (const [from, to, unsaid] of LAYOUT) {
    if (typeof node[from] === typeof unsaid && node[from] !== unsaid) intent[to] = node[from];
  }
  if (node.itemReverseZIndex === true) intent.reverseZIndex = true;
  for (const key of ["minWidth", "maxWidth", "minHeight", "maxHeight"]) {
    if (typeof node[key] === "number") intent[key] = node[key];
  }
  return orNothing(intent);
};

const listOf = (value: unknown): any[] => (Array.isArray(value) ? value : []);

/** One summary per entry, without its empty fields; undefined for no entries. */
const summarise = (value: unknown, describe: (entry: Raw) => Raw): Raw[] | undefined => {
  const list = listOf(value).map((entry) => compact(describe(entry)));
  return list.length > 0 ? list : undefined;
};

/** Prototyping reactions, down to trigger and destination. */
export const serializeReactions = (node: Raw): Raw[] | undefined =>
  summarise(node.reactions, ({ trigger, actions }) => ({
    trigger: trigger?.type || undefined,
    actions: listOf(actions).map(({ type, destinationId, navigation }) =>
      compact({
        type: type ?? "UNKNOWN",
        destinationId: destinationId || undefined,
        navigation: navigation || undefined,
      })
    ),
  }));

/** A designer's Dev Mode notes and the property types they pinned. */
export const serializeAnnotations = (node: Raw): Raw[] | undefined =>
  summarise(node.annotations, ({ label, properties }) => {
    const types = listOf(properties)
      .map((property) => property.type)
      .filter((type) => typeof type === "string");
    return { label: label || undefined, properties: types.length > 0 ? types : undefined };
  });

/** How the designer intends this node to be exported. */
export const serializeExportSettings = (node: Raw): Raw[] | undefined =>
  summarise(node.exportSettings, ({ format, suffix, constraint }) => ({
    format: format || undefined,
    suffix: suffix || undefined,
    constraint: constraint?.type ? { type: constraint.type, value: constraint.value } : undefined,
  }));

/** The render bounds, only when effects or overflow push them past the bounding box. */
export const serializeRenderBounds = (node: Raw): Box | undefined => {
  const render = node.absoluteRenderBounds as Box | null | undefined;
  if (!render) return undefined;
  const box = node.absoluteBoundingBox as Box | null | undefined;
  const { x, y, width, height } = render;
  const same = box?.x === x && box.y === y && box.width === width && box.height === height;
  return same ? undefined : { x, y, width, height };
};
