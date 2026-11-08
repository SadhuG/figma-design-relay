# Phase 2a: Screenshots that fit

[← Overview](00-overview.md) · Previous: [← 1b Files, versions, guide](01b-files-versions-guide.md)
· Next: [2b File key, fonts, layout check →](02b-file-fonts-layout.md)

## What changes for you

- Ask an agent to look at a 9,000 px homepage and it sees it, split into readable tiles from top
  to bottom, instead of failing with "reply too large".
- Screenshots arrive as real images the agent can see, not as long text it has to decode.
- When a call asks for more than fits, the files are saved in your project folder and the agent
  gets their paths plus one small preview.

## Goal and scope

Every screenshot reply fits the agent's limits. First half of release 0.13.0 (branch
`feat/relay-daily-friction`).

- **In:** R-VIS-01.
- **Out:** paged reads (4b); image downscale on upload (4a reuses Task 2's helper).

## Requirements

From the [spec](../../specs/2026-11-02-relay-reliability-requirements.md):

- **R-VIS-01** Image blocks plus a metadata line; each image within 2,000 px and 1.5 MB with the
  scale reported; frames taller than 3× their width tiled in reading order (`tile 2 of 5`); past
  5 images or 6 MB per call, files saved with paths and one preview; SVG and PDF unchanged;
  `raw: true` keeps today's shape.

## Dependencies

Release 1 merged into `dev` (the branch starts from it).

## Implementation notes

- **Plugin:** `plugin/src/main/screenshot-budget.ts`, `plugin/src/main/ui-tasks.ts` (new),
  `plugin/src/ui/image-tasks.ts` (new), `plugin/src/ui/App.tsx`, `plugin/src/main/code.ts`.
- **Server:** `server/src/screenshot-result.ts` (new), `server/src/schema.ts`,
  `server/src/tools.ts`.
- The plugin decides scale and tiles because only it knows the node's size before exporting. The
  panel's canvas crops the tiles, so neither side needs an image library.
- The server's saved-file fallback reuses `save_screenshots`' writer and `isInsideWorkspace`.

## Tasks

### Task 0: Worktree and the image budget spike [R-VIS-01]

- [ ] **Step 1: Claim the worktree.** Run `start-feature` with name `daily-friction` and branch
      `feat/relay-daily-friction`.
- [ ] **Step 2: Find the image size agents accept (spec open question 3).** Through the Dev
      relay, return a 2,000 px and a 3,000 px PNG image block to Claude Code and to Codex. Record
      which display in `live-check.md`.
  - Expected: 2,000 px displays in both. If it does not, lower `DEFAULT_BUDGET.maxSidePx` in
    Task 1 to the largest size that did.

### Task 1: Screenshot budget [R-VIS-01]

**Files:**

- Create: `plugin/src/main/screenshot-budget.ts`, `plugin/src/main/screenshot-budget.test.ts`

**Interfaces:**

- Produces: `export interface ImageBudget { maxSidePx: number; maxBytes: number }`,
  `export const DEFAULT_BUDGET: ImageBudget = { maxSidePx: 2000, maxBytes: 1_500_000 }`,
  `export interface TileRect { x: number; y: number; width: number; height: number }` (export
  pixels), `export function fitScale(width: number, height: number, requested: number, budget: ImageBudget): number`
  and `export function planTiles(width: number, height: number, requested: number, budget: ImageBudget): { scale: number; tiles: TileRect[] }`.
- Rule: when `height > 3 * width`, scale = `min(requested, maxSidePx / width)` and tiles are
  full-width bands `maxSidePx` pixels tall, the last one shorter. Otherwise one tile at
  `fitScale` = `min(requested, maxSidePx / max(width, height))`.

- [ ] **Step 1: Write the failing tests:**
  - `small frame keeps the requested scale` (400×300 at 2 → 2).
  - `1440×900 at 2 drops to 2000/1440`.
  - `1440×9000 at 2 tiles into ceil(9000 * s / 2000) bands covering every pixel once`.
  - `tiles are in reading order` (each `y` greater than the last).
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd plugin && bun test src/main/screenshot-budget.test.ts`
  - Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `fitScale` and `planTiles`.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `cd plugin && bun test src/main/screenshot-budget.test.ts`
  - Expected: PASS.
- [ ] **Step 5: Commit** `feat(plugin): screenshot size budget`.

### Task 2: Panel tasks and tile cropping [R-VIS-01]

**Files:**

- Create: `plugin/src/main/ui-tasks.ts`, `plugin/src/main/ui-tasks.test.ts`,
  `plugin/src/ui/image-tasks.ts`
- Modify: `plugin/src/ui/App.tsx` (handle `ui-task`), `plugin/src/main/code.ts` (`get_screenshot`
  case; `onmessage` routes `ui-task-result` to `settleUiTask`)

**Interfaces:**

- Consumes: `planTiles`, `DEFAULT_BUDGET`, `TileRect` (Task 1).
- Produces: `export function requestUiTask<T>(kind: "crop-tiles" | "resize-image", payload: unknown, post: (msg: unknown) => void, timeoutMs?: number): Promise<T>`
  (default 30,000 ms) and
  `export function settleUiTask(msg: { type: "ui-task-result"; taskId: string; result?: unknown; error?: string }): boolean`.
  Panel side: `cropTiles(png: Uint8Array, tiles: TileRect[]): Promise<Uint8Array[]>` and
  `resizeImage(bytes: Uint8Array, maxSidePx: number): Promise<{ bytes: Uint8Array; width: number; height: number }>`
  (canvas and `createImageBitmap`, PNG out).

- [ ] **Step 1: Write the failing tests** in `ui-tasks.test.ts`:
  - `resolves on its result`; `rejects on error`; `rejects after the timeout`;
    `ignores an unknown task id` (returns false).
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd plugin && bun test src/main/ui-tasks.test.ts`
  - Expected: FAIL, module not found.
- [ ] **Step 3: Implement** the helper, the panel handlers and the `get_screenshot` flow: export
      once at the planned scale; if still over `maxBytes`, export once more at
      `scale * sqrt(maxBytes / bytes) * 0.9`; when there are several tiles, crop through
      `requestUiTask("crop-tiles")`. Each export gains `scaleUsed`, `width`, `height`, and
      `tile: { index, count }` when tiled. `base64` stays.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `cd plugin && bun test && bun run build`
  - Expected: PASS; the build succeeds.
- [ ] **Step 5: Commit** `feat(plugin): fitted and tiled screenshots`.

### Task 3: Screenshots as image blocks [R-VIS-01]

**Files:**

- Create: `server/src/screenshot-result.ts`, `server/src/screenshot-result.test.ts`
- Modify: `server/src/schema.ts` (`get_screenshot.raw?: boolean`), `server/src/tools.ts`
  (`get_screenshot` handler)

**Interfaces:**

- Consumes: the plugin's `{ exports: Array<{ nodeId; nodeName; format; base64; scaleUsed?; width?; height?; tile? }> }`
  (Task 2), named `ScreenshotData` here; `imageBlock`, `textBlock` (`content.ts`).
- Produces: `export const CALL_BUDGET = { images: 5, bytes: 6_000_000 }` and
  `export async function screenshotResult(data: ScreenshotData, opts: { raw: boolean; dir: string; write: (path: string, bytes: Uint8Array) => Promise<void> }): Promise<ToolResult>`.

- [ ] **Step 1: Write the failing tests:**
  - `PNG becomes an image block plus a metadata line` (id, name, size, scale).
  - `tile label reads "tile 2 of 5"`.
  - `SVG stays text`.
  - `raw: true returns today's JSON text` (byte-equal to the current output).
  - `over the call budget, files are written inside the working directory and one preview is returned`
    (a `mkdtemp` directory; every path passes `isInsideWorkspace`).
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd server && bun test src/screenshot-result.test.ts`
  - Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `screenshotResult` and call it from the `get_screenshot` handler.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `cd server && bun test && bun run build`
  - Expected: PASS; no type errors.
- [ ] **Step 5: Commit** `feat(server): get_screenshot returns images that fit`.

## Acceptance checks

- `bun test` passes in `server/` and `plugin/`; typecheck zero errors.
- The live checks for R-VIS-01 run in 2b's last task.
