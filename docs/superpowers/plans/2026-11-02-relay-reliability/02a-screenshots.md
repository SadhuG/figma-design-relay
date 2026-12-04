# Phase 2a: Screenshots that fit

[← Overview](00-overview.md) · Previous: [← 1c Built-in image and data tools](01c-native-image-data.md)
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
- **Out:** paged reads (4b); image downscale on upload (4a); the panel image toolkit itself (1c).

## Requirements

From the [spec](../../specs/2026-11-02-relay-reliability-requirements.md):

- **R-VIS-01** Image blocks plus a metadata line; each image within 2,000 px and 1.5 MB with the
  scale reported; frames taller than 3× their width tiled in reading order (`tile 2 of 5`); past
  5 images or 6 MB per call, files saved with paths and one preview; SVG and PDF unchanged;
  `raw: true` keeps today's shape.

## Dependencies

1c on the branch: the server's `imageRunner` and its `tiles` operation
(`server/src/image-runner.ts`), `readImageSize` and `MAX_SOURCE_PIXELS` (40 million,
`server/src/image-source.ts`). Release 1 is below it on the branch stack.

## Implementation notes

- **Plugin:** `plugin/src/main/screenshot-budget.ts` (new), `plugin/src/main/code.ts`.
- **Server:** `server/src/screenshot-result.ts` (new), `server/src/schema.ts`,
  `server/src/tools.ts`. Tile cutting uses 1c's `imageRunner`.
- The plugin decides scale and tiles because only it knows the node's size before exporting. It
  exports a tall frame once, and the server cuts the tiles. Figma can't export part of a node.
- **Memory limit for tiles.** 1c's runner decodes the whole export in one helper step, and its
  measured limit is 40 million pixels (2.3 GB at the worst step). So a tiled export stays within
  40 million pixels: the plugin lowers the scale to fit, and refuses a frame that would need less
  than half size. At 2,000 px wide that is up to 20,000 px of page, ten tiles.
- **Time.** The `tiles` operation is one decode step and one encode step for all tiles, plus two
  steps for each tile still over 1.5 MB. Every step forks a helper (about 1–1.5 s each), and the
  whole call shares the runner's 150 s limit, including any wait behind another image call.
- The server's saved-file fallback reuses `save_screenshots`' writer and `isInsideWorkspace`.

## Tasks

### Task 0: Worktree and the image budget spike [R-VIS-01]

- [ ] **Step 1: Continue in 1c's worktree.** Release 2's branch `feat/relay-daily-friction` and
      its dev slot `daily-friction` were set up in 1c Task 0; work there.
- [ ] **Step 2: Find the image size agents accept (spec open question 3).** This needs real
      Figma, so it runs as the first case of release 2's live check (2b's last task): return a
      2,000 px and a 3,000 px PNG image block to Claude Code and to Codex, and record which
      display.
  - Expected: 2,000 px displays in both. If it does not, lower both budgets to the largest size
    that did: the plugin's `DEFAULT_BUDGET.maxSidePx` (`plugin/src/main/screenshot-budget.ts`)
    and the server's `IMAGE_SIDE_BUDGET` (`server/src/screenshot-result.ts`), which must agree.
    Then re-run Task 1's tests.

### Task 1: Screenshot budget [R-VIS-01]

**Files:**

- Create: `plugin/src/main/screenshot-budget.ts`, `plugin/src/main/screenshot-budget.test.ts`

**Interfaces:**

- Produces: `export interface ImageBudget { maxSidePx: number; maxBytes: number }`,
  `export const DEFAULT_BUDGET: ImageBudget = { maxSidePx: 2000, maxBytes: 1_500_000 }`,
  `export interface TileRect { x: number; y: number; width: number; height: number }` (export
  pixels; the same shape as the server's `CropRect`), `export function fitScale(width: number, height: number, requested: number, budget: ImageBudget): number`
  and `export function planTiles(width: number, height: number, requested: number, budget: ImageBudget): { scale: number; tiles: TileRect[] }`.
- Produces: `export const MAX_TILED_PIXELS = 40_000_000` (the server's `MAX_SOURCE_PIXELS`) and
  `export const MIN_TILED_SCALE = 0.5`.
- Rule (tiled exports never go above scale 1, R9):
  - When `height > 3 * width`, scale =
    `min(requested, 1, maxSidePx / width, sqrt(MAX_TILED_PIXELS / (width * height)))` and tiles are
    full-width bands `maxSidePx` pixels tall, the last one shorter.
  - Otherwise, when `maxSidePx / max(width, height) < 0.5` (a single image would drop under half
    size, R10), scale = `min(requested, 0.5, sqrt(MAX_TILED_PIXELS / (width * height)))` and tiles
    are a row-major grid of cells at most `maxSidePx` on each side.
  - In both, if the 40 MP cap alone forces the scale below `MIN_TILED_SCALE`, `planTiles` throws
    `This frame is <w>×<h>. Even at half size it is over 40 million pixels, too large to cut into tiles. Screenshot a child frame or section instead.`
    (the plugin names the node instead of "This frame").
  - Otherwise one tile at `fitScale` = `min(requested, maxSidePx / max(width, height))`.
  - The per-call budget on the server counts raw image bytes (6,000,000), like the per-image one.

- [ ] **Step 1: Write the failing tests:**
  - `small frame keeps the requested scale` (400×300 at 2 → 2).
  - `1440×900 at 2 drops to 2000/1440`.
  - `1440×9000 at 2 tiles at scale 1 into five bands covering every pixel once`.
  - `tiles are in reading order` (each `y` greater than the last).
  - `1440×30000 at 2 lowers the scale so the export stays within 40 million pixels`.
  - `1440×120000 is refused with the child-frame step`.
  - `20000×2000 board tiles as a grid at 0.5`.
  - `grid tiles cover every pixel once in reading order`.
  - `a 1440×900 frame stays one image`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd plugin && bun test src/main/screenshot-budget.test.ts`
  - Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `fitScale` and `planTiles`.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `cd plugin && bun test src/main/screenshot-budget.test.ts`
  - Expected: PASS.
- [ ] **Step 5: Commit** `feat(plugin): screenshot size budget`.

### Task 2: Fitted exports and tile plans [R-VIS-01]

**Files:**

- Modify: `plugin/src/main/screenshot-budget.ts`, `plugin/src/main/screenshot-budget.test.ts`,
  `plugin/src/main/code.ts` (`get_screenshot` case)

**Interfaces:**

- Consumes: `planTiles`, `DEFAULT_BUDGET`, `TileRect` (Task 1).
- Produces: `export async function exportWithinBudget(exportAt: (scale: number) => Promise<Uint8Array>, scale: number, budget: ImageBudget): Promise<{ bytes: Uint8Array; scaleUsed: number }>`.
  It exports once at `scale`; if the bytes are over `maxBytes`, it exports once more at
  `scale * sqrt(maxBytes / bytes) * 0.9` and returns that, even if it is still over. The plugin
  stops there; the server is what keeps the limit. It checks every image's real bytes and pixels
  (`screenshot-result.ts`), so an image still over the per-image budget is never returned inline:
  the call's images are saved as files and the reply carries their paths plus one preview, shrunk
  to fit (up to three tries), or no preview when it cannot be brought under the budget.
- Produces: `export const MAX_TILED_EXPORT_BYTES = 60_000_000`, so a tall export plus base64 stays
  under the relay socket's 100 MB message limit.

- [ ] **Step 1: Write the failing tests** in `screenshot-budget.test.ts`:
  - `under budget exports once`: a fake `exportAt` records one call at the requested scale.
  - `over budget re-exports once at the reduced scale`: a fake returning 3,000,000 bytes, then
    1,000,000 bytes, at 1.5 MB records two calls; the second scale is
    `scale * sqrt(1.5 / 3) * 0.9`.
  - `never exports a third time`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd plugin && bun test src/main/screenshot-budget.test.ts`
  - Expected: FAIL, `exportWithinBudget` is not exported.
- [ ] **Step 3: Implement** `exportWithinBudget` and the `get_screenshot` flow.
  - One tile: export through `exportWithinBudget` at the planned scale.
  - Several tiles: export once at the planned scale and send it with its `tiles` plan; the server
    cuts them (Task 3). A tall export over `MAX_TILED_EXPORT_BYTES` is refused with
    `This frame exports to <n> MB, too large to send. Screenshot a child frame, or pass a smaller scale.`
  - Each export gains `scaleUsed`, `width`, `height`, and `tiles` when tiled. `base64` stays.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `cd plugin && bun test && bun run build`
  - Expected: PASS; the build succeeds.
- [ ] **Step 5: Commit** `feat(plugin): fitted screenshots and tile plans`.

### Task 3: Screenshots as image blocks [R-VIS-01]

**Files:**

- Create: `server/src/screenshot-result.ts`, `server/src/screenshot-result.test.ts`
- Modify: `server/src/schema.ts` (`get_screenshot.raw?: boolean`), `server/src/tools.ts`
  (`get_screenshot` handler)

**Interfaces:**

- Consumes: the plugin's `{ exports: Array<{ nodeId; nodeName; format; base64; scaleUsed?; width?; height?; tiles? }> }`
  (Task 2), named `ScreenshotData` here; `imageBlock`, `textBlock` (`content.ts`); 1c's
  `imageRunner.run(bytes, { kind: "tiles", tiles, maxBytes: IMAGE_BYTES_BUDGET })`.
- Produces: `export const CALL_BUDGET = { images: 5, bytes: 6_000_000 }`,
  `export const IMAGE_BYTES_BUDGET = 1_500_000` (matches the plugin's `DEFAULT_BUDGET.maxBytes`) and
  `export async function screenshotResult(data: ScreenshotData, opts: { raw: boolean; dir: string; write: (path: string, bytes: Uint8Array) => Promise<void>; cutTiles: (png: Uint8Array, tiles: TileRect[]) => Promise<Array<{ bytes: Uint8Array; width: number; height: number }>> }): Promise<ToolResult>`.
  The handler passes `cutTiles` backed by `imageRunner`; tests pass a fake.
- Before calling `cutTiles`, the handler reads the PNG header with `readImageSize` and refuses an
  export over `MAX_SOURCE_PIXELS` without starting a helper (an older plugin, or a plan that
  slipped past Task 1's check), with the same child-frame step.
- A runner failure (time limit, helper stopped) returns the runner's message and the export's
  size, never the uncut PNG: an uncut tall image is the reply that is too large.

- [ ] **Step 1: Write the failing tests:**
  - `PNG becomes an image block plus a metadata line` (id, name, size, scale).
  - `a tiled export is cut in reading order and labelled "tile 2 of 5"`.
  - `a tiled export over 40 million pixels is refused before cutTiles runs`.
  - `a cutTiles failure returns its message, not the uncut image`.
  - `raw: true sends a tiled export uncut`.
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
