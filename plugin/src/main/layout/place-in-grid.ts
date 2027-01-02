import { cellOf, type CellFields } from "../grid-fields";
import { getSceneNodeById } from "../figma/lookup";
import type { OperationInput } from "../registry";
import { fail } from "../util";

type Area = Required<Pick<CellFields, "row" | "column" | "rowSpan" | "columnSpan">>;

const UNCHANGED = "Nothing was changed.";
const named = ({ name, id }: SceneNode) => `${JSON.stringify(name.slice(0, 64))} (${id})`;

const areaOf = (layer: SceneNode): Area | undefined => {
  const cell = cellOf(layer);
  return cell && { rowSpan: 1, columnSpan: 1, ...cell };
};
const overlap = (a: Area, b: Area) =>
  a.row < b.row + b.rowSpan &&
  b.row < a.row + a.rowSpan &&
  a.column < b.column + b.columnSpan &&
  b.column < a.column + a.columnSpan;
const same = (a: Area | undefined, b: Area) =>
  a !== undefined && (Object.keys(b) as (keyof Area)[]).every((key) => a[key] === b[key]);

/** Moves a layer that holds a cell. Its span is dropped first: it may not fit on the way. */
const move = (layer: FrameNode, { row, column, rowSpan, columnSpan }: Area): void => {
  if (cellOf(layer)) {
    if (layer.gridRowSpan !== 1) layer.gridRowSpan = 1;
    if (layer.gridColumnSpan !== 1) layer.gridColumnSpan = 1;
  }
  layer.setGridChildPosition(row, column);
  if (rowSpan !== 1) layer.gridRowSpan = rowSpan;
  if (columnSpan !== 1) layer.gridColumnSpan = columnSpan;
};

/** The grid a layer is placed by, or a refusal that says why there is none. */
const gridAround = (layer: FrameNode): FrameNode => {
  const parent = layer.parent as FrameNode | null;
  if (parent?.layoutMode !== "GRID") {
    return fail(
      `${named(layer)} isn't in a grid. Make its parent one first: set_auto_layout with layoutMode: "GRID" and gridColumns. ${UNCHANGED}`
    );
  }
  if (layer.layoutPositioning === "ABSOLUTE") {
    fail(`${named(layer)} is absolutely positioned, so its grid doesn't place it. ${UNCHANGED}`);
  }
  return parent;
};

/** Moves, spans or aligns one layer in its grid. The others keep the cells they are in. */
export const placeInGrid = async ({ nodeIds, params }: OperationInput<"place_in_grid">) => {
  // Every layer in a frame has a frame's cell fields.
  const layer = (await getSceneNodeById(nodeIds[0])) as FrameNode;
  const grid = gridAround(layer);
  const { horizontalAlign, verticalAlign } = params;
  const previous = cellOf(layer) ?? null;
  const from = areaOf(layer);
  const moves = ["row", "column", "rowSpan", "columnSpan"].some(
    (key) => params[key as keyof Area] !== undefined
  );
  const to: Area = {
    row: params.row ?? from?.row ?? -1,
    column: params.column ?? from?.column ?? -1,
    rowSpan: params.rowSpan ?? from?.rowSpan ?? 1,
    columnSpan: params.columnSpan ?? from?.columnSpan ?? 1,
  };
  const turnedOff: { flowTurnedOff?: true; autoRowsTurnedOff?: true } = {};

  if (moves && !same(from, to)) {
    if (to.row < 0) {
      fail(`${named(layer)} is in no cell of its grid. Pass row and column too. ${UNCHANGED}`);
    }
    const { gridColumnCount: columns, gridRowCount: rows } = grid;
    if (to.row + to.rowSpan > rows || to.column + to.columnSpan > columns) {
      fail(
        `That is outside the grid, which has ${columns} columns and ${rows} rows, counted from 0. Add tracks with set_auto_layout (gridColumns, gridRows) first. ${UNCHANGED}`
      );
    }
    const others = (grid.children as readonly FrameNode[]).flatMap((other) => {
      const area = other.id === layer.id ? undefined : areaOf(other);
      return area ? [{ other, area }] : [];
    });
    const held = others.filter(({ area }) => overlap(area, to)).map(({ other }) => named(other));
    if (held.length > 0) {
      fail(`Other layers are there: ${held.join(", ")}. Move them first. ${UNCHANGED}`);
    }

    const { gridAutoTracks: autoRows, gridItemsPositioning: flow } = grid;
    try {
      // Automatic rows delete a row that empties, pulling up the ones below, and drop to one row
      // when the flow stops.
      if (autoRows === "ROWS") {
        grid.gridAutoTracks = "NONE";
        turnedOff.autoRowsTurnedOff = true;
      }
      // Figma takes every layer out of its cell when the flow stops. Their spans stay.
      if (flow === "ROW_AUTO_FLOW") {
        grid.gridItemsPositioning = "MANUAL";
        turnedOff.flowTurnedOff = true;
        for (const { other, area } of others) other.setGridChildPosition(area.row, area.column);
        if (from) layer.setGridChildPosition(from.row, from.column);
      }
      move(layer, to);
    } catch (error) {
      try {
        if (from) move(layer, from);
      } catch {
        // Figma's first error says more.
      }
      if (flow === "ROW_AUTO_FLOW") grid.gridItemsPositioning = flow;
      if (autoRows === "ROWS") grid.gridAutoTracks = autoRows;
      throw error;
    }
  }
  if (horizontalAlign) layer.gridChildHorizontalAlign = horizontalAlign;
  if (verticalAlign) layer.gridChildVerticalAlign = verticalAlign;
  return {
    nodeId: layer.id,
    nodeName: layer.name,
    previous,
    applied: cellOf(layer) ?? null,
    ...turnedOff,
  };
};
