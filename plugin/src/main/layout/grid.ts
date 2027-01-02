/** Making and changing grids. Figma's own rules are in the comments where the code bends to them. */
import { cellOf, gridOf, toTrackSize, type GridFields, type Track } from "../grid-fields";
import { assign, compact, fail } from "../util";

/** What set_auto_layout takes for a grid, and what it takes for other frames that a grid refuses. */
export interface GridParams {
  layoutMode?: string;
  gridColumns?: Track[];
  gridRows?: Track[];
  gridColumnGap?: number;
  gridRowGap?: number;
  itemSpacing?: number;
  counterAxisSpacing?: number;
  paddingTop?: number;
  paddingRight?: number;
  paddingBottom?: number;
  paddingLeft?: number;
  layoutWrap?: string;
  primaryAxisAlignItems?: string;
  counterAxisAlignItems?: string;
  primaryAxisSizingMode?: "FIXED" | "AUTO";
  counterAxisSizingMode?: "FIXED" | "AUTO";
}

const GRID_FIELDS = ["gridColumns", "gridRows", "gridColumnGap", "gridRowGap"] as const;
const UNCHANGED = "Nothing was changed.";

/** A grid's primary axis is its width. */
const AXES = [
  ["primaryAxisSizingMode", "layoutSizingHorizontal", "gridColumns"],
  ["counterAxisSizingMode", "layoutSizingVertical", "gridRows"],
] as const;

/** Whether a set_auto_layout call is about a grid, or `frame` stays one. */
export const isGridCall = (frame: { layoutMode: string }, params: GridParams): boolean =>
  params.layoutMode === "GRID" ||
  GRID_FIELDS.some((field) => params[field] !== undefined) ||
  (params.layoutMode === undefined && frame.layoutMode === "GRID");

const isFlexible = (track: Track) => typeof track === "string" && track.endsWith("fr");
const list = (names: string[]) => names.join(", ");
const quoted = ({ name }: { name: string }) => JSON.stringify(name.slice(0, 64));

/** Every kind of layer in a frame has the cell and sizing fields of one. */
const layersOf = (frame: FrameNode) => frame.children as readonly FrameNode[];
/** The layers a flowing grid puts in cells. */
const flowing = (frame: FrameNode) =>
  layersOf(frame).filter((l) => l.visible && l.layoutPositioning !== "ABSOLUTE");

/** The rows layers need when they fill cells in order, each after the last, as CSS does. */
const rowsNeeded = (layers: readonly FrameNode[], columns: number): number => {
  const taken = new Set<number>();
  let next = 0;
  let rows = 0;
  for (const { gridRowSpan, gridColumnSpan } of layers) {
    const area = (start: number) =>
      Array.from(
        { length: gridRowSpan * gridColumnSpan },
        (_, i) => start + Math.floor(i / gridColumnSpan) * columns + (i % gridColumnSpan)
      );
    while (
      (next % columns) + gridColumnSpan > columns ||
      area(next).some((cell) => taken.has(cell))
    ) {
      next++;
    }
    for (const cell of area(next)) taken.add(cell);
    rows = Math.max(rows, Math.floor(next / columns) + gridRowSpan);
  }
  return rows;
};

/** Refuses what a grid doesn't have, before anything is written. */
const checkParams = (params: GridParams, isGrid: boolean): void => {
  const mode = params.layoutMode;
  if (mode === undefined ? !isGrid : mode !== "GRID") {
    const given = GRID_FIELDS.filter((field) => params[field] !== undefined);
    fail(`${list(given)}: only a grid has this. Pass layoutMode: "GRID" too. ${UNCHANGED}`);
  }
  if (!isGrid && !params.gridColumns) {
    fail('Pass gridColumns to make a grid, for example ["1fr", "1fr", "1fr"].');
  }
  if (params.itemSpacing !== undefined || params.counterAxisSpacing !== undefined) {
    fail("A grid uses gridColumnGap and gridRowGap.");
  }
  const { layoutWrap, primaryAxisAlignItems, counterAxisAlignItems } = params;
  const unfit = Object.entries({
    layoutWrap: layoutWrap === "WRAP",
    primaryAxisAlignItems: (primaryAxisAlignItems ?? "MIN") !== "MIN",
    counterAxisAlignItems: (counterAxisAlignItems ?? "MIN") !== "MIN",
  }).flatMap(([field, is]) => (is ? [field] : []));
  if (unfit.length > 0) {
    fail(
      `Grids don't have ${list(unfit)}. To align a layer in its cell, use place_in_grid. ${UNCHANGED}`
    );
  }
  for (const [mode, , tracks] of AXES) {
    if (params[mode] === "AUTO" && params[tracks]?.some(isFlexible)) {
      fail(
        `${tracks} can't have "fr" tracks with ${mode}: "AUTO": a grid that hugs has no space to share. Use "hug" or pixels, or leave ${mode} out. ${UNCHANGED}`
      );
    }
  }
};

/** Refuses tracks that don't hold the layers: Figma moves or cuts such a layer without a word. */
const checkRoom = (frame: FrameNode, params: GridParams, flows: boolean): void => {
  const { gridColumns, gridRows } = params;
  if (!gridColumns && !gridRows) return;
  const columns = gridColumns?.length ?? frame.gridColumnCount;
  const rows = gridRows?.length ?? frame.gridRowCount;
  if (flows) {
    const layers = flowing(frame);
    const wide = layers.find((layer) => layer.gridColumnSpan > columns);
    if (wide) {
      fail(
        `${quoted(wide)} spans ${wide.gridColumnSpan} columns, and gridColumns has ${columns}. Shorten its span with place_in_grid, or pass more columns. ${UNCHANGED}`
      );
    }
    const rowsFixed = gridRows || (frame.layoutMode === "GRID" && frame.gridAutoTracks === "NONE");
    const needed = rowsNeeded(layers, columns);
    if (!rowsFixed || needed <= rows) return;
    const has = gridRows ? `gridRows has ${rows}` : `the grid has ${rows}`;
    fail(
      `${layers.length} layers need ${needed} rows of ${columns} columns, and ${has}. Pass gridRows with ${needed} entries, or more columns. ${UNCHANGED}`
    );
  }
  const outside = layersOf(frame).flatMap((layer) => {
    const cell = cellOf(layer);
    if (!cell) return [];
    const { row, column, rowSpan = 1, columnSpan = 1 } = cell;
    return row + rowSpan > rows || column + columnSpan > columns
      ? [`${quoted(layer)} (row ${row}, column ${column})`]
      : [];
  });
  if (outside.length > 0) {
    const shown = outside.slice(0, 10);
    const more = outside.length - shown.length;
    fail(
      `${columns} columns and ${rows} rows leave out layers that are placed: ${list(shown)}${more > 0 ? ` and ${more} more` : ""}. Move them with place_in_grid first. ${UNCHANGED}`
    );
  }
};

/** Turns `frame` into a grid, or changes the one it is. Checks everything, then writes. */
export const applyGrid = (
  frame: FrameNode,
  params: GridParams
): Record<string, unknown> & { grid: GridFields } => {
  const isGrid = frame.layoutMode === "GRID";
  checkParams(params, isGrid);
  checkRoom(frame, params, !isGrid || frame.gridItemsPositioning === "ROW_AUTO_FLOW");
  const { gridColumns, gridRows } = params;

  // Turning a frame into a grid stops it hugging, and its layers filling: both are put back.
  const was = AXES.map(([, sizing]) => frame[sizing]);
  const fills = isGrid
    ? []
    : layersOf(frame).flatMap((layer) =>
        AXES.flatMap(([, sizing]) => (layer[sizing] === "FILL" ? [{ layer, sizing }] : []))
      );
  // On a grid, this write would reset its tracks.
  if (!isGrid) frame.layoutMode = "GRID";
  // While rows are automatic, their number can't be set.
  if (!isGrid || gridRows) frame.gridAutoTracks = "NONE";
  // In a grid that doesn't flow, the layers it came with are in no cell.
  if (!isGrid) frame.gridItemsPositioning = "ROW_AUTO_FLOW";
  if (gridColumns) {
    frame.gridColumnCount = gridColumns.length;
    frame.gridColumnSizes = gridColumns.map(toTrackSize);
  }
  if (gridRows) {
    frame.gridRowCount = gridRows.length;
    frame.gridRowSizes = gridRows.map(toTrackSize);
  }
  const applied = assign(frame, params as Record<string, unknown>, {
    ...{ gridColumnGap: "number", gridRowGap: "number" },
    ...{ paddingTop: "number", paddingRight: "number" },
    ...{ paddingBottom: "number", paddingLeft: "number" },
  });
  if (!isGrid && !gridRows) frame.gridAutoTracks = "ROWS";
  AXES.forEach(([mode, sizing, tracks], i) => {
    const asked = params[mode] && (params[mode] === "AUTO" ? "HUG" : "FIXED");
    // Hugging would turn the flexible tracks it was given into ones that fit.
    const kept = was[i] === "HUG" && params[tracks]?.some(isFlexible) ? "FIXED" : was[i];
    if (frame[sizing] !== (asked ?? kept)) frame[sizing] = asked ?? kept;
  });
  for (const { layer, sizing } of fills) layer[sizing] = "FILL";

  const { gridColumnGap: _columnGap, gridRowGap: _rowGap, ...padding } = applied;
  const { layoutMode, primaryAxisSizingMode, counterAxisSizingMode } = params;
  return {
    ...compact({ layoutMode, primaryAxisSizingMode, counterAxisSizingMode }),
    ...padding,
    grid: gridOf(frame),
  };
};
