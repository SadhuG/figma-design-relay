import { describe, expect, test } from "bun:test";
import { cellOf, gridOf, readTrack, toTrackSize, type Track } from "./grid-fields";
import { serializeLayoutIntent, serializeStyles } from "./node-fields";

const grid = {
  layoutMode: "GRID",
  itemSpacing: 99,
  primaryAxisSizingMode: "FIXED",
  counterAxisSizingMode: "AUTO",
  gridColumnSizes: [{ type: "FIXED", value: 80 }, { type: "FLEX", value: 2 }, { type: "HUG" }],
  gridRowSizes: [{ type: "FLEX", value: 1 }],
  gridColumnGap: 12,
  gridRowGap: 8,
  gridItemsPositioning: "ROW_AUTO_FLOW",
  gridAutoTracks: "ROWS",
};
const cell = {
  gridRowAnchorIndex: 0,
  gridColumnAnchorIndex: 1,
  gridRowSpan: 1,
  gridColumnSpan: 1,
  gridChildHorizontalAlign: "AUTO",
  gridChildVerticalAlign: "AUTO",
};

test.each<[GridTrackSize, Track]>([
  [{ type: "FIXED", value: 80 }, 80],
  [{ type: "FLEX", value: 2 }, "2fr"],
  [{ type: "FLEX", value: 0.5 }, "0.5fr"],
  [{ type: "HUG" }, "hug"],
])("a track reads and goes back: %j", (size, track) => {
  expect(readTrack(size)).toBe(track);
  expect(toTrackSize(track)).toEqual(size);
});

test("a track's size is said without Figma's rounding, and 1fr when it has none", () => {
  expect(readTrack({ type: "FIXED", value: 33.29999923706055 })).toBe(33.3);
  expect(readTrack({ type: "FLEX", value: 0.30000001192092896 })).toBe("0.3fr");
  expect(readTrack({ type: "FLEX" })).toBe("1fr");
});

describe("a grid", () => {
  const read = {
    columns: [80, "2fr", "hug"],
    rows: ["1fr"],
    columnGap: 12,
    rowGap: 8,
    flow: "AUTO",
    autoRows: true,
  };

  test("has tracks, gaps and a flow", () => {
    expect(gridOf(grid)).toEqual(read as ReturnType<typeof gridOf>);
    const manual = { ...grid, gridItemsPositioning: "MANUAL", gridAutoTracks: "NONE" };
    expect(gridOf(manual)).toMatchObject({ flow: "MANUAL", autoRows: false });
  });

  // itemSpacing, wrap and the axis alignments do nothing in a grid: saying them misleads.
  test("is all its auto layout says, with its sizing", () => {
    expect(serializeStyles(grid).autoLayout).toEqual({
      direction: "GRID",
      primaryAxisSizing: "FIXED",
      counterAxisSizing: "AUTO",
      grid: read,
    });
  });

  test("is not in a row's auto layout, which reads as before", () => {
    const row = { layoutMode: "HORIZONTAL", itemSpacing: 8, layoutWrap: "NO_WRAP" };
    expect(Object.keys(serializeStyles(row).autoLayout)).toEqual([
      "direction",
      "gap",
      "primaryAxisAlign",
      "counterAxisAlign",
      "primaryAxisSizing",
      "counterAxisSizing",
      "wrap",
      "counterAxisSpacing",
    ]);
  });
});

describe("a layer's cell", () => {
  test("counts from 0 and leaves the usual unsaid", () => {
    expect(cellOf(cell)).toEqual({ row: 0, column: 1 });
    expect(serializeLayoutIntent(cell)).toEqual({ grid: { row: 0, column: 1 } });
  });

  test("has its spans and alignment", () => {
    const wide = { ...cell, gridColumnSpan: 2, gridRowSpan: 3 };
    expect(cellOf(wide)).toEqual({ row: 0, column: 1, rowSpan: 3, columnSpan: 2 });
    const aligned = { ...cell, gridChildHorizontalAlign: "CENTER", gridChildVerticalAlign: "MAX" };
    expect(cellOf(aligned)).toEqual({
      row: 0,
      column: 1,
      horizontalAlign: "CENTER",
      verticalAlign: "MAX",
    });
  });

  test.each([
    ["at -1, -1", { ...cell, gridRowAnchorIndex: -1, gridColumnAnchorIndex: -1 }],
    ["with no such properties", {}],
  ])("is left out %s", (_, node) => {
    expect(cellOf(node)).toBeUndefined();
    expect(serializeLayoutIntent(node)).toBeUndefined();
  });
});
