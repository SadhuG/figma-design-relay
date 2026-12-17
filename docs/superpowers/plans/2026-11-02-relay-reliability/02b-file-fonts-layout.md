# Phase 2b: File key, fonts, layout check

[← Overview](00-overview.md) · Previous: [← 2a Screenshots that fit](02a-screenshots.md) · Next:
[3a Job store →](03a-job-store.md)

## What changes for you

- Close the plugin, restart Figma, come back tomorrow: the file has the same key, so an agent's
  saved notes and commands still point at it.
- Duplicate a Figma file and open both: each gets its own key, and edits never land in the wrong
  one.
- An agent can say which fonts it needs before a script starts. If one is missing it hears which
  styles that family does have, before anything is half-built.
- "Did that work?" no longer needs a screenshot. `check_layout` lists overflowing text, overlaps,
  clipped layers, missing fonts and empty frames.

## Goal and scope

The rest of release 0.13.0, on the same branch as 2a, then the live check and ship.

- **In:** R-FILE-04, R-SCRIPT-03, R-CANVAS-03, R-VIS-03.
- **Out:** paged reads and plan limits (4b).

## Requirements

From the [spec](../../specs/2026-11-02-relay-reliability-requirements.md):

- **R-FILE-04** A relay id stored in the document becomes the key; duplicates are told apart;
  read-only files fall back to a session key, marked in `list_files`.
- **R-SCRIPT-03** `run_script.fonts` (at most 50) loaded in parallel first; a failure stops the
  script before any edit unless `fontsOptional: true`, and names available styles.
- **R-CANVAS-03** The font list is loaded once per connection; `list_fonts` filters by family and
  refreshes on request.
- **R-VIS-03** `check_layout` findings with node id, name, kind and a line of explanation; at most
  200; 5,000 nodes in under 10 s; changes nothing.

## Dependencies

2a on the branch. Release 1's `withHint` (the unloaded-font hint now points at `fonts`).

## Implementation notes

- **Plugin:** `plugin/src/main/file-identity.ts`, `plugin/src/main/fonts.ts`,
  `plugin/src/main/layout-check.ts` (new), `plugin/src/main/code.ts`, `plugin/src/ui/App.tsx`.
- **Server:** `server/src/bridge.ts`, `server/src/schema.ts`, `server/src/tools.ts`.
- **Docs:** `README.md` tool rows, `.claude/CLAUDE.md` tool count (65 → 67).
- Spec approach, recorded in the overview: a second window or duplicate takes a per-session key
  `<key>-w<4 random>` and writes nothing into the document (the permanent re-key was dropped:
  two windows share one document). The newcomer takes it before it is listed, so no agent ever
  holds the key it loses. The socket carries `durable=0` and `keyReason=duplicate|readonly`.
- `check_layout` works on a plain snapshot (`CheckNode`) built by a walker in `code.ts`, so the
  rules are pure functions tested without Figma.

## Tasks

### Task 1: A lasting file key [R-FILE-04]

**Files:**

- Create: `plugin/src/main/file-identity.ts`, `plugin/src/main/file-identity.test.ts`
- Modify: `plugin/src/main/code.ts` (`getFileKey`; the status payload gains `session`),
  `plugin/src/ui/App.tsx` (send `session`; handle `relay-rekey`), `server/src/bridge.ts`,
  `server/src/bridge.test.ts`, `server/src/tools.ts` (`list_files` marks non-durable keys)

**Interfaces:**

- Produces (plugin): `export const FILE_ID_KEY = "relayFileId"` and
  `export function resolveFileKey(deps: { figmaFileKey: () => string | undefined; readStored: () => string; writeStored: (id: string) => void; newId: () => string }): { fileKey: string; durable: boolean }`.
  Order: `figma.fileKey`, then the stored id, then a new id that is written. A throwing write
  gives a session key with `durable: false`. `newId` returns `relay-<base36 time>-<8 random>`.
- Produces (server): `export function connectionDecision(existing: { session: string; isAlive: boolean } | undefined, session: string): "accept" | "replace" | "rekey"`.
  On `rekey` the bridge sends `{ type: "relay-rekey" }` and closes; the plugin takes a session key
  (`<key>-w<4 random>`, nothing written) and reconnects.

- [ ] **Step 1: Write the failing tests:**
  - Plugin: `uses figma.fileKey when present`; `reuses a stored id`;
    `stores a new id on first connect`; `read-only file falls back to a session key`.
  - Server: `connectionDecision accepts a new key`; `replaces the same session`;
    `rekeys a live duplicate` (review focus 4); `replaces a dead duplicate`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `(cd plugin && bun test src/main/file-identity.test.ts)`, then
    `(cd server && bun test src/bridge.test.ts)`
  - Expected: FAIL in both, the new exports are missing.
- [ ] **Step 3: Implement** both sides and the `relay-rekey` round trip.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `(cd plugin && bun test && bun run typecheck)`, then `(cd server && bun test)`
  - Expected: PASS; zero type errors.
- [ ] **Step 5: Commit** `feat: file keys survive plugin and Figma restarts`.

### Task 2: Font catalogue, `list_fonts`, `fonts` on `run_script` [R-SCRIPT-03, R-CANVAS-03]

**Files:**

- Create: `plugin/src/main/fonts.ts`, `plugin/src/main/fonts.test.ts`
- Modify: `server/src/schema.ts` (`run_script.fonts`, `run_script.fontsOptional`; new
  `list_fonts`), `server/src/tools.ts`, `plugin/src/main/code.ts`, `README.md`,
  `.claude/CLAUDE.md` (tool count 66)

**Interfaces:**

- Produces: `export class FontCatalogue { constructor(list: () => Promise<Font[]>); has(font: FontName): Promise<boolean>; styles(family: string): Promise<string[]>; families(filter?: string): Promise<Array<{ family: string; styles: string[] }>>; refresh(): void }`
  and `export async function preloadFonts(fonts: FontName[], deps: { load: (f: FontName) => Promise<void>; catalogue: FontCatalogue }): Promise<Array<{ font: FontName; error: string; available: string[] }>>`.
- Schema: `fonts: z.array(z.object({ family: z.string().min(1), style: z.string().min(1) })).max(50).optional()`.
  `list_fonts` input `{ family?: string; refresh?: boolean; fileKey?: string }`, at most 500
  families. `CAPABILITIES`: runs in every editor.

- [ ] **Step 1: Write the failing tests:**
  - `catalogue lists once until refresh` (the `list` spy is called once for two queries).
  - `styles of a family`.
  - `preload loads in parallel and reports a missing style with the family's available styles`.
  - Schema: `fonts capped at 50`.
  - `failed font stops the script unless fontsOptional` (the script body never runs).
- [ ] **Step 2: Run them and see them fail.**
  - Run: `(cd plugin && bun test src/main/fonts.test.ts)`, then
    `(cd server && bun test src/schema.test.ts)`
  - Expected: FAIL, module and schema fields missing.
- [ ] **Step 3: Implement**, wiring `list_fonts` through every place in `add-mcp-tool`.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `(cd plugin && bun test && bun run typecheck)`, then
    `(cd server && bun test && bun run build)`
  - Expected: PASS everywhere.
- [ ] **Step 5: Commit** `feat: font preload and list_fonts`.

### Task 3: `check_layout` [R-VIS-03]

**Files:**

- Create: `plugin/src/main/layout-check.ts`, `plugin/src/main/layout-check.test.ts`
- Modify: `server/src/schema.ts`, `server/src/tools.ts`, `plugin/src/main/code.ts` (snapshot
  walker, at most 5,000 nodes, yielding with `read-progress`' batching), `README.md`,
  `.claude/CLAUDE.md` (tool count 67)

**Interfaces:**

- Produces: `export type FindingKind = "text-overflow" | "overlap" | "outside-clip" | "missing-font" | "mixed-font" | "empty-frame" | "zero-size" | "hidden-exported" | "hardcoded-color"`,
  `export interface Finding { nodeId: string; name: string; kind: FindingKind; message: string }`,
  `export interface CheckNode` (`id`, `name`, `type`, `visible`, `box`, `renderBox?`,
  `clipsContent?`, `layoutMode?`, `textAutoResize?`, `exportSettings?`, `fontNames?`, `fills?`,
  `boundFill?`, `children`) and
  `export function checkLayout(root: CheckNode, opts?: { maxFindings?: number; deep?: boolean; missingFonts?: Set<string>; overlapThreshold?: number; colorVariables?: Map<string, string> }): { findings: Finding[]; total: number; truncated: boolean }`.
- Rules: `maxFindings` defaults to 200. Text overflow follows `textAutoResize`: `WIDTH_AND_HEIGHT` is
  skipped, `HEIGHT` is judged horizontally only, `NONE` and `TRUNCATE` on both axes, with 1 px of
  slack (vertical slack also allows glyph overhang up to 25% of the largest font size). A finding
  for an auto-resize mismatch (text that would fit if its mode changed) is deferred. Below an
  `INSTANCE` only the text and font rules run, and an empty frame in an auto-layout parent is a
  spacer, not "empty". Overlap counts only among siblings in
  a frame with `layoutMode === "NONE"`, above an area share of `overlapThreshold` (0.1).
  Hard-coded colours only with `deep: true`, and only where a local colour variable, or a local
  paint style's solid colour, has the same value (the finding names it).

- [ ] **Step 1: Write the failing tests:** one fixture per kind, plus
      `clean frame has no findings`, `caps at maxFindings and reports total`,
      `auto-layout siblings never overlap-flag`, `hardcoded colour only with deep`, and
      `5,000-node tree checks in under 1 s`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `(cd plugin && bun test src/main/layout-check.test.ts)`
  - Expected: FAIL, module not found.
- [ ] **Step 3: Implement** the rules, the walker and the tool wiring (`add-mcp-tool`).
- [ ] **Step 4: Run them and see them pass.**
  - Run: `(cd plugin && bun test && bun run typecheck)`, then `(cd server && bun test)`
  - Expected: PASS everywhere.
- [ ] **Step 5: Commit** `feat: check_layout`.

### Task 4: Live check and ship release 2

- [ ] **Step 1: Run `live-figma-check`** and record each case in `live-check.md`:
  - A 1440×9000 frame returns readable tiles; no reply exceeds the call budget.
  - A 1440×25000 frame reaches the 40 MP cap: confirm the real export matches the plan and
    nothing is cropped.
  - A wide FigJam board returns grid tiles.
  - Reconnect, then restart Figma: the key is unchanged. Duplicate the file: both connect with
    distinct keys.
  - A 200-text-node script with `fonts` passed runs with no in-script font loading; a second
    `list_fonts` answers in under 100 ms.
  - `check_layout` on a wireframe with planted issues finds each one and nothing else, on 5,000
    nodes in under 10 s.
  - One follower call for each new path.
  - The plugin-data write: press Ctrl+Z right after launch and record what it undoes; whether the
    id write is its own undo step; whether it marks the file as edited; and the same in FigJam,
    Slides, Dev Mode and a view-only file.
  - Two windows of one file: the second takes a `-w…` session key, writes nothing, and
    `list_files` marks it as a second window.
  - A duplicate opened during a long call: the first window's call finishes and nothing mixes.
  - A quick relaunch within 2 s: the key is kept, and record what the panel shows meanwhile.
  - Leader hand-off with an original and a duplicate connected: both reconnect, the original
    keeps its key.
  - Code Connect: a mapping shows under a `relay-…` key, and `figmaFileKey` is asked for.
  - The wrong-file guard: an unknown `relay-…` key is refused with the connected files listed,
    while a figma.com-style key or a name still routes.
  - Text overflow across line heights (90%, 100%, 150%), italics, `TRUNCATE` and each
    `textAutoResize` mode: no false flags, and a real spill is found.
  - A library-heavy frame (many instances): only text and font rules fire inside instances.
  - `deep` in FigJam, Slides and Dev Mode, and in a file with no variables or paint styles.
  - A page over 20,000 nodes: `check_layout` stops at 5,000 with `stoppedAt`, and progress starts
    without a long count first.
  - The stable 0.12.x plugin against the new server: an unknown tool says to relaunch the plugin,
    and `list_files` shows its version.
  - Fonts edge cases: a family in the wrong case, a missing style, a font that fails to load, and
    `fontsOptional`.
  - Follower calls for every new path (`list_fonts`, `check_layout`, `run_script` with `fonts`,
    a refused `relay-…` key).
- [ ] **Step 2: Run `finish-task`.** Bump to 0.13.0 and land it as in release 1. Mark 2a and 2b
      done in the overview.

## Acceptance checks

- `bun test` passes in `server/` and `plugin/`; typecheck zero errors; CLAUDE.md says 67 tools.
- `live-check.md` records every case in Task 4 as passed, with the tested commit.
- The release-2 PR is merged into `dev` after its review rounds.
