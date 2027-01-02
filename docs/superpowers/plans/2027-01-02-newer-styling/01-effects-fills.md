# Phase 1: Effects and fills

[← Overview](00-overview.md) · Next: [2 Grid →](02-grid.md)

## What changes for you

- You ask for a softer shadow on a glass card. The shadow softens and the glass stays.
- You can ask for glass, noise, texture, a blur that fades across a layer, or a repeating pattern.

## Goal and scope

Release 0.19.0, branch `fix/newer-styling`. Plugin and server.

- **In:** R-STYLE-01 to R-STYLE-04.
- **Out:** code output (phase 3), a tool for shader or video fills, hidden fills.

## Requirements

From the [spec](../../specs/2027-01-02-newer-styling-requirements.md):

- **R-STYLE-01** Reads list every effect and every visible fill, unknown kinds included.
- **R-STYLE-02** Effects that were read can be written back unchanged.
- **R-STYLE-03** `set_effects` returns what it replaced.
- **R-STYLE-04** Patterns survive other edits, and `set_pattern_fill` makes them.

## Dependencies

None. Branch from `origin/main`.

## The effect shape

Used by every read and every effect setter. All kinds take `visible` (written only when `false`) and
`boundVariables` (field → variable id, written only when there is one).

| `type`                          | Fields, with what is refused                                                                                                                                                                                                                                                                              |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DROP_SHADOW`, `INNER_SHADOW`   | As today. `DROP_SHADOW` adds `showShadowBehindNode`, written only when `false`                                                                                                                                                                                                                            |
| `LAYER_BLUR`, `BACKGROUND_BLUR` | `radius`. A progressive one adds `blurType: "PROGRESSIVE"`, `startRadius`, `startOffset`, `endOffset`, all needed                                                                                                                                                                                         |
| `NOISE`                         | `noiseType`, `color`, `noiseSize` (0–100), `density` (0–1); `opacity` is the colour's (default 1). `DUOTONE` needs `secondaryColor`, with `secondaryOpacity`. `MULTITONE` needs `opacity`, its own; `color` defaults to `#000000` and `colorOpacity` to 1. `noiseSizeVector` only when its x and y differ |
| `TEXTURE`                       | `noiseSize` (0–100), `radius`, `clipToShape`; `noiseSizeVector` as above. One per layer                                                                                                                                                                                                                   |
| `GLASS`                         | `radius` (the frost), `depth` (0–100), `refraction`, `dispersion`, `lightIntensity` (0–1), `lightAngle` in degrees. All needed. One per layer                                                                                                                                                             |
| `SHADER`                        | `id`, and `properties` as Figma gives them                                                                                                                                                                                                                                                                |
| anything else                   | Read as `{ type, unsupported: true }`; refused on write                                                                                                                                                                                                                                                   |

## Tasks

### Task 1: Read every effect and fill [R-STYLE-01]

**Files:**

- Modify: `plugin/src/main/node-fields.ts` (`serializePaint`, `serializeEffect`, `serializeStyles`)
- Modify: `server/src/codegen/css.ts` (`solidFill`)
- Modify: `docs/reference/serialized-nodes.md`
- Test: `plugin/src/main/node-fields.test.ts`, `server/src/codegen/codegen.test.ts`

**Interfaces:**

- Produces: `serializeEffects(effects: readonly Effect[]): Raw[]`, exported from `node-fields.ts`, in the
  shape above, hidden effects included. Task 2 uses it for `previousEffects`.
- Produces: fills and strokes of `type` `PATTERN` (`sourceNodeId`, `tileType`, `scalingFactor`, `spacing`,
  `horizontalAlignment`, `verticalAlignment`, `opacity`), `VIDEO` (`scaleMode`, `videoHash`,
  `videoTransform`, `opacity`), `SHADER` (`id`, `properties`, `opacity`), or `{ type, unsupported: true }`.

- [x] **Step 1: Write the failing plugin tests.**

```ts
const glass = {
  type: "GLASS",
  visible: true,
  radius: 6,
  refraction: 0.9,
  depth: 40,
  lightAngle: 45,
  lightIntensity: 0.8,
  dispersion: 0.3,
  boundVariables: {},
};
const { visible, boundVariables, ...glassOut } = glass;
const alias = { type: "VARIABLE_ALIAS", id: "VariableID:1:2" };
const black = { r: 0, g: 0, b: 0, a: 0.4 };
const noise = { type: "NOISE", visible: true, color: black, noiseSize: 2, density: 0.5 };

test.each([
  ["glass", glass, glassOut],
  ["a hidden effect", { ...glass, visible: false }, { ...glassOut, visible: false }],
  [
    "a bound blur",
    {
      type: "LAYER_BLUR",
      blurType: "NORMAL",
      visible: true,
      radius: 8,
      boundVariables: { radius: alias },
    },
    { type: "LAYER_BLUR", radius: 8, boundVariables: { radius: "VariableID:1:2" } },
  ],
  [
    "multitone noise",
    { ...noise, noiseType: "MULTITONE", opacity: 0.5, noiseSizeVector: { x: 2, y: 2 } },
    {
      type: "NOISE",
      noiseType: "MULTITONE",
      color: "#000000",
      colorOpacity: 0.4,
      opacity: 0.5,
      noiseSize: 2,
      density: 0.5,
    },
  ],
  [
    "a kind from the future",
    { type: "HOLOGRAM", visible: true },
    { type: "HOLOGRAM", unsupported: true },
  ],
])("%s is read", (_, effect, out) => {
  expect(serializeEffects([effect as unknown as Effect])).toEqual([out]);
});
```

Add cases for duotone noise, `noiseSizeVector: { x: 2, y: 5 }` kept, texture, a progressive blur, a
shader (its `propertyMetadata` left out) and a drop shadow with `showShadowBehindNode` `true` (left out)
and `false` (kept). Through `serializeStyles`: a pattern, a video, a shader and an unknown fill each
appear in `fills`; a hidden pattern does not; a layer with one plain shadow reads exactly as before.

- [x] **Step 2: Write the failing server test**: a `PATTERN` fill below a `SOLID` one leaves the solid as the
      background, with the variable bound to `fills[1]`; an `IMAGE` below a `SOLID` still gives no background.
- [x] **Step 3: Run them.** Run: `cd plugin && bun test src/main/node-fields.test.ts; cd ../server && bun test src/codegen`.
      Expected: FAIL, `serializeEffects` is not exported, and the solid fill is missing.
- [x] **Step 4: Implement.** `solidFill` skips `PATTERN`, `VIDEO`, `SHADER` and unsupported fills to the
      first other one, and reads the variable at that position. Nothing else in the code output changes here.
- [x] **Step 5: Run them again.** Expected: PASS.
- [x] **Step 6: Document** the effect and fill shapes in `serialized-nodes.md`, under a new `styles.effects`
      and `styles.fills` heading.
- [x] **Step 7: Commit** `fix(plugin): reads list every effect and fill on a layer`.

### Task 2: Write every effect back [R-STYLE-02, R-STYLE-03]

**Files:**

- Modify: `server/src/schema.ts` (`effects`, `checkEffects`, `set_effects`, `create_effect_style`, `update_style`)
- Modify: `server/src/tool-descriptions.ts`
- Modify: `plugin/src/main/appearance/effects.ts`
- Create: `plugin/src/main/appearance/effects.test.ts`
- Test: `server/src/schema.test.ts`, `server/src/rpc.test.ts`, `plugin/src/main/styles/createStyles.test.ts`

**Interfaces:**

- Consumes: `serializeEffects` from Task 1.
- Produces: `buildEffect(effect: EffectInput, index: number): Effect` for every kind; `set_effects` answers
  `{ nodeId, nodeName, applied: { count }, previousEffects, previousStyleId? }`.

- [x] **Step 1: Write the failing round-trip test** in `effects.test.ts`. For one Figma effect of every kind in
      the table, one with `boundVariables.radius` and one hidden:

```ts
expect(buildEffect(serializeEffects([effect])[0] as EffectInput, 0)).toEqual(effect);
```

The fixtures are Figma's own objects without `propertyMetadata`, an empty `boundVariables`, a
`noiseSizeVector` whose sides match, or `showShadowBehindNode: true`. Noise fixtures have no `blendMode`:
Figma refuses it.

- [x] **Step 2: Write the failing reply test**: on a layer holding glass and a shadow with effect style `S:1`,
      writing the shadow alone answers `previousEffects` with both, glass first, and `previousStyleId: "S:1"`;
      a layer with no style has no `previousStyleId`; the reply's `previousEffects` is accepted by
      `set_effects`'s schema.
- [x] **Step 3: Write the failing schema tests.** Each is refused, for all three tools, with a message at
      `effects[i].<field>`: glass without `refraction`; `refraction: 1.2`; `depth: 101`
      (`Figma cuts this to 100`); `noiseSize: 101`; duotone without `secondaryColor`; a progressive blur without
      `endOffset`; an unknown type. Two glass effects are refused with `A layer takes one GLASS effect`, and
      two textures with `A layer takes one TEXTURE effect`. Today's four kinds still pass as they are, and
      an effect with every field survives the follower hop (`rpc.test.ts`).
- [x] **Step 4: Run them.** Run: `cd plugin && bun test src/main/appearance src/main/styles; cd ../server && bun test src/schema.test.ts src/rpc.test.ts`.
      Expected: FAIL.
- [x] **Step 5: Implement.** Keep one flat object in the schema, as now, with the needed fields per type in
      `checkEffects`. Run `checkEffects` for `create_effect_style` and `update_style` too. A `boundVariables`
      id becomes `{ type: "VARIABLE_ALIAS", id }`.
- [x] **Step 6: Rewrite the description.** `set_effects` begins: "Replace a layer's whole effects list:
      shadows, blurs (progressive too), noise, texture, glass and shaders already in the file." Then: "To
      change one effect, read them with get_node, change that entry and send all of them back: an effect you
      leave out is removed. Returns previousEffects, which this tool accepts, to undo it."
- [x] **Step 7: Run both suites.** Run: `cd plugin && bun run typecheck && bun test; cd ../server && bun run build && bun test`.
      Expected: 0 fail.
- [x] **Step 8: Commit** `fix: set_effects takes every effect a read returns`.

### Task 3: Keep and make patterns [R-STYLE-04]

**Files:**

- Modify: `plugin/src/main/code.ts:987` (`create_image` on an existing layer)
- Modify: `plugin/src/main/variables/bindings.ts:268` (fills and strokes)
- Create: `plugin/src/main/appearance/pattern.ts`, `plugin/src/main/appearance/pattern.test.ts`
- Modify: `plugin/src/main/registry.ts`, `plugin/src/main/capabilities.ts`, `server/src/schema.ts`,
  `server/src/tool-descriptions.ts`, `server/src/reads.ts` (its list of editing tools)
- Test: `plugin/src/main/dispatcher.test.ts`, `plugin/src/main/variables/bindings.test.ts`,
  `plugin/src/main/capabilities.test.ts`, `server/src/schema.test.ts`, `server/src/rpc.test.ts`

**Interfaces:**

- Consumes: `snapshotPaints`, `previousPaintFields` from `appearance/fills.ts`; `runBatch`; `targets()`,
  `hasTarget` in `schema.ts`.
- Produces: the tool `set_pattern_fill`, design files only:
  `{ nodeId?, nodeIds?, sourceNodeId, tileType?, scale?, spacing?, horizontalAlign?, verticalAlign?, opacity?, target? }`.

- [x] **Step 1: Write the failing tests for kept patterns.** On a layer whose `fills` setter throws for a
      list with a `PATTERN` and whose `setFillsAsync` takes it, as Figma's do: `create_image` with
      `targetNodeId` leaves `[pattern, image]`, and `bind_variables` on a solid beside a pattern leaves both.
- [x] **Step 2: Write the failing tests for the tool.** Defaults are `tileType` `RECTANGULAR`, `scale` 1,
      `spacing` `{ x: 0, y: 0 }`, both alignments `START`, `opacity` 1, `target` `fill`. They reach Figma as
      `scalingFactor`, `horizontalAlignment` and `verticalAlignment`, through `setFillsAsync` or
      `setStrokesAsync`. The reply has `previousPaints`, and `previousStyleId` when a style was linked. The schema
      refuses `scale` under 0.01 and spacing under -0.5, which Figma would silently change. Refused before any
      write: a source that doesn't exist (`No layer with id "9:9" to repeat. Call find_layers for its id.`),
      and a source that is the
      target or holds it (`A layer can't repeat inside itself.`). A batch reports each failure and keeps going.
- [x] **Step 3: Run them.** Run: `cd plugin && bun test; cd ../server && bun test src/schema.test.ts src/rpc.test.ts`.
      Expected: FAIL.
- [x] **Step 4: Implement**, following the `add-mcp-tool` skill. Its description begins: "Fill or stroke
      layers with a repeating pattern of another layer in the same file, design files only (refused in FigJam,
      Slides and Dev Mode)."
- [x] **Step 5: Run both suites**, as in Task 2, Step 7. Expected: 0 fail.
- [x] **Step 6: Commit** `feat: set_pattern_fill, and patterns survive other fill edits`.

### Task 4: Live check and ship

- [x] **Step 1: Repeat the reproduction** in DS through a follower: a card with glass and a shadow on a striped
      background; `get_node`; `set_effects` with the shadow softened. Expected: Figma still holds `GLASS` and
      `DROP_SHADOW`. Save before and after pictures to the shared previews folder.
- [x] **Step 2: Round-trip live**: one layer per effect kind, written by `set_effects` from its own `get_node`
      reply; compare `node.effects` before and after with `run_script`. Include a bound radius, a hidden
      effect, an effect style, and `previousEffects` sent back.
- [x] **Step 3: Patterns live**: a fill, a stroke, and `create_image` and `bind_variables` on a layer that has one.
- [x] **Step 4: Shader.** This account lists none. Ask the user to add one shader effect from Figma's own to
      a layer in DS, and round-trip it. If that isn't possible, ask for an explicit exception for shaders
      before opening the PR.
- [x] **Step 5: Other editors**: `get_node` on a board and a deck, and `set_pattern_fill` refused in both.
- [x] **Step 6: Record** it in `docs/reference/<date>-newer-styling-live-check.md`, remove the test layers, and
      update the README's row and tool count (103) and the agent guide.
- [ ] **Step 7: `finish-task`** for 0.19.0.

## Acceptance

- The reproduction keeps its glass, as leader and follower.
- For every effect kind, reading and writing back changes nothing in Figma.
- No read leaves out an effect or a visible fill without naming its type.
