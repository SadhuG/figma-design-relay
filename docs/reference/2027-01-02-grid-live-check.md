# Grids (0.20.0) live check: 2027-01-02

**Status: passed.**

## Setup

- **Candidate:** branch `feat/grid-layout` at `37f2e97d`. `plugin/dist/code.js` has SHA-256
  `43e1e28bf293fda562d2ee5badb9cc1178a9988683d1d232084cbf507facd45b`. Making and placing ran on
  `c87a7ba3`, whose plugin is the same file; only the server changed after it: the code output, and the range a track may have.
- **Relay:** the candidate's own leader on 127.0.0.1:1995, every call through a follower. The Dev
  plugin (**Dev: grid-layout, port 1995**) was started in each file.
- **Figma:** the desktop app on a Starter plan, with scratch files only: **DS** (design), an untitled
  FigJam board and an untitled Slides deck. Every test layer was removed afterwards.

## Making and changing a grid

Each row compares Figma's own tracks, cells and positions before and after.

| Case                                                            | Result                                               |
| --------------------------------------------------------------- | ---------------------------------------------------- |
| Six loose layers, three `1fr` columns                           | 3 × 2, every layer in a cell, in order               |
| `gridRows` given                                                | Exactly those rows, and none added by itself         |
| One gap changed                                                 | Only the gap changes                                 |
| A hugging stack turned into a grid                              | Still hugs, except along an axis given in `fr`       |
| `SPACE_EVENLY`, `SPACE_AROUND`                                  | Each spaces the layers differently, as in the editor |
| A track of 0, too few cells, a column still in use, mixed modes | Refused, the frame is unchanged                      |
| Inside an instance                                              | Refused by Figma, the grid is unchanged              |

## Placing one layer

| Case                                                    | Result                                                                               |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Aligned in its cell                                     | The grid still flows and adds rows                                                   |
| Moved to a free cell                                    | Every other layer stays; the reply says that the flow and automatic rows are now off |
| Spanned over a free neighbour, and over a whole new row | As asked                                                                             |
| A taken cell, or a span over a neighbour                | Refused, naming the layer there; nothing moves                                       |
| Outside the grid, or a row without a column             | Refused with the grid's size, or what to add; nothing moves                          |
| An absolute layer, or one that isn't in a grid          | Refused; nothing moves                                                               |
| A hidden and an absolute layer among the others         | They don't get in the way                                                            |
| One undo                                                | Takes the whole placement back                                                       |

## Reads and code

Two grids: one that flows, with 140 px, `2fr` and `hug` columns, and one with every layer placed, some over
two cells, and a 110 px, a flexible and a `hug` row.

- `get_node` gave Figma's own tracks, gaps, cells and spans for both. `find_layers` with `details` gave
  the gaps, and `get_design_context` the grid.
- The `css` and `html` output, drawn in Chrome, put every layer where Figma has it: **0 px** apart, in both
  grids. In the test page each layer kept the size Figma gives it where the code leaves that to its content.
- The tracks are written as Figma's own `getCSSAsync()` writes them, `fit-content(100%)` for `hug` included.
  For rows that Figma adds by itself it writes `grid-template-rows` with the rows there are now; the relay
  writes `grid-auto-rows`, so the next row matches too.
- A third grid had an absolute background behind its cards, an absolute badge over them, and a card over two
  columns: also **0 px** apart, drawn in the same order.
- `react` has the same classes as `html`.

## An older plugin

A test client that reports plugin 0.19.0 was connected. Making a grid and setting `SPACE_EVENLY` were
refused and never reached it. `place_in_grid`, which it doesn't know, came back with the advice to relaunch.

## Other editors

In FigJam and in Slides, `set_auto_layout` and `place_in_grid` are refused with the editor they need, and
the layer is unchanged.

## What the first run found

Rows that Figma adds by itself were left out of the code. Figma shares the height between them, and a
browser sized each by its content, 15 px off. `760dab69` writes them. Review then found that an absolute layer
took a cell in the code; `37f2e97d` keeps it out.
