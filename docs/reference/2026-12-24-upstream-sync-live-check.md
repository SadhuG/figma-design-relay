# Upstream v0.0.31 sync (0.15.2) live check: 2026-12-24

**Status: passed**, in a design file, a FigJam board and a Slides deck.

## Setup

- **Candidate:** branch `chore/sync-upstream-2026-12-23` at `cd68c96`, the last commit that
  changes code. `plugin/dist/code.js` SHA-256 `dc8d9361b70bab3f…`, `index.html` `1f33591ffb34ef72…`.
- **Relay:** the candidate's own leader on 127.0.0.1:1996 (`server/.smoke/hold-leader.mjs`). The Dev
  plugin (**Dev: sync-upstream-2026-12-23, port 1996**) was started again in each file after the build.
- **Calls:** all through a follower, each result read back with a separate `run_script`.
- **Figma:** the desktop app on a Starter plan, scratch files only: **DS** (design), an untitled
  FigJam board and an untitled Slides deck. The runs removed what they made.

## Results on `cd68c96`

| What ran                                                                                                              | Result                |
| --------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `upstream-live.mjs` in all three editors: the 29 new tools, fills, effects, strokes, refusals, one undo step per call | 36 of 36, three times |
| The same in the design file and FigJam only                                                                           | 35 of 35, three times |
| `jobs-live.mjs`: repeated key, change record, guard, two scripts in a queue, cancelling a running and a queued one    | 6 of 6                |

`jobs-live.mjs` needs its file in the front tab. A first run with the design file in a background tab
was stopped at 110 s inside the queue scenario: Figma stretches a background tab's timers, and the
scenario waits 30 times. With the tab in front, all six took 26 s.

Three cases in `upstream-live.mjs` cover the last fixes:

- **Refused binding:** `add_component_property` was given a text layer that already followed another
  property, then a layer inside a nested instance. Figma refused the second, and the first kept its
  old binding.
- **Cleared paints:** `clear_paints` on a layer with a two-paint style (a blend mode, an opacity and
  a hidden paint), then on text with two fills. A script wrote the reply back and Figma held exactly
  what it held before.
- **Overwritten screenshot:** `save_screenshots` replaced its own file with `overwrite: true` and
  refused without it. The swapped-folder case is a unit test.

## Results on the build before it (`e3e4365`)

`cd68c96` changed `clear_paints`, `set_image_fill`, `add_component_property`'s failure path and
`save_screenshots`' overwrite, and nothing else. These were not repeated:

| What ran                                                                                                                    | Result                                     |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| Older tools on the merged code: frames, text, shapes, sticky, connector, section, styles and variables reads, library reads | 7 of 7                                     |
| Panel, by hand: **Go to layer** with `29-155`, a layer on another page                                                      | Figma changed page, selected it and zoomed |
| Panel, by hand: **Go to layer** with `999:999`                                                                              | "Node not found: 999:999", selection kept  |

## A failure seen on an earlier build

On 2026-12-23 `create_instance` or `set_instance_properties` failed in 4 of 9 runs with
`instance … has no property "Caption". Properties: State`, though the component set had it. The
failure has not come back in more than 30 runs since, on that build or a later one, so its cause in
Figma is unknown. The tools now read the instance again for up to a second when the component defines
the name. Unit tests cover that wait; it has not been seen working live.

## Not run

- **Dev Mode:** it needs a paid seat. Unit tests cover its refusals.
- **A second variable mode:** the Starter plan allows one mode per collection. The refusal was
  checked, and that it changes nothing.
