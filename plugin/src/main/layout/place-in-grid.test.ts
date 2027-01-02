import { afterEach, describe, expect, test } from "bun:test";
import { gridOf } from "../grid-fields";
import { cellsOf, fakeFrame, fakeLayer } from "./fake-grid";
import { applyGrid } from "./grid";
import { placeInGrid } from "./place-in-grid";

/** Five cards in three columns: two rows, the last cell free. */
const grid = (count = 5) => {
  const cards = Array.from({ length: count }, (_, i) => fakeLayer(`Card ${i + 1}`));
  const frame = fakeFrame(cards);
  applyGrid(frame, { layoutMode: "GRID", gridColumns: ["1fr", "1fr", "1fr"] });
  const nodes = new Map<string, any>([[frame.id, frame], ...cards.map((c) => [c.id, c] as const)]);
  const figma = { editorType: "figma", getNodeByIdAsync: async (id: string) => nodes.get(id) };
  Object.assign(globalThis, { figma });
  frame.writes.length = 0;
  return frame;
};
const place = (name: string, params: Parameters<typeof placeInGrid>[0]["params"]) =>
  placeInGrid({ nodeIds: [`id-${name}`], params });

afterEach(() => void Reflect.deleteProperty(globalThis, "figma"));

describe("place_in_grid", () => {
  // With automatic rows on, Figma drops a grid that stops flowing to one row.
  test("moves one layer of a flowing grid; the others keep their cells", async () => {
    const frame = grid();
    expect(await place("Card 5", { row: 1, column: 2 })).toEqual({
      nodeId: "id-Card 5",
      nodeName: "Card 5",
      previous: { row: 1, column: 1 },
      applied: { row: 1, column: 2 },
      flowTurnedOff: true,
      autoRowsTurnedOff: true,
    });
    expect(cellsOf(frame)).toEqual(["0,0", "0,1", "0,2", "1,0", "1,2"]);
    expect(gridOf(frame)).toMatchObject({ flow: "MANUAL", autoRows: false, rows: ["1fr", "1fr"] });
  });

  // Automatic rows delete a row that empties, which would pull the rows below up.
  test("leaves an emptied row where it is", async () => {
    const frame = grid(7);
    await place("Card 7", { row: 2, column: 1 });
    frame.gridAutoTracks = "ROWS";
    const cells = cellsOf(frame);
    for (const [i, name] of ["Card 4", "Card 5"].entries()) {
      await place(name, { row: 2, column: i * 2 });
    }
    expect(cellsOf(frame)[6]).toBe(cells[6]);
    await expect(place("Card 6", { row: 0, column: 0 })).rejects.toThrow('"Card 1"');
    expect(cellsOf(frame)).toEqual(["0,0", "0,1", "0,2", "2,0", "2,2", "1,2", "2,1"]);
  });

  test("moves and spans in one call, over its own old cell too", async () => {
    const frame = grid(4);
    await place("Card 4", { row: 1, column: 1, columnSpan: 2 });
    expect(cellsOf(frame)[3]).toBe("1,1 1x2");
    await place("Card 4", { row: 1, column: 0 });
    expect(cellsOf(frame)[3]).toBe("1,0 1x2");
    const back = await place("Card 4", { row: 1, column: 2, columnSpan: 1 });
    expect(back).toMatchObject({ previous: { row: 1, column: 0, columnSpan: 2 } });
    expect(back).not.toHaveProperty("flowTurnedOff");
    expect(cellsOf(frame)[3]).toBe("1,2");
  });

  test("spans a layer where it is, and keeps the spans of the others", async () => {
    const frame = grid(3);
    applyGrid(frame, { gridRows: ["1fr", "1fr", "1fr"] });
    await place("Card 1", { rowSpan: 3 });
    await place("Card 3", { row: 1, column: 1, columnSpan: 2, rowSpan: 2 });
    expect(cellsOf(frame)).toEqual(["0,0 3x1", "0,1", "1,1 2x2"]);
  });

  test("aligning alone, or naming the cell it has, leaves the flow on", async () => {
    const frame = grid();
    const done = await place("Card 5", { row: 1, column: 1, horizontalAlign: "CENTER" });
    expect(done).toMatchObject({ applied: { row: 1, column: 1, horizontalAlign: "CENTER" } });
    expect(done).not.toHaveProperty("flowTurnedOff");
    await place("Card 5", { verticalAlign: "MAX", horizontalAlign: "AUTO" });
    expect(frame.children[4]).toMatchObject({
      gridChildHorizontalAlign: "AUTO",
      gridChildVerticalAlign: "MAX",
    });
    expect(frame.writes).toEqual([]);
  });

  test("puts the grid back when Figma refuses halfway", async () => {
    const frame = grid();
    const before = [gridOf(frame), cellsOf(frame)];
    const card = frame.children[4];
    const real = card.setGridChildPosition;
    card.setGridChildPosition = (row: number, column: number) => {
      if (column === 2) throw new Error("in an instance");
      real(row, column);
    };
    await expect(place("Card 5", { row: 1, column: 2 })).rejects.toThrow("in an instance");
    expect([gridOf(frame), cellsOf(frame)]).toEqual(before);
  });
});

test("place_in_grid moves the layer back when Figma refuses its span", async () => {
  const frame = grid(4);
  await place("Card 4", { row: 1, column: 1 });
  const card = frame.children[3];
  const { get } = Object.getOwnPropertyDescriptor(card, "gridColumnSpan")!;
  const set = () => {
    throw new Error("no span");
  };
  Object.defineProperty(card, "gridColumnSpan", { get, set });
  await expect(place("Card 4", { row: 1, column: 0, columnSpan: 2 })).rejects.toThrow("no span");
  expect(cellsOf(frame)[3]).toBe("1,1");
});

describe("place_in_grid refuses, and changes nothing:", () => {
  test.each<[string, object, string[]]>([
    ["Card 5", { row: 2, column: 0 }, ["3 columns and 2 rows", "set_auto_layout", "gridRows"]],
    ["Card 5", { row: 0, column: 3 }, ["3 columns and 2 rows", "gridColumns"]],
    ["Card 5", { row: 1, column: 2, columnSpan: 2 }, ["3 columns and 2 rows"]],
    ["Card 5", { row: 0, column: 1 }, ['"Card 2" (id-Card 2)']],
    ["Card 1", { columnSpan: 3 }, ['"Card 2" (id-Card 2), "Card 3" (id-Card 3)']],
  ])("%s to %j", async (name, params, says) => {
    const frame = grid();
    const error = await place(name, params).then(String, (e: Error) => e.message);
    for (const part of [...says, "Nothing was changed"]) expect(error).toContain(part);
    expect(frame.writes).toEqual([]);
  });

  test("a layer that is in no grid, or is free of its grid", async () => {
    const frame = grid();
    frame.children[0].layoutPositioning = "ABSOLUTE";
    await expect(place("Card 1", { row: 0, column: 0 })).rejects.toThrow("absolutely positioned");
    frame.layoutMode = "VERTICAL";
    await expect(place("Card 2", { row: 0, column: 0 })).rejects.toThrow('layoutMode: "GRID"');
  });

  test("a span for a layer in no cell", async () => {
    const frame = grid();
    frame.children[4].visible = false;
    applyGrid(frame, { gridColumns: [1, 1, 1] });
    await expect(place("Card 5", { columnSpan: 2 })).rejects.toThrow("Pass row and column");
  });
});
