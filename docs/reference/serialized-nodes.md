# Serialized node shape

Every read tool that walks the scene graph — `get_document`, `get_node`, `get_selection` and
`get_design_context` — returns nodes through one serializer,
[`plugin/src/main/serializer.ts`](../../plugin/src/main/serializer.ts). This page documents the fields
that carry **design-system identity and intent** rather than geometry.

The governing rule, and the part readers get wrong: **every field on this page is omitted when the
node has nothing to say for it.** A plain rectangle with no component, variable, style, annotation
or layout intent serializes to exactly the five keys it always had — `id`, `name`, `type`, `bounds`
and `styles`. Enrichment is not allowed to make `get_document` unusable on a large page, so the
helpers return `undefined` at the source instead of emitting empty objects a consumer would then
have to filter.

## `design`

Present only when the node references the design system in at least one way. If a node is not a
component or instance, has no bound variables and uses no named styles, the whole `design` block is
absent.

| Field                 | Present when                                                         | Omitted when                                     |
| --------------------- | -------------------------------------------------------------------- | ------------------------------------------------ |
| `mainComponent`       | The node is an `INSTANCE` whose main component resolves              | Not an instance, or the instance is detached     |
| `componentProperties` | An `INSTANCE` has at least one property set                          | Not an instance, or the property map is empty    |
| `key`                 | The node is a `COMPONENT` or `COMPONENT_SET` with a published key    | The node is neither, or has never been published |
| `description`         | A `COMPONENT` or `COMPONENT_SET` has a written description           | The description is blank                         |
| `variantProperties`   | The node is a variant in a component set                             | Not a variant                                    |
| `propertyDefinitions` | The owning component node declares at least one property             | There are no definitions                         |
| `propertyOwnerId`     | The definitions were read from a **parent set**, not the node itself | The node owns its own definitions                |
| `boundVariables`      | At least one property is bound to a variable                         | Nothing is bound                                 |
| `variableModes`       | The node pins at least one collection's mode itself                  | Every mode is inherited                          |
| `propertyReferences`  | A component property drives the layer                                | No property drives it                            |
| `styles`              | At least one of the five `*StyleId` properties is set                | The node uses no named styles                    |

`mainComponent` is `{ id, key, name, setId?, setName?, remote?, description? }` — `setId` and `setName` are the component set's id and name when the main component is a variant, since a variant's own `name` is its property string. `setId` is what a Code Connect mapping to the set is matched by. `remote` is `true` when the component comes from a library rather than this file. `description` is the designer's documentation — the variant's own, else its set's — and is omitted when both are blank; `get_design_context` surfaces it as a `component description:` hint. `variantProperties` maps each variant property to this variant's value, such as `{ Type: "Primary", State: "Hover" }`. `componentProperties` maps a property name to
`{ type, value }`, so an instance of `Button/Primary` is recognisable as one.

### `propertyOwnerId` and the variant trap

`componentPropertyDefinitions` is readable **only from the node that owns the definitions**. Reading
the getter off a variant `COMPONENT` — one whose parent is a `COMPONENT_SET` — throws, and optional
chaining does not make it safe. The serializer therefore resolves the owner first: a `COMPONENT_SET`
owns its own definitions, a standalone `COMPONENT` owns its own, and a variant promotes to its
parent set. When the definitions came from a parent rather than the node itself, `propertyOwnerId`
names that parent; otherwise it is omitted.

### `boundVariables`

A list, not a map, so paint-level bindings stay addressable. Each entry is
`{ property, variableId, variableName?, collectionName? }`. Figma lists the bound fills without saying
which fill each belongs to, so `fills[0]` is the **first bound fill**, not the first fill; the fill itself
carries its variable's id (`boundVariables` under `styles.fills`). `variableName` is the token's full
path — `color/brand/primary`, never a hex string — and `collectionName` is the collection it lives
in. When the variable cannot be resolved (it belongs to a library the file cannot reach, say), the
entry keeps `variableId` alone and both names are omitted, so the binding is still visible.

### `variableModes` and `propertyReferences`

`variableModes` lists the modes set on the node itself, as `set_variable_mode` does:
`{ collectionId, collectionName?, modeId, modeName? }`. A layer inside such a frame inherits the
mode and doesn't list it. `propertyReferences` maps what a component property drives on the layer
(`characters`, `visible` or `mainComponent`) to the property's full key, such as `Label#12:3`.

### `styles`

Keyed by role — `fill`, `stroke`, `effect`, `grid`, `text` — mapping to the corresponding
`fillStyleId`, `strokeStyleId`, `effectStyleId`, `gridStyleId` and `textStyleId`. Each value is
`{ id, name? }`, or the string `"mixed"` when the property is `figma.mixed`, matching the convention
the rest of the serializer uses. `name` is omitted when the style id does not resolve; a role is
omitted entirely when its style id is unset.

## `styles.effects`

Every effect on the layer, in Figma's order, in the shape `set_effects` takes back: reading the list,
changing one entry and sending all of it keeps the rest. Absent when the layer has no effects.

| `type`                          | Fields                                                                                                                                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DROP_SHADOW`, `INNER_SHADOW`   | `offset`, `radius`, `spread`, `blendMode`, `color`, `opacity`. A drop shadow cut out by a see-through layer adds `showShadowBehindNode: false`                                                    |
| `LAYER_BLUR`, `BACKGROUND_BLUR` | `radius`. One that fades adds `blurType: "PROGRESSIVE"`, `startRadius`, `startOffset` and `endOffset`, the offsets from 0 to 1 across the layer                                                   |
| `NOISE`                         | `noiseType`, `color`, `opacity`, `noiseSize`, `density`. `DUOTONE` adds `secondaryColor` and `secondaryOpacity`; in `MULTITONE`, `opacity` is the effect's own and the colour's is `colorOpacity` |
| `TEXTURE`                       | `noiseSize`, `radius`, `clipToShape`                                                                                                                                                              |
| `GLASS`                         | `radius` (the frost), `depth`, `refraction`, `dispersion`, `lightIntensity`, `lightAngle`                                                                                                         |
| `SHADER`                        | `id`, and `properties` as Figma gives them                                                                                                                                                        |
| anything newer                  | `unsupported: true` alone. `set_effects` refuses it, so change such a layer's effects with `run_script`                                                                                           |

Any effect also has `visible: false` when it is hidden, and `boundVariables`, a field mapped to its
variable's id, when something in it is bound: `{ "radius": "VariableID:1:2" }`. `previousEffects`
leaves out a variable the file can't find, and keeps its value. Noise and texture have
`noiseSizeVector` when their size differs between x and y. Colours are `#rrggbb`, so a colour that
was not a whole 8-bit value is rounded to the nearest one.

## `styles.fills` and `styles.strokes`

Every visible paint, bottom first; hidden ones are left out. The word `"mixed"` stands for text whose
letters differ.

| `type`         | Fields                                                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `SOLID`        | `color`, `opacity`, and `boundVariables.color`, a variable's id, when it is bound                                                    |
| `GRADIENT_…`   | `gradientTransform`, `gradientStops` (`color`, `opacity`, `position`), `opacity`                                                     |
| `IMAGE`        | `scaleMode`, `imageHash`, `imageTransform`, `opacity`                                                                                |
| `PATTERN`      | `sourceNodeId` (the layer it repeats), `tileType`, `scalingFactor`, `spacing`, `horizontalAlignment`, `verticalAlignment`, `opacity` |
| `VIDEO`        | `scaleMode`, `videoHash`, `videoTransform`, `opacity`                                                                                |
| `SHADER`       | `id`, `properties`, `opacity`                                                                                                        |
| anything newer | `unsupported: true` alone                                                                                                            |

## `layout`

Hug/fill intent and the sizing constraints. Without these an agent sees only current pixel
measurements and emits fixed sizes where the designer meant "fill container".

| Field                                            | Present when                        | Omitted when                                                      |
| ------------------------------------------------ | ----------------------------------- | ----------------------------------------------------------------- |
| `sizingHorizontal`, `sizingVertical`             | The sizing is `HUG` or `FILL`       | The property is absent or `FIXED`, Figma's default for every node |
| `grow`                                           | `layoutGrow` is not `0`             | At the default `0`                                                |
| `align`                                          | `layoutAlign` is not `"INHERIT"`    | At the default `"INHERIT"`                                        |
| `positioning`                                    | `layoutPositioning` is not `"AUTO"` | At the default `"AUTO"`                                           |
| `reverseZIndex`                                  | `itemReverseZIndex` is `true`       | `false` or absent                                                 |
| `minWidth`, `maxWidth`, `minHeight`, `maxHeight` | The constraint is set to a number   | The constraint is `null`                                          |
| `grid`                                           | The layer holds a cell of a grid    | It holds none: not in a grid, absolute, or hidden in a flow       |

The whole `layout` block is omitted when every one of these is at its default — which is the common
case, and the reason a page of plain frames does not grow.

`grid` is `{ row, column }`, **counting from 0** as Figma does, so the first cell is row 0, column 0.
`rowSpan` and `columnSpan` are there when over 1, and `horizontalAlign` and `verticalAlign` (`MIN`,
`CENTER`, `MAX`) when the layer is aligned in its cell.

## `styles.autoLayout.grid`

A frame whose `autoLayout.direction` is `GRID` has its tracks, gaps and flow in `autoLayout.grid`, in
place of `gap`, `wrap` and the axis alignments, which do nothing in a grid:

| Field                 | Meaning                                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------------------------- |
| `columns`, `rows`     | One entry per track: `80` is fixed pixels, `"1fr"` flexible, `"hug"` fits its content                     |
| `columnGap`, `rowGap` | In pixels                                                                                                 |
| `flow`                | `AUTO`: the layers fill the cells in layer order. `MANUAL`: each layer stays in the cell it was placed in |
| `autoRows`            | `true`: Figma adds a row when one is needed and removes one that empties                                  |

`set_auto_layout` takes the tracks back in the same form, as `gridColumns` and `gridRows`.

## `reactions`

Prototyping triggers and their destinations, summarised rather than passed through whole. One entry
per reaction: `{ trigger?, actions[] }`, where `trigger` is the trigger type (`"ON_CLICK"`) and each
action is `{ type, destinationId?, navigation? }`. An action with no readable type is reported as
`"UNKNOWN"` rather than dropped. Omitted when the node has no reactions.

## `annotations`

Dev Mode notes, so designer intent reaches the agent. One entry per annotation:
`{ label?, properties? }`, where `properties` lists the **types** of the properties the designer
pinned (`["fills"]`), not their values. `label` is omitted when the note is empty, `properties` when
nothing is pinned, and the block entirely when the node carries no annotations.

## `exportSettings`

How the designer intends the node to be exported: one entry per setting,
`{ format?, suffix?, constraint? }`, with `constraint` as `{ type, value }` — a `@2x` PNG reports
`{ type: "SCALE", value: 2 }`. Omitted when the node has no export settings.

## `renderBounds`

The node's `absoluteRenderBounds` as `{ x, y, width, height }`. Emitted **only when it differs from
`absoluteBoundingBox`** — that is, when a shadow, blur or overflow pushes the rendered area past the
layout box. When the two boxes are identical the render bounds are pure noise, so they are omitted.

## FigJam fields

Nodes that exist only in FigJam carry their meaning outside the geometry, so
[`node-fields.ts`](../../plugin/src/main/node-fields.ts) lifts it onto the top level of the
node. Every field is omitted on every other node type.

| Field          | Node types                                           | Omitted when                                                 |
| -------------- | ---------------------------------------------------- | ------------------------------------------------------------ |
| `text`         | `STICKY`, `SHAPE_WITH_TEXT`, `CONNECTOR` (its label) | The node has no text sublayer                                |
| `text`         | `CODE_BLOCK` (its `code`)                            | Never on a code block                                        |
| `authorName`   | `STICKY`                                             | The sticky's author is hidden (`authorVisible` is `false`)   |
| `shapeType`    | `SHAPE_WITH_TEXT` — `SQUARE`, `DIAMOND`, `ELLIPSE`…  | Never on a shape-with-text                                   |
| `codeLanguage` | `CODE_BLOCK`                                         | Never on a code block                                        |
| `connector`    | `CONNECTOR` — `{ from, to, lineType }`               | Never on a connector                                         |
| `table`        | `TABLE` — rows of cell text, `table[row][column]`    | The table reports no rows or columns (an empty `{}` instead) |

`connector.from` and `connector.to` are the ids of the nodes the connector is attached to. An end that
floats free carries the id Figma anchors it to — the page, or the parent section or frame for a
free end `create_connector` drew beside a node end — and `null` only when Figma names none. They are what make a board's topology survive the round
trip: without them a flowchart serializes as a pile of unrelated shapes. `SECTION` needs no field of
its own — it is a container, and its children serialize like any other.

## Paged reads

`get_document` and `get_design_context` read in parts once the serialized tree passes
`READ_PAGE_CHARS` (150,000 characters; [`paged-read.ts`](../../plugin/src/main/paged-read.ts)). A
read that fits returns the tree exactly as before. The plugin pages only when the server sets the
hidden `pageable: true` param, which agents never see: the server sets it on `get_document` without
`fields` and on `get_design_context`. A `get_document` with `fields`, or any read through an older
leader (whose schema drops the param), is one whole read as before paged reads. A `cursor` that
arrives without the flag is still followed. Past the budget, the reply is:

```json
{
  "paged": true,
  "rootId": "0:1",
  "nodes": [
    {
      "parentId": null,
      "index": 0,
      "node": { "id": "0:1", "type": "PAGE", "children": [] },
      "split": true
    },
    { "parentId": "0:1", "index": 0, "node": { "id": "1:2", "type": "FRAME", "children": [] } }
  ],
  "cursor": "eyJyb290SWQiOiIwOjEiLCJwYXRoIjpbMTBdLCJ2ZXJzaW9uIjoyfQ==",
  "note": "Part of a read too large for one reply, …"
}
```

Each item's `node` is a whole subtree, serialized exactly as above. A `split` item is a node too
large for a part: its `children` is empty and they follow as items naming it as `parentId`. Putting
each node at `children[index]` of its parent, across every part, rebuilds the unpaged tree.
`get_design_context`'s plugin reply adds `fileName`, `currentPage`, `selectionCount` and
`rootCount` beside these keys, and the server turns each part into code.

The walk measures each finished node's serialized length as it goes and stops at the budget, so a
part costs about one part's work, not the whole page's. A budgeted walk serializes as many nodes at
once as the budget left could hold at 150 characters each, between 64 and 1,000 (`readWindow`), so
a page of about a thousand nodes runs as parallel as before. The cursor is base64 of
`{ rootId, path, version, depth? }`; `version` is a per-page counter that moves on that page's
`nodechange` (watched from before a first read's walk starts, kept once a cursor is handed out
there, at most 16 pages; a first part whose page changed during its walk is refused with no
cursor and a note to read again from the start) and when an editing
request starts and ends (not `file_notes` or `script_helpers`, which write only root plugin data
and change no page), so a stale cursor is refused with
`the document changed since this cursor; read again from the start`. The plugin counts editing
requests in flight, jobs the edit queue released while they still run included: a part whose walk
ends while one runs comes with no cursor, `editRunning: true` and a note to read again from the
start once the edit finishes. Editing a style or variable
in Figma (not through the relay) fires no `nodechange`, so it does not make a cursor stale: later
parts may then show the new style or variable names. Nor does pressing Ctrl+Z on an edit the relay
made (measured 2026-12-23): Figma sends the page no `nodechange` for it, so after an undo in the
middle of a paged read, read again from the start.

## Why the lookups are async

`plugin/manifest.json` declares `documentAccess: "dynamic-page"`, under which the synchronous
accessors this shape needs do not exist. Component identity comes from
`instance.getMainComponentAsync()`, styles from `figma.getStyleByIdAsync()`, and variables from
`figma.variables.getVariableByIdAsync()` plus `figma.variables.getVariableCollectionByIdAsync()`.
`serializeNode` is therefore `async` and every call site awaits it; children are resolved with
`Promise.all` so a wide frame does not serialize one child at a time.

The resolvers short-circuit before touching any lookup when a node carries no reference, so a plain
rectangle never reaches the `figma` global at all. The lookups live in `serializer.ts`;
`node-fields.ts`, which reads everything that needs no waiting, never names the `figma` global.
