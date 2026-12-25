# Upstream v0.0.31 sync (0.15.2) live check: 2026-12-24

**Status: passed.** `28168cb` ran in a design file, a FigJam board and a Slides deck; `58faee5`, the
final code, ran again in the design file, the only editor it affects.

## Setup

- **Candidate:** branch `chore/sync-upstream-2026-12-23` at `58faee5`, the last commit that
  changes code. `plugin/dist/code.js` SHA-256 `9830519f4ca76a18…`, `index.html` `1f33591ffb34ef72…`.
- **Relay:** the candidate's own leader on 127.0.0.1:1996 (`server/.smoke/hold-leader.mjs`). The Dev
  plugin (**Dev: sync-upstream-2026-12-23, port 1996**) was started again in each file after the build.
- **Calls:** all through a follower, each result read back with a separate `run_script`.
- **Figma:** the desktop app on a Starter plan, scratch files only: **DS** (design), an untitled
  FigJam board and an untitled Slides deck. The runs removed what they made.

## Results on `58faee5` (2026-12-25)

This commit changes only `authoring.ts` in the plugin, whose tools run in design files, so the
design file was enough. In the same commit the server changed one tool description.

| What ran                                         | Result   |
| ------------------------------------------------ | -------- |
| `upstream-live.mjs` in the design file           | 37 of 37 |
| `jobs-live.mjs`, the same six scenarios as below | 6 of 6   |

- **Refused mode changes (by hand):** on this one-mode plan, `update_variable_collection` was asked to
  rename a collection and its mode and add a second mode, then to rename the collection and replace
  its only mode. Both were refused, and the next call read both names as they were.
- **Hug and Fill in a grid:** an auto-layout frame inside a grid frame took all four mixes of `HUG` and
  `FILL`. This was run on `28168cb`, by script.
- **A value from the start:** a new colour, number, text and boolean variable each had a value in the
  collection's only mode, which gives `update_variables` something to put back.

## Results on `28168cb`

| What ran                                                                                                              | Result   |
| --------------------------------------------------------------------------------------------------------------------- | -------- |
| `upstream-live.mjs` in all three editors: the 29 new tools, fills, effects, strokes, refusals, one undo step per call | 40 of 40 |
| `jobs-live.mjs`: repeated key, change record, guard, two scripts in a queue, cancelling a running and a queued one    | 6 of 6   |

`jobs-live.mjs` needs its file in the front tab: Figma stretches a background tab's timers, and an
earlier run with the design file in a background tab had to be stopped.

These cases in `upstream-live.mjs` cover the fixes made during review:

- **Whole corner radius and stroke weight:** `bind_variables` bound and unbound both on a frame, a
  rectangle, a section, an ellipse and a star. Before the fix, unbinding a frame's `cornerRadius`
  failed, binding its `strokeWeight` was reported as a failure, and unbinding that did nothing.
- **One corner with the whole radius:** the corner named by itself won, and each corner came back
  with its binding from before the call.
- **Overridden shorthand (called by hand on `6d2d1cc`; that code has not changed since):** on a frame without auto layout, `paddingY` with both
  sides set to null no longer gets the call refused, and the `cornerRadius` in it was bound.
- **Refused binding:** `add_component_property` was given a text layer that already followed another
  property, then a layer inside a nested instance. Figma refused the second, and the first kept its
  old binding.
- **Cleared paints:** `clear_paints` on a layer with a two-paint style (a blend mode, an opacity and
  a hidden paint), then on text with two fills. A script wrote the reply back and Figma held exactly
  what it held before.
- **Refused variable edit:** `update_variables` got two good items and a third that Figma refuses
  (clashing scopes, a scope for another type, a taken name, a name with a dot). Each time the names,
  values, scopes, descriptions and publishing flags of all three were as before the call.
- **Long mode name:** `update_variable_collection` refused a 41-character mode name before renaming
  the collection.
- **`nodeId` with `nodeIds`:** `clear_paints` cleared the layers named either way.
- **Overwritten screenshot:** `save_screenshots` replaced its own file with `overwrite: true` and
  refused without it. The swapped-folder cases are unit tests.

## Results on an earlier build (`e3e4365`)

Later commits did not touch the panel or these tools' own code, except that `create_image` now reads
a local file through a stricter check. `set_image_fill` uses the same check and ran on `28168cb`.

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
- **Extended collections:** not available on the Starter plan used here. Unit tests cover the
  refusals.
- **A second variable mode:** the Starter plan allows one mode per collection. The refusal was
  checked, and that it changes nothing.
