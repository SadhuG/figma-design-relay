/** A grid and its layers' cells as CSS declarations, which the Tailwind classes are made from too. */
import type { SerializedNode } from "./tokens.js";

/** What the plugin says of a grid: tracks are pixels, "2fr" or "hug". */
export interface SerializedGrid {
  columns: Array<number | string>;
  rows: Array<number | string>;
  columnGap: number;
  rowGap: number;
  flow: "AUTO" | "MANUAL";
  autoRows: boolean;
}

/** A layer's cell, counted from 0. */
export interface SerializedCell {
  row: number;
  column: number;
  rowSpan?: number;
  columnSpan?: number;
  horizontalAlign?: string;
  verticalAlign?: string;
}

type Declaration = [property: string, value: string];

/** Figma stores 13.333333969116211 for what a designer typed as 13.33. */
export const px = (value: number): string => `${Math.round(value * 100) / 100}px`;

/** As Figma's own CSS has them: a flexible track may shrink below its content. */
const trackOf = (track: number | string): string =>
  typeof track === "number"
    ? px(track)
    : track === "hug"
      ? "fit-content(100%)"
      : `minmax(0, ${track})`;

const isGrid = (node?: SerializedNode) => node?.styles?.autoLayout?.direction === "GRID";
const isAbsolute = (node: SerializedNode) => node.layout?.positioning === "ABSOLUTE";

/** Absolute layers sit over the grid; those after one are `relative`, as it would cover them. */
function positionIn(node: SerializedNode, parent?: SerializedNode): string | undefined {
  if (!isGrid(parent)) return undefined;
  if (isAbsolute(node)) return "absolute";
  const siblings = parent?.children ?? [];
  const first = siblings.findIndex(isAbsolute);
  return first >= 0 && first < siblings.indexOf(node) ? "relative" : undefined;
}

/** What a grid says after `display: grid`. One that an older plugin read has no tracks or gaps. */
export function gridDeclarations(node: SerializedNode, parent?: SerializedNode): Declaration[] {
  const out = trackDeclarations(node.styles?.autoLayout?.grid);
  // What its absolute layers are measured from, unless its own place already says so.
  if (node.children?.some(isAbsolute) && !positionIn(node, parent)) {
    out.push(["position", "relative"]);
  }
  return out;
}

function trackDeclarations(grid: SerializedGrid | undefined): Declaration[] {
  if (!grid) return [];
  const { columns, rows, columnGap, rowGap, autoRows } = grid;
  const out: Declaration[] = [["grid-template-columns", columns.map(trackOf).join(" ")]];
  const oneSize = autoRows && new Set(rows).size === 1;
  // Rows that Figma adds and that fit their content are what CSS does by itself.
  if (oneSize && rows[0] !== "hug") out.push(["grid-auto-rows", trackOf(rows[0])]);
  if (!oneSize) out.push(["grid-template-rows", rows.map(trackOf).join(" ")]);
  if (columnGap) out.push(["column-gap", px(columnGap)]);
  if (rowGap) out.push(["row-gap", px(rowGap)]);
  return out;
}

const ALIGN: Record<string, string> = { MIN: "start", CENTER: "center", MAX: "end" };

/** A layer's place in the grid around it. Where layers flow, their order says it: only spans do not. */
export function cellDeclarations(node: SerializedNode, parent?: SerializedNode): Declaration[] {
  const position = positionIn(node, parent);
  const own: Declaration[] = position ? [["position", position]] : [];
  if (position === "absolute") {
    const { x = 0, y = 0 } = node.bounds ?? {};
    return [...own, ["left", px(x)], ["top", px(y)]];
  }
  const cell = node.layout?.grid;
  const grid = parent?.styles?.autoLayout?.grid;
  if (!cell || !grid) return own;
  const { row, column, rowSpan = 1, columnSpan = 1, horizontalAlign, verticalAlign } = cell;
  const line = (at: number, span: number): string | undefined => {
    const spans = span > 1 ? `span ${span}` : undefined;
    // Figma counts from 0, CSS from 1.
    return grid.flow === "AUTO" ? spans : [at + 1, spans].filter(Boolean).join(" / ");
  };
  const all: [string, string | undefined][] = [
    ["grid-column", line(column, columnSpan)],
    ["grid-row", line(row, rowSpan)],
    ["justify-self", ALIGN[horizontalAlign ?? ""]],
    ["align-self", ALIGN[verticalAlign ?? ""]],
  ];
  return [...all.filter((entry): entry is Declaration => entry[1] !== undefined), ...own];
}

const CLASSES: Record<string, string> = {
  "grid-template-columns": "grid-cols-",
  "grid-template-rows": "grid-rows-",
  "grid-auto-rows": "auto-rows-",
  "column-gap": "gap-x-",
  "row-gap": "gap-y-",
  "justify-self": "justify-self-",
  "align-self": "self-",
  left: "left-",
  top: "top-",
};

/** The same as Tailwind classes, whose values hold no spaces. */
export const toClasses = (declarations: Declaration[]): string[] =>
  declarations.map(([property, value]) => {
    if (property === "position") return value;
    const span = /^span (\d+)$/.exec(value);
    if (span) return `${property === "grid-column" ? "col" : "row"}-span-${span[1]}`;
    const name = CLASSES[property];
    const packed = value.replace(/, /g, ",").replace(/ /g, "_");
    if (!name) return `[${property}:${packed}]`;
    return property.endsWith("-self") ? `${name}${value}` : `${name}[${packed}]`;
  });
