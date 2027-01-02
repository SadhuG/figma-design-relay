/** A frame that keeps Figma's grid rules, as measured in Figma on 2027-01-02. For tests only. */
type Fake = any;

const fail = (message: string): never => {
  throw new Error(message);
};
const FLEX = { type: "FLEX", value: 1 };
const resized = (sizes: object[], count: number) =>
  Array.from({ length: count }, (_, i) => sizes[i] ?? { ...FLEX });

export const fakeLayer = (name: string, extra: object = {}): Fake => ({
  id: `id-${name}`,
  name,
  type: "FRAME",
  visible: true,
  layoutPositioning: "AUTO",
  layoutSizingHorizontal: "FIXED",
  layoutSizingVertical: "FIXED",
  gridChildHorizontalAlign: "AUTO",
  gridChildVerticalAlign: "AUTO",
  ...extra,
});

/** `extra` sets the frame as it was before the call; its setters don't run for it. */
export function fakeFrame(children: Fake[], extra: Fake = {}): Fake {
  const s: Fake = {
    mode: "NONE",
    columns: [],
    rows: [],
    flow: "MANUAL",
    auto: "NONE",
    sizing: { layoutSizingHorizontal: "FIXED", layoutSizingVertical: "FIXED" },
    ...extra,
  };
  const at = new Map<Fake, { row: number; column: number; rowSpan: number; columnSpan: number }>();
  for (const child of children) at.set(child, { row: -1, column: -1, rowSpan: 1, columnSpan: 1 });

  const flowing = () =>
    children.filter((c) => c.visible !== false && c.layoutPositioning !== "ABSOLUTE");
  const overlaps = (child: Fake, next: Fake) =>
    children.find((other) => {
      const o = at.get(other)!;
      return (
        other !== child &&
        o.row >= 0 &&
        o.row < next.row + next.rowSpan &&
        next.row < o.row + o.rowSpan &&
        o.column < next.column + next.columnSpan &&
        next.column < o.column + o.columnSpan
      );
    });
  /** Automatic rows: as many as needed, at least one. In a manual grid, empty ones go. */
  const settle = () => {
    if (s.mode !== "GRID") return;
    if (s.flow === "ROW_AUTO_FLOW") {
      for (const c of children) Object.assign(at.get(c)!, { row: -1, column: -1 });
      for (const c of flowing()) {
        const cell = at.get(c)!;
        const columnSpan = Math.min(cell.columnSpan, s.columns.length);
        for (let i = 0; ; i++) {
          const next = { ...cell, columnSpan, row: Math.floor(i / s.columns.length) };
          const column = i % s.columns.length;
          if (column + columnSpan > s.columns.length) continue;
          if (overlaps(c, { ...next, column })) continue;
          Object.assign(cell, { row: next.row, column });
          break;
        }
      }
    }
    if (s.auto !== "ROWS") return;
    const cells = [...at.values()].filter(({ row }) => row >= 0);
    const used = (row: number) => cells.some((c) => c.row <= row && row < c.row + c.rowSpan);
    const last = Math.max(1, ...cells.map((c) => c.row + c.rowSpan));
    s.rows = resized(s.rows, last);
    for (let row = last - 1; row >= 0 && s.rows.length > 1; row--) {
      if (used(row)) continue;
      s.rows.splice(row, 1);
      for (const c of cells) if (c.row > row) c.row--;
    }
  };
  const occupied = (axis: "row" | "column", count: number) =>
    [...at.values()].some((c) => c[axis] >= 0 && c[axis] + c[`${axis}Span`] > count);

  const frame: Fake = {
    id: "1:1",
    name: "Cards",
    type: "FRAME",
    children,
    writes: [] as string[],
    layoutWrap: "NO_WRAP",
    itemSpacing: 0,
    paddingTop: 0,
  };
  const field = (key: string, get: () => unknown, set: (value: any) => void) =>
    Object.defineProperty(frame, key, {
      enumerable: true,
      get,
      set: (value) => {
        frame.writes.push(key);
        set(value);
      },
    });
  field(
    "layoutMode",
    () => s.mode,
    (mode) => {
      s.mode = mode;
      if (mode !== "GRID") return;
      s.columns = resized([], 2);
      s.rows = resized([], 2);
      for (const c of children) {
        c.layoutSizingHorizontal = c.layoutSizingVertical = "FIXED";
        Object.assign(at.get(c)!, { row: -1, column: -1 });
      }
      for (const axis of Object.keys(s.sizing))
        if (s.sizing[axis] === "HUG") s.sizing[axis] = "FIXED";
      settle();
    }
  );
  field(
    "gridColumnCount",
    () => s.columns.length,
    (count) => {
      s.columns = resized(s.columns, count);
      settle();
    }
  );
  field(
    "gridRowCount",
    () => s.rows.length,
    (count) => {
      if (s.auto === "ROWS") fail("cannot set grid row count manually");
      if (occupied("row", count)) fail("Cannot delete occupied row/column");
      s.rows = resized(s.rows, count);
    }
  );
  for (const [key, axis] of [
    ["gridColumnSizes", "columns"],
    ["gridRowSizes", "rows"],
  ]) {
    field(
      key,
      () => s[axis],
      (sizes) => {
        if (sizes.length !== s[axis].length) fail("Grid track sizes must be the same length");
        s[axis] = sizes.map((size: object) => ({ value: 1, ...size }));
      }
    );
  }
  field(
    "gridItemsPositioning",
    () => s.flow,
    (flow) => {
      const stops = s.flow === "ROW_AUTO_FLOW" && flow === "MANUAL";
      s.flow = flow;
      if (stops) for (const c of at.values()) Object.assign(c, { row: -1, column: -1 });
      settle();
    }
  );
  field(
    "gridAutoTracks",
    () => s.auto,
    (auto) => {
      s.auto = auto;
      settle();
    }
  );
  // Hugging turns an axis' flexible tracks into ones that fit.
  for (const [key, axis] of [
    ["layoutSizingHorizontal", "columns"],
    ["layoutSizingVertical", "rows"],
  ]) {
    field(
      key,
      () => s.sizing[key],
      (sizing) => {
        s.sizing[key] = sizing;
        if (sizing !== "HUG") return;
        s[axis] = s[axis].map((t: Fake) => (t.type === "FLEX" ? { type: "HUG", value: 1 } : t));
      }
    );
  }
  Object.assign(frame, { gridColumnGap: s.columnGap ?? 0, gridRowGap: s.rowGap ?? 0 });

  for (const child of children) {
    const cell = at.get(child)!;
    child.parent = frame;
    const move = (next: object, outside: string, held: string) => {
      const to = { ...cell, ...next };
      if (to.row + to.rowSpan > s.rows.length || to.column + to.columnSpan > s.columns.length) {
        fail(outside);
      }
      if (overlaps(child, to)) fail(held);
      Object.assign(cell, to);
      settle();
    };
    child.setGridChildPosition = (row: number, column: number) => {
      frame.writes.push("position");
      if (s.flow === "ROW_AUTO_FLOW") fail("cannot set grid child position directly");
      move({ row, column }, "out of bounds", "occupied by another node");
    };
    for (const [key, name] of [
      ["gridRowAnchorIndex", "row"],
      ["gridColumnAnchorIndex", "column"],
    ] as const) {
      Object.defineProperty(child, key, { enumerable: true, get: () => cell[name] });
    }
    for (const [key, name] of [
      ["gridRowSpan", "rowSpan"],
      ["gridColumnSpan", "columnSpan"],
    ] as const) {
      Object.defineProperty(child, key, {
        enumerable: true,
        configurable: true,
        get: () => cell[name],
        set: (span) => {
          frame.writes.push("span");
          if (cell.row < 0) fail("Cannot set span on a node with invalid grid anchor");
          move({ [name]: span }, "span exceeds grid", "existing children in adjacent cells");
        },
      });
    }
  }
  return frame;
}

/** Every layer's cell as "row,column", with "+rows x columns" when it spans. */
export const cellsOf = (frame: Fake): string[] =>
  frame.children.map((c: Fake) => {
    const spans =
      c.gridRowSpan * c.gridColumnSpan > 1 ? ` ${c.gridRowSpan}x${c.gridColumnSpan}` : "";
    return `${c.gridRowAnchorIndex},${c.gridColumnAnchorIndex}${spans}`;
  });
