# Server slim-down (0.15.3) live check: 2026-12-24

**Status: passed**, in a design file, a FigJam board and a Slides deck. 0.15.3 halves the server's
source and tests and should change nothing a user sees, so the check runs all of the relay's tools
rather than one new feature.

## Setup

- **Candidate:** branch `chore/server-slim` at `4fe1ce0`, which holds PR #50 (0.15.2, 29 design
  system tools) and the slim-down. The plugin's code is PR #50's; only its version differs.
- **After that commit:** the review fixes in Code Connect. Its tools were run again on the final
  build: suggestions for a component beside a missing layer, for a missing layer alone (an error), a
  mapping outside the folder (refused) and one inside it (written).
- **Relay:** the candidate's own leader on 127.0.0.1:1997 (`server/.smoke/hold-leader.mjs`),
  restarted once with `FIGMA_DESIGN_RELAY_WAIT_MS=20000` for the job scenarios. The Dev plugin
  (**Dev: server-slim, port 1997**) was started in each file.
- **Calls:** through a follower, so each one crossed the follower hop.
- **Figma:** the desktop app on a Starter plan, with scratch files only: **DS** (design), an
  untitled FigJam board and an untitled Slides deck.
- **Cleanup:** the pages, layers, styles, variables and diagrams the runs made were removed.

## Tools

| Run                                      | Passed   | What was run                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server/.smoke/upstream-live.mjs`        | 40 of 40 | The 29 tools of 0.15.2 in all three editors, each result read back with a separate script                                                                                                                                                                                                                                                   |
| The other tools, design                  | 99 of 99 | Creating, styling, text, layout, grouping, images (uploaded, then placed again by hash), SVG, image processing, HTML import, screenshots (tiled, SVG, saved files), design context in every format, prototypes, search, Code Connect, scripts, helpers, notes, repeated `requestKey`s, and refusals: wrong editor, outside paths, no fields |
| The other tools, FigJam                  | 31 of 31 | Section, sticky, shape, connectors, two diagrams, a repeated diagram, image fill, screenshots, reads and refusals. `get_document` first answered that the page had changed while it read, right after a diagram was drawn; asked again, it read the page                                                                                    |
| The other tools, Slides                  | 18 of 18 | Fills and sizes on a slide layer, screenshots, reads and a refusal                                                                                                                                                                                                                                                                          |
| Motion, by hand                          | 7 of 7   | Reading the presets and a layer's motion, applying and removing a preset and a keyframe track, changing a timeline's length                                                                                                                                                                                                                 |
| `server/.smoke/jobs-live.mjs --follower` | 19 of 19 | A script past the wait limit, `get_job`, cancelling, two scripts in a queue, a repeated `requestKey` from a second session, progress, change records and the script guard. One more was skipped (quick-call overhead, which needs a baseline build), as for 0.15.0 and 0.15.1                                                               |

## The page serializer

`/html-to-figma.js` was loaded from the running relay into headless Chrome on
`plugin/src/html-figma/fixtures/fidelity.html`. Its 38 layers equal the stored `fidelity.json`,
except for the image's address, how its inline image is carried and the window's width. Figma built
all 38.

## Relay

| Case                         | Result | What was seen                                                                                    |
| ---------------------------- | ------ | ------------------------------------------------------------------------------------------------ |
| Relay stopped, started again | PASS   | All three files came back by themselves with the same file keys                                  |
| Relay killed during a script | PASS   | The caller was told Figma may still be running it, and to check the file before running it again |
| Dashboard                    | PASS   | Version, the three files with their editors, and the calls with their follower, time and result  |

## Not run

- **Dev Mode:** it needs a paid seat, as in earlier releases. Unit tests cover its refusals.
- **By hand:** the manual steps `jobs-live.mjs` lists, such as closing the plugin during a job or two
  windows on one file.
