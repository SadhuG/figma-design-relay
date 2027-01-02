# Phase 2: Grid

[← Overview](00-overview.md) · Previous: [1 Effects and fills](01-effects-fills.md) · Next: [3 Code output →](03-code-output.md)

## What changes for you

- "Lay these six cards out in three columns" makes a real Figma grid, and the cards fall into place.
- "Let the first card span two columns" moves that card and leaves the rest where they are.
- A grid comes out as a grid in code. Today it comes out as a row.

## Goal and scope

Release 0.20.0, branch `feat/grid-layout`. Plugin and server.

- **In:** R-STYLE-05 to R-STYLE-07.
- **Out:** reordering tracks, binding a track's size to a variable, grids inside Slides and FigJam.

## Requirements

From the [spec](../../specs/2027-01-02-newer-styling-requirements.md):

- **R-STYLE-05** Reads give a grid's tracks, gaps and flow, and each layer's cell.
- **R-STYLE-06** Grids and even spacing can be made, and one layer placed without moving others.
- **R-STYLE-07** Code output writes CSS grid.

## Dependencies

Phase 1 merged into `main`.

## Tasks

### Task 1: Read a grid [R-STYLE-05]

**Files:**

- Create: `plugin/src/main/grid-fields.ts`, `plugin/src/main/grid-fields.test.ts`
- Modify: `plugin/src/main/node-fields.ts` (`serializeStyles`, `serializeLayoutIntent`),
  `plugin/src/main/find-layers.ts` (`layoutOf`), `docs/reference/serialized-nodes.md`
- Test: `plugin/src/main/node-fields.test.ts`, `plugin/src/main/find-layers.test.ts`

**Interfaces:**

- Produces:

```ts
/** 80 is fixed pixels, "1fr" flexible, "hug" fits its content. */
export type Track = number | `${number}fr` | "hug";
export const readTrack: (size: GridTrackSize) => Track;
export const toTrackSize: (track: Track) => GridTrackSize;
/** On the frame: styles.autoLayout.grid */
export const gridOf: (node: Raw) => {
  columns: Track[];
  rows: Track[];
  columnGap: number;
  rowGap: number;
  flow: "AUTO" | "MANUAL";
  autoRows: boolean;
};
/** On a layer in a grid: layout.grid. Spans of 1 and AUTO alignment are left out. */
export const cellOf: (node: Raw) =>
  | {
      row: number;
      column: number;
      rowSpan?: number;
      columnSpan?: number;
      horizontalAlign?: "MIN" | "CENTER" | "MAX";
      verticalAlign?: "MIN" | "CENTER" | "MAX";
    }
  | undefined;
```

- [x] **Step 1: Write the failing tests.** Tracks `FIXED 80`, `FLEX 2` and `HUG` read as `80`, `"2fr"`, `"hug"`,
      and `toTrackSize` gives each back. `gridItemsPositioning` `ROW_AUTO_FLOW` is `flow: "AUTO"`;
      `gridAutoTracks` `ROWS` is `autoRows: true`. A layer at `-1, -1` has no `layout.grid`, whatever its parent;
      one at row 0, column 1 spanning 2 columns has `{ row: 0, column: 1, columnSpan: 2 }`. A horizontal frame's
      `autoLayout` has no `grid` key and reads as before. In `find_layers` details, `SPACE_EVENLY` and
      `SPACE_AROUND` say `gap auto`, as `SPACE_BETWEEN` does.
- [x] **Step 2: Run them.** Run: `cd plugin && bun test src/main/grid-fields.test.ts src/main/node-fields.test.ts src/main/find-layers.test.ts`.
      Expected: FAIL, no such module.
- [x] **Step 3: Implement**, and document both fields in `serialized-nodes.md`, saying cells count from 0.
- [x] **Step 4: Run them again.** Expected: PASS.
- [x] **Step 5: Commit** `feat(plugin): reads describe a grid and each layer's cell`.

### Task 2: Make and change a grid [R-STYLE-06]

**Files:**

- Create: `plugin/src/main/layout/grid.ts`, `plugin/src/main/layout/grid.test.ts`
- Modify: `plugin/src/main/code.ts` (`AUTO_LAYOUT_PROPERTIES`, `set_auto_layout`), `server/src/schema.ts`,
  `server/src/tool-descriptions.ts`, `docs/guides/layout.md`
- Test: `plugin/src/main/dispatcher.test.ts`, `server/src/schema.test.ts`, `server/src/rpc.test.ts`

**Interfaces:**

- Consumes: `Track`, `toTrackSize`, `gridOf` from Task 1.
- Produces: `set_auto_layout` takes `layoutMode: "GRID"`, `gridColumns: Track[]` and `gridRows: Track[]` (1 to 100
  each), `gridColumnGap`, `gridRowGap`, and `SPACE_EVENLY` and `SPACE_AROUND` in `primaryAxisAlignItems`.
- Produces: `applyGrid(frame: GridFrame, params: GridParams): Record<string, unknown>`, which checks, then writes.

- [x] **Step 1: Write the failing tests** on a fake frame that keeps Figma's rules from the spec (a new grid is
      2 × 2, `gridRowCount` throws while `gridAutoTracks` is `ROWS`, sizes must match the count):
  - Six layers and `gridColumns: ["1fr", "1fr", "1fr"]` give 3 columns, flow `AUTO`, `autoRows` true.
  - Adding `gridRows: [80, "hug"]` gives exactly 2 rows and `autoRows` false.
  - Changing only `gridColumnGap` on a manual grid leaves its flow, tracks and cells.
- [x] **Step 2: Write the failing refusals.** Each leaves the frame untouched:
  - `layoutMode: "GRID"` on a frame that isn't one, without `gridColumns`: `Pass gridColumns to make a grid, for example ["1fr", "1fr", "1fr"].`
  - A `grid…` field on a frame that isn't a grid, without `layoutMode: "GRID"`: names the field and says to pass it.
  - `itemSpacing` or `counterAxisSpacing` on a grid: `A grid uses gridColumnGap and gridRowGap.`
  - `layoutWrap: "WRAP"`, or an alignment other than `MIN`, on a grid: says that grids don't have it, and to align a layer with `place_in_grid`.
  - More layers than cells when `gridRows` is given and layers flow: gives both numbers.
  - Fewer tracks than a manual grid's layers use: names those layers and their cells. Figma changes the layer without a word.
- [x] **Step 3: Run them.** Run: `cd plugin && bun test src/main/layout src/main/dispatcher.test.ts; cd ../server && bun test src/schema.test.ts src/rpc.test.ts`.
      Expected: FAIL.
- [x] **Step 4: Implement `applyGrid`.** The order matters: `layoutMode`; `gridAutoTracks = "NONE"`; for a new grid,
      `gridItemsPositioning = "ROW_AUTO_FLOW"`; column count, then row count; sizes; gaps and padding; last,
      `gridAutoTracks = "ROWS"` only without `gridRows`, for a new grid or where it was on before.
      Frames that aren't grids keep today's `assign` path.
- [x] **Step 5: Describe it.** Add to `set_auto_layout`: "layoutMode='GRID' with gridColumns makes a grid:
      layers flow into cells and rows are added as needed, unless gridRows fixes them." Add a grid section to
      `docs/guides/layout.md`.
- [x] **Step 6: Run both suites.** Run: `cd plugin && bun run typecheck && bun test; cd ../server && bun run build && bun test`.
      Expected: 0 fail.
- [x] **Step 7: Commit** `feat: set_auto_layout makes grids and even spacing`.

### Task 3: Place a layer in a grid [R-STYLE-06]

**Files:**

- Modify: `plugin/src/main/layout/grid.ts`, `plugin/src/main/registry.ts`, `plugin/src/main/capabilities.ts`,
  `server/src/schema.ts`, `server/src/tool-descriptions.ts`, `server/src/reads.ts`
- Test: `plugin/src/main/layout/grid.test.ts`, `plugin/src/main/capabilities.test.ts`, `server/src/schema.test.ts`,
  `server/src/rpc.test.ts`

**Interfaces:**

- Consumes: `cellOf`, `gridOf` from Task 1.
- Produces: the tool `place_in_grid`, design files only:
  `{ nodeId, row?, column?, rowSpan?, columnSpan?, horizontalAlign?, verticalAlign? }`, answering
  `{ nodeId, nodeName, previous, applied, flowTurnedOff? }`, where `previous` and `applied` are `cellOf` results.

- [x] **Step 1: Write the failing tests.** The fake grid drops every layer to `-1, -1` when its flow goes from
      `AUTO` to `MANUAL`, and refuses a span over an occupied cell, as Figma does.
  - In a flowing grid of 3 columns and 2 rows holding five layers, moving the fifth to row 1, column 2 leaves
    the other four in their cells, sets flow to `MANUAL` and answers `flowTurnedOff: true`.
  - Moving and spanning in one call places the layer first, then spans it.
  - Only `horizontalAlign` changes no cell and leaves the flow on.
- [x] **Step 2: Write the failing refusals**, each changing nothing: the parent isn't a grid; the layer is
      absolutely positioned; a cell or span outside the grid (gives its size and says to add tracks with
      `set_auto_layout`); a cell another layer holds (names that layer). The schema refuses `row` without
      `column`, a negative cell, a span under 1, and a call with nothing to change.
- [x] **Step 3: Run them.** Run: `cd plugin && bun test src/main/layout; cd ../server && bun test src/schema.test.ts src/rpc.test.ts`.
      Expected: FAIL.
- [x] **Step 4: Implement.** Read every sibling's cell and span before turning the flow off, and put them back
      with `setGridChildPosition` and the span setters before placing the layer. A span needs the cells beside it
      to be free, so check the whole area first.
- [x] **Step 5: Describe it**: "Move one layer to a cell of its grid, span it over several, or align it in its
      cell, design files only (refused in FigJam, Slides and Dev Mode). Cells count from 0. Placing a layer stops the
      grid flowing its layers by itself (flowTurnedOff); the others keep their cells."
- [x] **Step 6: Run both suites**, as in Task 2, Step 6. Expected: 0 fail.
- [x] **Step 7: Commit** `feat: place_in_grid moves and spans one layer`.

### Task 4: Write a grid as code [R-STYLE-07]

**Files:**

- Modify: `server/src/codegen/tokens.ts` (the node type), `server/src/codegen/css.ts`, `server/src/codegen/react.ts`
- Test: `server/src/codegen/codegen.test.ts`

**Interfaces:**

- Consumes: `styles.autoLayout.grid` and `layout.grid` from Task 1.

- [x] **Step 1: Write the failing tests.** For columns `[80, "2fr", "hug"]`, gaps 12 and 8, flowing, with automatic rows:

```css
display: grid;
grid-template-columns: 80px minmax(0, 2fr) fit-content(100%);
column-gap: 12px;
row-gap: 8px;
```

React and HTML: `grid grid-cols-[80px_minmax(0,2fr)_fit-content(100%)] gap-x-[12px] gap-y-[8px]`.
With `autoRows`, rows of one size that isn't `hug` are `grid-auto-rows` (`auto-rows-[…]`), rows that all hug go unsaid, and
mixed ones are `grid-template-rows` (`grid-rows-[…]`), as they are when `autoRows` is false. A layer spanning two columns in
a flowing grid gets `grid-column: span 2` (`col-span-2`); in a manual grid, one at row 0, column 1 gets
`grid-column: 2 / span 2` and `grid-row: 1` (`[grid-column:2_/_span_2] [grid-row:1]`). A grid read by an older
plugin has no `grid` field and gives `display: grid` alone. Flex output is unchanged.

- [x] **Step 2: Run them.** Run: `cd server && bun test src/codegen`. Expected: FAIL, `flex-direction: row`.
- [x] **Step 3: Implement.** A layer's rule needs its parent's `flow`, so pass the parent down in both generators.
- [x] **Step 4: Run them again.** Expected: PASS.
- [x] **Step 5: Commit** `feat(server): a grid is a grid in the code output`.

### Task 5: Live check and ship

- [x] **Step 1:** in DS, through a follower: turn a frame of six layers into three columns; fix its rows; change a gap;
      place and span one layer, and compare every other layer's cell before and after; every refusal; even and
      around spacing; then `get_node` and `get_design_context` in all formats.
- [x] **Step 2:** compare the CSS with Figma's own `getCSSAsync()` for the same frame, a `hug` column included.
      If Figma writes `hug` another way, follow Figma and update Task 4's test.
- [x] **Step 3:** render the HTML output in a browser beside Figma's picture of the grid, and save both to the previews folder.
- [x] **Step 4:** record it, remove the test layers, update the README's row and tool count (104) and the agent guide.
- [ ] **Step 5: `finish-task`** for 0.20.0.

## Acceptance

- One call turns six cards into a three-column grid with every card in a cell.
- Placing one layer never moves another.
- The HTML output of a grid lays out as Figma's picture does.
