# Effects and fills (0.19.0) live check: 2027-01-02

**Status: passed.**

## Setup

- **Candidate:** branch `fix/newer-styling` at `07175849`, after two review rounds. `plugin/dist/code.js` has SHA-256
  `a5cb547dd93253300c4239bb7348f32d5881dcb4c22c584340dbcd76760497b5`.
- **Relay:** the candidate's own leader on 127.0.0.1:2002, every call through a follower. The Dev
  plugin (**Dev: newer-styling, port 2002**) was started in each file.
- **Figma:** the desktop app on a Starter plan, with scratch files only: **DS** (design), an untitled
  FigJam board and an untitled Slides deck.

## The reproduction

A glass card with a shadow on a striped background. An agent reads it, softens the shadow and sends the
list back. Before 0.19.0 the read left the glass out, so the edit deleted it.

| Step                                         | Now                                               |
| -------------------------------------------- | ------------------------------------------------- |
| `get_node`                                   | `GLASS` and `DROP_SHADOW`, with every setting     |
| `set_effects` with the shadow's radius at 40 | Figma holds `GLASS` at 8 and `DROP_SHADOW` at 40  |
| The exported picture                         | The card still bends and frosts the stripes below |

## Effects, read and written back

For each layer, `set_effects` was sent exactly what `get_node` returned, and Figma's own effect list
was compared before and after. All 17 were identical: three drop shadows (one shown behind the layer,
one not), an inner shadow, a layer blur, a background blur, a progressive blur, noise in one colour, in
one colour with uneven grains, in two colours and in many, a texture, glass, a shadow with its radius
bound to a variable, one with its colour bound, a hidden glass beside a blur, and a layer that used an
effect style. `previousEffects` put back a cleared list, and `previousStyleId` named the style that was
unlinked.

| Variables in an effect                                                   | Result                                                 |
| ------------------------------------------------------------------------ | ------------------------------------------------------ |
| A name, or an id no variable has                                         | Refused, the layer is unchanged                        |
| A colour variable on a radius                                            | Refused, the layer is unchanged                        |
| The same in `create_effect_style` or `update_style`                      | Refused, no style made or changed                      |
| A deleted variable the layer still holds                                 | Written back as it was                                 |
| A list with an id Figma can't find, cleared, then `previousEffects` sent | Taken, without that id and with the same radius        |
| The deleted variable moved to another kind of blur                       | Taken: Figma still finds it, and keeps the radius sent |

## Shaders

Applied by hand from Figma's own shaders: **Halftone** and **Duotone filter** as effects, **Mesh gradient**
as a fill. Each effect passed every row.

| Case                                                    | Result                                      |
| ------------------------------------------------------- | ------------------------------------------- |
| Read, then written back                                 | Identical in Figma, colours included        |
| A shadow added, then softened                           | The shader stays as it was                  |
| One setting changed; hidden; cleared, then put back     | As asked; identical after `previousEffects` |
| `create_effect_style`                                   | Made, with every setting                    |
| A shader id that doesn't exist                          | Refused by Figma, the layer is unchanged    |
| The shader fill: read, `create_image`, `bind_variables` | Listed with its settings; stays as it was   |

**3D transform** and **Perspective**, which Figma lists with the effects, are settings of their own
(`transform3d`, `scene3d`). Reads don't mention them, and `set_effects` left both as they were.

## Patterns

| Case                                                       | Result                                                 |
| ---------------------------------------------------------- | ------------------------------------------------------ |
| A fill, on a layer that used a colour style                | Filled; the old paint and the style's id came back     |
| Two layers at once, one a text with two colours            | Both filled; the text's old colours came back by range |
| A stroke                                                   | Drawn                                                  |
| `create_image`, then `bind_variables`, beside a pattern    | The pattern stays                                      |
| A source inside the layer it fills                         | Works                                                  |
| A layer filled with one that holds it, or a missing source | Refused                                                |
| Scale and spacing at 20, then 21                           | Kept, then refused                                     |
| The source is recoloured                                   | The pattern follows                                    |

## Bound fills

Two layers with a plain and a bound fill, in both orders. Each bound fill names its variable and the
plain one doesn't. Code output gave each colour its own token, in `css`, `react` and `html`.

## An older plugin

A test client that reports plugin 0.18.0 was connected. `set_effects` and `update_style` with a plain
shadow were refused and never reached it: its reads leave glass out, so the new list could delete it. The refusal says to relaunch and read the
effects again, not to resend the list.
`create_effect_style` with the same shadow, which replaces nothing, was sent.

## Other editors

In FigJam and in Slides, `get_node` reads a layer's styles, and `set_pattern_fill` and `set_effects` are
refused with the editor they need.

## What the first run found

The first run, on `e67b10b`, had no older plugin in it and failed three cases, which `e7b8e563` fixed:

- A token went to the wrong fill when an unbound fill lay below. Figma lists only the bound fills, with no
  word on which fill each is.
- Figma takes a variable id that doesn't exist without a word, and sets the blur to 0.
- Figma cuts a pattern's scale and spacing to 20.
