---
paths:
  - "plugin/**"
---

# Plugin rules

## Landmarks

- `plugin/src/main/code.ts:665` — `handlers`, one entry per request type; `handleRequest` (`:1430`)
  calls `assertEditorSupports` before any of them runs. Two tests read the
  table's keys from the source, so keep its first and last lines: `server/src/reads.test.ts` parses
  `const handlers`, and `capabilities.test.ts` takes what lies between `const handlers = {` and
  `} satisfies`.
- `plugin/src/main/capabilities.ts:41` — `CAPABILITIES`; `:79` — `assertEditorSupports`, which
  takes the editor as a parameter rather than reading `figma.editorType`, so the gate is
  unit-testable. **The table is keyed by the request type the plugin receives, not the MCP tool
  name** — `generate_diagram` arrives as `render_diagram`, and an entry under the tool name never
  matches; `tool` on an entry sets the name the refusal shows. Tools absent from the table run
  everywhere. `capabilities.test.ts` fails if a tool turns design-only without being
  listed, or if anything but the three prototype reads (`get_prototype_connections`,
  `trace_prototype_flow`, `get_node_prototype`) allows Dev Mode. `get_node_prototype` is not a
  request type: `get_node` checks it only when `includePrototype` is set, so plain `get_node` runs
  everywhere.
- The upstream-synced tools keep their Figma-free logic in modules that take lookups as
  parameters: `prototype.ts` (`PrototypeHost`), `node-properties.ts` (preflight, then apply),
  `layout-actions.ts` and `text-target.ts`. Batches and layout helpers check every input before
  the first write. The simple creators in `code.ts` go through `create`/`creator`: it resolves
  `parentId` before creating and removes the new layer if a later step fails.
- **Figma's grids change more than you set** (all seen live on 2027-01-02, and kept by `layout/fake-grid.ts`).
  Writing `layoutMode = "GRID"` again resets a grid to 2 × 2. Going from a flowing grid to a manual one takes
  every layer out of its cell. Automatic rows delete a row that empties and pull the ones below up. Fewer
  columns clip spans and move layers without a word. Write through `applyGrid` or `place-in-grid.ts`.
- `plugin/src/main/serializer.ts:231` — `serializeNode`, `async` and awaited at four call sites in
  `code.ts`. A `Handler` may return anything, so a forgotten `await` type-checks and ships an
  unresolved promise. Its `figma` lookups live at `:43`; `node-fields.ts`, which reads what needs
  no waiting, never names the global.
  `docs/reference/serialized-nodes.md` documents the emitted shape — update it with the serializer.
- `plugin/src/main/code.ts:1456` — the UI block: window sizing, the `ui-collapsed` and `theme-override` `figma.clientStorage` keys, and the
  `request-ui-state` / `set-ui-collapsed` / `set-theme-override` messages. `figma.showUI` runs
  with `visible: false` and the panel is shown only once both stored values resolve, so anything
  that returns early before `figma.ui.show()` leaves the window invisible. Came from upstream
  `ef0cf04`; leave it alone when editing the handlers above it.

## Constraints

- **Imports are extensionless** (`./serializer`); Vite resolves them.
- **The panel's design source is the Rising sun "Plugin UI screens" page** of the Figma file
  "Figma Design Relay" (light screens, a dark copy beside them, and the dev Theme row in section
  "Theme toggle"); Board 10 is history. The panel bundles its fonts (`src/ui/fonts.css`: Zen Kaku
  Gothic New and M PLUS 1 Code, 400/500, Latin woff2 inlined), so Latin text measures as on the
  board; other scripts fall back to the system font, which runs wider. Fit copy to the live
  panel. "Lost the relay · retrying in 25 s" cut off beside Retry now and became "Relay lost ·
  retry in 25 s". The panel's text and timing rules live in `src/ui/panel-state.ts`, unit-tested;
  `App.tsx` only wires them up.
- **Every panel colour is a Rising sun role** (`--surface-paper`, … in `src/ui/index.css`),
  checked by `styles.test.ts`: no literal colour outside the `:root` blocks except Figma's
  `#0d99ff` focus ring. Light is on `:root`; dark applies on
  `:root.figma-dark:not([data-theme="light"]), :root[data-theme="dark"]`. `figma-dark` comes from
  `showUI`'s `themeColors: true` and changes live; `data-theme` is the dev build's override and
  is never set by a stable build. Don't key anything on Figma's class beyond that selector and
  `src/theme.ts`: Figma rewrites it. **FigJam has no dark UI**, so there the class stays
  `figma-light` whatever Figma's theme preference says; a light panel in a dark-preference FigJam
  is correct (seen live on 2026-10-23), not a bug.
- **Dev-only UI is gated on `VITE_FIGMA_DESIGN_RELAY_SLOT`**, set by `uiDefine` (UI) and
  `mainDefine` (main) in `dev-slot.ts` and absent from a stable build. In the stable UI the
  Theme row and override never render or run. The stable `code.js` still contains the override
  helpers and its message handler: `DEV_BUILD` is `Boolean(import.meta.env.…)`, a value Rollup's
  tree-shaking doesn't fold, and the unminified main bundle keeps those guarded paths. The guards
  keep it from reading, storing or posting an override. Test that behaviour
  (`dispatcher.test.ts`'s and `panel-state.test.ts`'s stable cases), not the bundle text. A dev build opens at 169 px
  instead of 145 for its Theme row (`UI_EXPANDED_HEIGHT` in `code.ts`); change both if the panel's rows
  change.
- **`skipInvisibleInstanceChildren` belongs to the scripts.** Turn it off only around reading that
  doesn't wait, and put it back (`withHiddenLayers`, `find-layers.ts`): a script may run beside a read.
  It can't be lifted for `getNodeByIdAsync`, which reads it after the call has returned (seen live
  2027-01-02); find the layer through its instance instead.
- **A FigJam table lists its cells as `children`, and a cell has no `name`** (seen live 2027-01-02).
  Code that walks layers and reads names must not enter a `TABLE`.
- **The main thread delivers messages to the panel only when it yields.** A walk of resolved
  promises (the serializer) never does, so its `figma.ui.postMessage` calls all arrive with the
  response. Long reads pass `readOptions` (`code.ts`) to `serializeNode`: the reporter in
  `read-progress.ts` pauses the walk at `CHECKPOINTS_PER_NODE` points per node once per 200 ms
  and resumes in batches. A clock check alone can't throttle it: a parent starts all its children
  at once, and parked steps resume together before any has done its work. Panel events
  (`selection-sent`, `diagram-drawn`, `read-progress`) are posted before the response they
  belong to.
- **Type-check stays at zero errors.** `vite build` strips types without checking them, so `build`
  runs `typecheck` first. If `tsc` complains, fix the code, not the tsconfig.
- **`documentAccess: "dynamic-page"`** — synchronous accessors do not work. Use
  `figma.getNodeByIdAsync`, `instance.getMainComponentAsync()`, `figma.getStyleByIdAsync`,
  `figma.variables.getVariableByIdAsync`.
- **New modules must not reference the `figma` global.** Take lookups as parameters; that is the
  only reason they can be unit-tested under Bun. The exception is the folders ported from upstream
  (`appearance/`, `components/`, `variables/`, … behind `registry.ts`): they name `figma` and their
  tests install a fake `globalThis.figma`, so a later sync still merges into the same files.
- **Reading a permission-gated global is what throws.** Without `teamlibrary` in the manifest, the
  property read `figma.teamLibrary` throws before any method runs, so passing it as an argument
  escapes every try/catch in the callee. Pass a getter (`() => figma.teamLibrary`) and read it
  inside `gated` (`library.ts`). Same for `figma.currentUser`.
- **Direct `eval`, never `(0, eval)`.** Figma wraps plugin code in `with (scopeProxy) { … }`; only a
  direct eval inherits that scope and resolves `figma`. Isolated in `src/main/eval-direct.ts`.
- **Scripts are not atomic.** The Plugin API has no rollback, so a `run_script` that throws
  part-way leaves its earlier mutations. Say so in docs; do not paper over it.
- **Tools are gated per editor before they run.** The plugin runs in design files, FigJam and
  Slides. `figma.createPage()` exists only in design files; `createSticky`, `createConnector` and
  `createShapeWithText` only in FigJam. **A new write tool gets a `CAPABILITIES` entry in the same
  commit.**
- **A new FigJam connector is not in a known state.** It takes the line type last picked in the
  user's toolbar, and a `STRAIGHT` one refuses every magnet but `CENTER` and `NONE`; its
  `text.fontName` is `{ family: "", style: "" }` until it has text, and loading that throws. Attach
  through `joinEnds` and load label fonts through `labelFont` (`diagram.ts`). Both passed
  every unit test and failed on the first live board.
- **`editorType` cannot hold both `dev` and `figjam`.** A manifest Figma rejects closes the plugin
  instead of hot-reloading it — it drops off `list_files` and no rebuild revives it; relaunch from
  the Development menu. Phase 6 dropped `dev` (R43). The table still carries Dev Mode rules so `dev`
  can return with one manifest line, but **Dev Mode needs a paid seat this project does not have**:
  verify those rules with `capabilities.test.ts` and budget no manual Dev Mode step. Annotations
  are the exception — `node.annotations = [{ label: "…" }]` in a `run_script` writes one from the
  design editor.
- **No account here can use team library APIs** — they need an Organization or Enterprise plan, and
  no published library is available. Cover library success paths with stubbed `figma.teamLibrary`
  and importers (`src/main/library.test.ts`), check the refusal path live, and budget no live
  team-library step. `docs/guides/libraries.md` lists what is still unverified.
- **`plugin/manifest.json` is the stable manifest; never edit it for a dev build.** In a feature
  worktree the build derives the Dev manifest from it (`dev-slot.ts`: name, id, `main`/`ui` paths,
  and `allowedDomains` narrowed to the slot's port) and writes it to `dist/`. Any other manifest
  change — permissions, `editorType` — reaches both builds.
- **`clone()` of a node on another page lands on the current page,** not beside the original —
  seen live on 2026-10-18. Copy with `duplicateInPlace` (`layout-actions.ts`), as
  `duplicate_nodes` and `duplicate_with_offset` do. Figma refuses new children anywhere inside an
  instance, so both refuse instance layers first (`assertDuplicable`) and remove their
  copies if a later one fails.
- **An unattached `ConnectorEndpoint.position` is a canvas location,** whatever the connector's
  parent. `create_connector` takes free ends relative to the parent and maps them through its
  `absoluteTransform` (`joinEnds`).
- **Each endpoint assignment can reparent a connector** — seen live on 2026-10-18. Once an end
  names a node, Figma moves the connector into the closest container its ends share, and a bare
  `{ position }` counts as the page, so a node end plus a bare free end in a section lands on the
  page. A free end beside a node end is therefore `{ endpointNodeId: parent.id, position }`
  (`joinEnds`), read in the parent's own coordinates — not mapped to the canvas.
  Appending after the ends are set is no fix: the connector keeps its old geometry shifted by the
  move until something lays it out again. `create_connector` checks the final parent and removes a
  connector that landed elsewhere.
- **A new FigJam shape takes the toolbar's last shape,** not `SQUARE`; `create_shape_with_text`
  always sets `shapeType`.
- **Relaunch the plugin after every plugin rebuild** before trusting a live check — see the
  `live-figma-check` skill.
