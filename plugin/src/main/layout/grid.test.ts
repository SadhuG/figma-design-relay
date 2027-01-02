import { beforeEach, describe, expect, test } from "bun:test";
import { gridOf } from "../grid-fields";
import { cellsOf, fakeFrame, fakeLayer } from "./fake-grid";
import { applyGrid, type GridParams } from "./grid";

const layers = (count: number) =>
  Array.from({ length: count }, (_, i) => fakeLayer(`Card ${i + 1}`));
const thirds: GridParams = { layoutMode: "GRID", gridColumns: ["1fr", "1fr", "1fr"] };

/** A grid of `columns` whose layers flow, with automatic rows. */
const flowGrid = (count: number, columns = 3) => {
  const frame = fakeFrame(layers(count));
  applyGrid(frame, { layoutMode: "GRID", gridColumns: Array(columns).fill("1fr") });
  return frame;
};
/** The same with every layer fixed where the flow put it. */
const manualGrid = (count: number, columns = 3) => {
  const frame = flowGrid(count, columns);
  const cells = frame.children.map((c: any) => [c.gridRowAnchorIndex, c.gridColumnAnchorIndex]);
  frame.gridAutoTracks = "NONE";
  frame.gridItemsPositioning = "MANUAL";
  frame.children.forEach((c: any, i: number) => c.setGridChildPosition(...cells[i]));
  frame.writes.length = 0;
  return frame;
};

describe("applyGrid makes a grid", () => {
  test("whose layers flow into cells, with rows as needed", () => {
    const frame = fakeFrame(layers(6));
    const applied = applyGrid(frame, {
      ...thirds,
      gridColumnGap: 12,
      gridRowGap: 8,
      paddingTop: 4,
    });
    expect(cellsOf(frame)).toEqual(["0,0", "0,1", "0,2", "1,0", "1,1", "1,2"]);
    expect(applied).toEqual({ layoutMode: "GRID", paddingTop: 4, grid: gridOf(frame) });
    expect(applied.grid).toMatchObject({
      columns: ["1fr", "1fr", "1fr"],
      rows: ["1fr", "1fr"],
      columnGap: 12,
      rowGap: 8,
      flow: "AUTO",
      autoRows: true,
    });
  });

  test("with exactly the rows it is given", () => {
    const frame = fakeFrame(layers(6));
    applyGrid(frame, { ...thirds, gridRows: [80, "hug"] });
    expect(gridOf(frame)).toMatchObject({ rows: [80, "hug"], autoRows: false });
  });

  // Figma drops all three: a hugging stack of wide cards would become overlapping ones.
  test("that still hugs or fills, as do its layers", () => {
    const cards = layers(3);
    cards[0].layoutSizingHorizontal = "FILL";
    const sizing = { layoutSizingHorizontal: "FILL", layoutSizingVertical: "HUG" };
    const frame = fakeFrame(cards, { mode: "VERTICAL", sizing });
    applyGrid(frame, thirds);
    expect(frame).toMatchObject(sizing);
    expect(gridOf(frame).rows).toEqual(["hug"]);
    expect(cards[0].layoutSizingHorizontal).toBe("FILL");
  });

  test("that stops hugging only where its tracks are flexible", () => {
    const sizing = { layoutSizingHorizontal: "HUG", layoutSizingVertical: "HUG" };
    const frame = fakeFrame(layers(3), { mode: "HORIZONTAL", sizing });
    applyGrid(frame, thirds);
    expect(frame.layoutSizingHorizontal).toBe("FIXED");
    expect(frame.layoutSizingVertical).toBe("HUG");
    expect(gridOf(frame).columns).toEqual(["1fr", "1fr", "1fr"]);
  });

  test("that hugs when asked, its width being the primary axis", () => {
    const frame = fakeFrame(layers(2));
    const gridColumns = [80, "hug" as const];
    applyGrid(frame, { layoutMode: "GRID", gridColumns, primaryAxisSizingMode: "AUTO" });
    expect(frame.layoutSizingHorizontal).toBe("HUG");
    expect(frame.layoutSizingVertical).toBe("FIXED");
  });

  test("where a hidden or absolute layer needs no cell", () => {
    const cards = layers(5);
    cards[1].visible = false;
    cards[2].layoutPositioning = "ABSOLUTE";
    const frame = fakeFrame(cards);
    applyGrid(frame, { ...thirds, gridRows: ["1fr"] });
    expect(cellsOf(frame)).toEqual(["0,0", "-1,-1", "-1,-1", "0,1", "0,2"]);
  });
});

describe("applyGrid changes a grid", () => {
  test("one gap alone, and nothing else", () => {
    const frame = manualGrid(5);
    const before = { ...gridOf(frame), cells: cellsOf(frame) };
    applyGrid(frame, { gridColumnGap: 20 });
    expect({ ...gridOf(frame), cells: cellsOf(frame) }).toEqual({ ...before, columnGap: 20 });
  });

  // Written again, Figma resets the grid to 2 x 2.
  test("without writing its mode again", () => {
    const frame = flowGrid(6);
    frame.writes.length = 0;
    applyGrid(frame, { layoutMode: "GRID", gridRowGap: 4 });
    expect(frame.writes).not.toContain("layoutMode");
    expect(gridOf(frame).columns).toHaveLength(3);
  });

  test("columns reflow the layers; rows then become fixed", () => {
    const frame = flowGrid(6);
    applyGrid(frame, { gridColumns: [100, "2fr"] });
    expect(cellsOf(frame)).toEqual(["0,0", "0,1", "1,0", "1,1", "2,0", "2,1"]);
    expect(gridOf(frame)).toMatchObject({ columns: [100, "2fr"], autoRows: true });
    applyGrid(frame, { gridRows: [10, 20, 30, 40] });
    expect(gridOf(frame)).toMatchObject({ rows: [10, 20, 30, 40], autoRows: false });
  });

  test("more tracks leave a manual grid's layers where they are", () => {
    const frame = manualGrid(5);
    const cells = cellsOf(frame);
    applyGrid(frame, { gridColumns: [1, 2, 3, 4], gridRows: ["1fr", "1fr", "1fr"] });
    expect(cellsOf(frame)).toEqual(cells);
  });

  test("flexible columns stop a hugging grid hugging", () => {
    const frame = flowGrid(2);
    applyGrid(frame, { gridColumns: [80, 80], primaryAxisSizingMode: "AUTO" });
    applyGrid(frame, { gridColumns: [80, "1fr"] });
    expect(frame.layoutSizingHorizontal).toBe("FIXED");
  });
});

describe("applyGrid refuses, and changes nothing:", () => {
  let frame: any;
  const refuses = (params: GridParams, ...says: string[]) => {
    frame.writes.length = 0;
    const before = frame.layoutMode === "GRID" && [gridOf(frame), cellsOf(frame)];
    let message = "";
    try {
      applyGrid(frame, params);
    } catch (error) {
      message = (error as Error).message;
    }
    for (const part of says) expect(message).toContain(part);
    expect(frame.writes).toEqual([]);
    if (before) expect([gridOf(frame), cellsOf(frame)]).toEqual(before);
  };
  beforeEach(() => void (frame = fakeFrame(layers(6))));

  test("a new grid without columns", () =>
    refuses(
      { layoutMode: "GRID" },
      'Pass gridColumns to make a grid, for example ["1fr", "1fr", "1fr"].'
    ));

  test.each<[GridParams, string]>([
    [{ gridRowGap: 4 }, "gridRowGap"],
    [{ gridColumns: [1], gridRows: [1], layoutMode: "HORIZONTAL" }, "gridColumns, gridRows"],
  ])("grid fields on a frame that is no grid: %j", (params, named) =>
    refuses(params, named, 'Pass layoutMode: "GRID"')
  );

  test.each<GridParams>([{ itemSpacing: 8 }, { counterAxisSpacing: 8 }])("%j", (spacing) =>
    refuses({ ...thirds, ...spacing }, "A grid uses gridColumnGap and gridRowGap.")
  );

  test.each<[GridParams, string]>([
    [{ layoutWrap: "WRAP" }, "layoutWrap"],
    [{ primaryAxisAlignItems: "SPACE_EVENLY" }, "primaryAxisAlignItems"],
    [{ counterAxisAlignItems: "CENTER" }, "counterAxisAlignItems"],
  ])("%j", (params, named) => {
    frame = flowGrid(3);
    refuses(params, `Grids don't have ${named}`, "place_in_grid");
  });

  test.each<[GridParams, string]>([
    [{ primaryAxisSizingMode: "AUTO" }, "gridColumns"],
    [{ gridRows: ["1fr", 10], counterAxisSizingMode: "AUTO" }, "gridRows"],
  ])("hugging flexible tracks: %j", (params, named) =>
    refuses({ ...thirds, ...params }, named, '"hug"')
  );

  test("more layers than cells", () => {
    refuses({ ...thirds, gridRows: ["1fr"] }, "6 layers", "2 rows", "gridRows has 1");
    frame = fakeFrame(layers(6));
    applyGrid(frame, { ...thirds, gridRows: [1, 1] });
    refuses({ gridColumns: [1, 1] }, "3 rows", "the grid has 2", "Pass gridRows");
  });

  test("a flowing layer wider than the grid", () => {
    frame = flowGrid(2);
    frame.children[1].gridColumnSpan = 2;
    refuses({ gridColumns: [1] }, '"Card 2"', "spans 2 columns", "place_in_grid");
  });

  // Figma moves or cuts these layers without a word.
  test("fewer tracks than a manual grid's layers use", () => {
    frame = manualGrid(5);
    refuses({ gridColumns: [1, 1] }, '"Card 3" (row 0, column 2)', "place_in_grid");
    refuses({ gridRows: [1] }, '"Card 4" (row 1, column 0), "Card 5" (row 1, column 1)');
  });
});
