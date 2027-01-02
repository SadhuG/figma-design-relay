/** A grid and its layers' cells, as the relay reads and writes them. */
import type { Raw } from "./node-fields";
import { compact } from "./util";

/** 80 is fixed pixels, "1fr" flexible, "hug" fits its content. */
export type Track = number | `${number}fr` | "hug";

/** Figma keeps 33.3 as 33.29999923706055. */
const tidy = (value: number): number => Math.round(value * 1000) / 1000;

export const readTrack = ({ type, value = 1 }: GridTrackSize): Track =>
  type === "HUG" ? "hug" : type === "FLEX" ? `${tidy(value)}fr` : tidy(value);

export const toTrackSize = (track: Track): GridTrackSize =>
  track === "hug"
    ? { type: "HUG" }
    : typeof track === "number"
      ? { type: "FIXED", value: track }
      : { type: "FLEX", value: parseFloat(track) };

export interface GridFields {
  columns: Track[];
  rows: Track[];
  columnGap: number;
  rowGap: number;
  /** AUTO: layers fill the cells in layer order. MANUAL: each stays where it was put. */
  flow: "AUTO" | "MANUAL";
  autoRows: boolean;
}

export const gridOf = (node: Raw): GridFields => ({
  columns: node.gridColumnSizes.map(readTrack),
  rows: node.gridRowSizes.map(readTrack),
  columnGap: node.gridColumnGap,
  rowGap: node.gridRowGap,
  flow: node.gridItemsPositioning === "ROW_AUTO_FLOW" ? "AUTO" : "MANUAL",
  autoRows: node.gridAutoTracks === "ROWS",
});

export interface CellFields {
  row: number;
  column: number;
  rowSpan?: number;
  columnSpan?: number;
  horizontalAlign?: "MIN" | "CENTER" | "MAX";
  verticalAlign?: "MIN" | "CENTER" | "MAX";
}

/** Counted from 0, as Figma does. Undefined for a layer in no cell: Figma has it at -1, -1. */
export const cellOf = (node: Raw): CellFields | undefined => {
  const { gridRowAnchorIndex: row, gridColumnAnchorIndex: column } = node;
  if (!(row >= 0 && column >= 0)) return undefined;
  const span = (count: number) => (count > 1 ? count : undefined);
  const align = (value: CellFields["horizontalAlign"] | "AUTO") =>
    value === "AUTO" ? undefined : value;
  return compact({
    row,
    column,
    rowSpan: span(node.gridRowSpan),
    columnSpan: span(node.gridColumnSpan),
    horizontalAlign: align(node.gridChildHorizontalAlign),
    verticalAlign: align(node.gridChildVerticalAlign),
  });
};
