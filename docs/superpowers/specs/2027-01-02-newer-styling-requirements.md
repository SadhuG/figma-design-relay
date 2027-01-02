# Newer Figma styling: requirements

Date: 2027-01-02 · Baseline: 0.18.0 · Status: first release approved by the user; grid and code output to confirm with the plan

## Purpose and evidence

Figma has gained effects, fills and a grid layout that the relay does not know. It leaves them out of
what it reads without saying so, and an agent that writes back what it read deletes them.

**Reproduced** on the released build (0.18.0, commit `dad8731`, scratch file DS, 2027-01-02): a card held
`GLASS` and `DROP_SHADOW`. `get_node` listed the shadow only. Sending that list back through
`set_effects` with a softer shadow left `DROP_SHADOW` alone, and the reply read as a success.
Picture: [before and after](../../reference/assets/2027-01-02-glass-lost-repro.png).

| In Figma                                          | What the relay does today                                             |
| ------------------------------------------------- | --------------------------------------------------------------------- |
| Glass, noise, texture and shader effects          | Left out of reads; `set_effects` can't write them                     |
| Progressive blur                                  | Read as a plain blur, and written back as one                         |
| Hidden effects, and variables bound to an effect  | Left out of the effects list, so a rewrite drops them                 |
| Pattern, video and shader fills                   | Left out of reads                                                     |
| A kept pattern fill, when another fill is changed | `create_image` and `bind_variables` use a setter Figma refuses for it |
| Grid auto layout                                  | Read as `GRID` with no rows, columns or cells; can't be written       |
| "Space evenly" and "space around"                 | Read, but can't be written                                            |
| A grid, as code                                   | Written as a flex row                                                 |
| A 12% white fill with a shadow, as code           | `background: #ffffff`, with no opacity and no shadow                  |

### What Figma really accepts

Measured in the same session. Where the typings (1.142.0) disagree, these win.

- Noise refuses `blendMode`, which the typings list. `MULTITONE` needs `color` as well as `opacity`.
- One glass effect per layer, else an error. Two textures silently become one.
- Refraction, dispersion, light intensity and noise density run 0 to 1 and are refused outside it.
  Glass `depth` and `noiseSize` over 100 are silently cut to 100.
- `boundVariables` inside a written effect is kept. Writing effects unlinks the effect style.
- `fills = …` refuses a list with a `PATTERN` in it; `setFillsAsync` takes it. Patterns also carry
  `verticalAlignment`, which the typings leave out. A missing source layer throws an error with no message.
- A frame turned into a grid is 2 × 2 with its layers in no cell (`-1,-1`) until
  `gridItemsPositioning` is `ROW_AUTO_FLOW`. Going back to `MANUAL` takes every layer out of its cell again.
- In a grid, `primaryAxisAlignItems` must be `MIN`, wrap is refused, and `itemSpacing` has no effect.
  The number of rows can't be set while `gridAutoTracks` is `ROWS`.
- `gridColumnSizes = [...]` works when its length equals the column count.
- Figma's own CSS: a blur of 10 is `blur(5px)`; effects are listed last to first; text gets
  `text-shadow` without spread; glass gets no CSS; a flexible track is `minmax(0, 1fr)`.

**Out of scope:** shader fills as a new tool (no shader is available to test one), 3D transforms, Draw
brushes, editing one effect in place, colour spaces, `justify-content` in code output, and a video
fill's own tool.

## Requirements

### R-STYLE-01 · Nothing is left out without a word

Release 1 · Must

Every read reports every effect on a layer, hidden ones marked `visible: false`, and every visible fill and
stroke. A kind the relay does not know is still listed, by its type and `unsupported: true`. Text whose
letters differ still reads as `"mixed"`; the tools that replace its fills return them range by range.

### R-STYLE-02 · What was read can be written back

Release 1 · Must

`set_effects`, `create_effect_style` and `update_style` take every effect in the shape `get_node` gives
it, variables included. Reading a layer's effects and writing them back leaves the layer as it was,
with colours to the nearest `#rrggbb`. An effect listed as `unsupported` is the exception: sending it
back is refused.
Values Figma would silently cut or merge are refused, before anything changes.

### R-STYLE-03 · A replaced list can be put back

Release 1 · Must

`set_effects` answers with `previousEffects`, in the shape it accepts, and `previousStyleId` when it
unlinked a style.

### R-STYLE-04 · Patterns survive, and can be made

Release 1 · Must

A tool that keeps a layer's other fills keeps a pattern too. `set_pattern_fill` fills or strokes layers
with a repeating layer, and answers with what it replaced.

### R-STYLE-05 · A grid reads as a grid

Release 2 · Must

Reads give a grid's columns, rows, gaps and flow, and each layer's cell and span.

### R-STYLE-06 · Grids and even spacing can be made

Release 2 · Must

`set_auto_layout` makes and changes grids, and sets `SPACE_EVENLY` and `SPACE_AROUND`. `place_in_grid`
moves a layer to a cell or spans it, and never moves the others. A refused call changes nothing.

### R-STYLE-07 · A grid is a grid in code

Release 2 · Must

`get_design_context` writes CSS grid, and its Tailwind form, for a grid and its layers.

### R-STYLE-08 · Code carries opacity, shadows and blurs

Release 3 · Must

Reference code has a fill's opacity, and shadows and blurs as Figma's own CSS has them.

### R-STYLE-09 · Code says what it can't carry

Release 3 · Must

An effect or fill with no CSS match is named in a comment beside its layer.
