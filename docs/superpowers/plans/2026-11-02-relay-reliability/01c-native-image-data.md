# Phase 1c: Built-in image and data tools

[← Overview](00-overview.md) · Previous: [← 1b Files, versions, guide](01b-files-versions-guide.md)
· Next: [2a Screenshots that fit →](02a-screenshots.md)

## What changes for you

- An agent can check, shrink, crop or convert a picture (say a 6,000 px photo down to 2,000 px
  WebP) with one relay call. Nobody has to install ImageMagick, on your PC or anyone else's.
- An agent can ask a big read for only the parts it needs, such as each layer's `id`, `name` and
  `type`, and get a reply a fraction of the size. That means fewer "reply too large" failures and
  less of the agent's memory spent reading. This covers what agents used jq for.
- The image toolkit built here is the one 2a uses to cut tall screenshots into tiles and 4a uses
  to shrink oversized uploads, so it is built once.

## Goal and scope

Image processing in the plugin panel, plus a field filter on JSON reads. Added on 2026-11-08 at
the user's request, after the 0.12.0 work. It runs on release 2's branch
(`feat/relay-daily-friction`), before 2a, and ships in 0.13.0.

- **In:** N-01, N-02, N-03 below.
- **Out:**
  - Formats a browser canvas cannot decode (HEIC, TIFF, PSD, RAW), colour profiles and CMYK.
  - Filters and effects.
  - Images over 100 million pixels. The panel would need about 400 MB per copy, and a crash
    drops the file's connection, so those need a real image library.
  - A jq language: `fields` is a list of key names, nothing more.
  - Paged reads (4b).

## Requirements

These were added after the [spec](../../specs/2026-11-02-relay-reliability-requirements.md)
was written and are not in it. The spec's cross-cutting rules (R-X-01 result shapes, R-X-05 next
steps) still apply.

- **N-01** One main↔panel request helper and a panel image toolkit: read size and format,
  resize, crop, crop into tiles, and convert between PNG, JPEG and WebP. It uses the panel's
  canvas, with no new dependency.
- **N-02** A `process_image` tool:
  - **Sources:** a workspace file or base64 up to 64 MB, or a URL up to 32 MB (fetched
    DNS-pinned, `create_image`'s limit).
  - **Source pixels:** at most 32,767 px on a side and 100 million pixels, checked from the
    file's header before anything is sent to the panel.
  - **Work:** info, resize, crop and convert.
  - **Result:** up to 16,384 px on a side, 100 million pixels and 64 MB.
  - **Over a limit:** refused with the image's size, the limit and a next step.
  - **Output:** an image block, or a file inside the working directory.
  - It changes nothing in the Figma document.
- **N-03** An opt-in `fields` list on the JSON read tools keeps only those keys on every object,
  at every depth, plus `children`. Without `fields`, the reply is unchanged.

## Dependencies

1b on the branch: the capability guard test (`plugin/src/main/capabilities.guard.test.ts`) and
`appendNotice`.

## Implementation notes

- **Plugin:**
  - `plugin/src/main/ui-tasks.ts` (new), `plugin/src/ui/image-math.ts` (new),
    `plugin/src/ui/image-tasks.ts` (new).
  - `plugin/src/ui/App.tsx` handles `ui-task` messages.
  - `plugin/src/main/code.ts` routes `ui-task-result` and gets the `process_image` case.
- **Server:**
  - `server/src/fields.ts`, `server/src/image-source.ts` and `server/src/image-size.ts` (all new).
    `image-size.ts` is the header reader that 4a reuses for upload downscaling.
  - `server/src/schema.ts`, `server/src/tools.ts`.
- **Why the limits:** decoded images take 4 bytes a pixel, and a resize holds the source and the
  result at once. 100 million pixels is about 400 MB per copy. 16,384 px per side covers A1 print
  at 300 dpi, 8K and big posters. 64 MB in keeps a request under the relay socket's 100 MB message
  limit after base64 (64 MB → about 85 MB).
- **Docs:** `README.md` tool row, `.claude/CLAUDE.md` tool count (64 → 65), the agent guide.
- **Why the panel does the image work:** it is a browser page, so `createImageBitmap` and
  `OffscreenCanvas` decode, scale and encode with no library. The plugin's main thread has no
  canvas, and the server has no image codec without a new dependency.
- **Moving bytes:** the server sends bytes as base64 in the request, and the panel answers the
  same way.
- **Read-only:** `process_image` is a read, so it gets no `CAPABILITIES` entry and runs in every
  editor. It must be added to the guard test's read-only list.

## Tasks

### Task 0: Claim the dev slot [N-01]

- [ ] **Step 1: Set up the worktree this thread runs in.** Run `bun install`, then
      `(cd server && bun install)` and `(cd plugin && bun install)`. Check out `bun.lock` if it
      changed without a dependency change. Then run `bun scripts/dev-slot.mjs daily-friction`.
  - Expected: "Claimed slot daily-friction on port 1997" (or the next free port).
- [ ] **Step 2: Build both and confirm the baseline.**
  - Run: `(cd server && bun run build && bun test) && (cd plugin && bun run build && bun test)`
  - Expected: all pass (server 503, 2 skips; plugin 548 at the time of writing).

### Task 1: Panel image toolkit [N-01]

**Files:**

- Create: `plugin/src/main/ui-tasks.ts`, `plugin/src/main/ui-tasks.test.ts`,
  `plugin/src/ui/image-math.ts`, `plugin/src/ui/image-math.test.ts`, `plugin/src/ui/image-tasks.ts`
- Modify: `plugin/src/ui/App.tsx` (handle `{ type: "ui-task", taskId, kind, payload }`, post
  `{ type: "ui-task-result", taskId, result? , error? }`), `plugin/src/main/code.ts`
  (`figma.ui.onmessage` sends `ui-task-result` to `settleUiTask` before any other branch)

**Interfaces:**

- Produces (main): `export type UiTaskKind = "image-info" | "resize-image" | "crop-image" | "crop-tiles"`;
  `export function requestUiTask<T>(kind: UiTaskKind, payload: unknown, post: (msg: unknown) => void, timeoutMs?: number): Promise<T>`
  (default 30,000 ms; task ids `uit-<n>`) and
  `export function settleUiTask(msg: { type: "ui-task-result"; taskId: string; result?: unknown; error?: string }): boolean`.
  Payloads by kind (bytes travel as `Uint8Array`, structured-cloned):
  - `image-info { bytes }`
  - `resize-image { bytes, opts }` (`opts` as `resizeImage`'s)
  - `crop-image { bytes, rect, format? }`
  - `crop-tiles { png, tiles }`

  Each answers with the matching panel function's result.

- Produces (panel, pure): `export interface CropRect { x: number; y: number; width: number; height: number }`;
  `export type OutFormat = "png" | "jpeg" | "webp"`;
  `export function targetSize(width: number, height: number, opts: { maxSidePx?: number; width?: number; height?: number }): { width: number; height: number }`
  (keeps the aspect ratio when one side is given, never upscales, rounds to whole pixels, at least 1);
  `export function clampCrop(rect: CropRect, width: number, height: number): CropRect` (throws
  `Crop area is outside the image (<w>×<h>). Pass x, y, width, height inside it.` when nothing is left);
  `export const MAX_RESULT_SIDE_PX = 16_384`, `export const MAX_PIXELS = 100_000_000`,
  `export function checkResultSize(width: number, height: number): void`. Over a limit it throws
  `The result would be <w>×<h> px (<n> million pixels). The limit is 16,384 px on a side and 100 million pixels; ask for a smaller size.`
- Produces (panel, canvas): `imageInfo(bytes: Uint8Array): Promise<{ width: number; height: number; format: string }>`,
  `resizeImage(bytes: Uint8Array, opts: { maxSidePx?: number; width?: number; height?: number; format?: OutFormat; quality?: number }): Promise<{ bytes: Uint8Array; width: number; height: number; format: OutFormat }>`
  (format defaults to the source's when it is png, jpeg or webp, else png),
  `cropImage(bytes: Uint8Array, rect: CropRect, format?: OutFormat): Promise<{ bytes: Uint8Array; width: number; height: number; format: OutFormat }>`,
  `cropTiles(png: Uint8Array, tiles: CropRect[]): Promise<Uint8Array[]>`.

- [ ] **Step 1: Write the failing tests.**
  - `ui-tasks.test.ts`: `resolves on its result`; `rejects on error with the panel's message`;
    `rejects after the timeout`; `ignores an unknown task id` (returns false).
  - `image-math.test.ts`:
    - `maxSidePx keeps the aspect ratio`: 6000×4000 at 2000 → 2000×1333.
    - `never upscales`: 800×600 at 2000 → 800×600.
    - `width alone derives height`: 1000×500 to width 400 → 400×200.
    - `clampCrop trims to the image`.
    - `clampCrop throws when nothing is left`.
    - `checkResultSize allows 16384×6100` (99.9 million pixels).
    - `checkResultSize refuses 16385 px on a side`.
    - `checkResultSize refuses 10001×10000 and names both numbers`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd plugin && bun test src/main/ui-tasks.test.ts src/ui/image-math.test.ts`
  - Expected: FAIL, modules not found.
- [ ] **Step 3: Implement.**
  - `image-tasks.ts` decodes with `createImageBitmap(new Blob([bytes]))`, draws on an
    `OffscreenCanvas` with `imageSmoothingQuality = "high"`, and encodes with `convertToBlob`.
  - `resizeImage` and `cropImage` call `checkResultSize` before drawing.
  - `quality` applies to jpeg and webp only.
  - Converting to jpeg fills the canvas white first, so transparent areas don't turn black.
  - A source that cannot be decoded is refused with
    `Could not read this image (<format or "unknown">). process_image reads PNG, JPEG, WebP and GIF.`
  - Give `image-tasks.ts` the panel's own small test of its message handling if `App.tsx` makes
    one easy. Otherwise the canvas paths are covered by Task 4's live check.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `cd plugin && bun test && bun run typecheck && bun run build`
  - Expected: PASS; zero type errors; build succeeds.
- [ ] **Step 5: Commit** `feat(plugin): panel image toolkit and main↔panel tasks`.

### Task 2: `process_image` [N-02]

Follow `.claude/skills/add-mcp-tool` for the wiring list.

**Files:**

- Create: `server/src/image-source.ts`, `server/src/image-source.test.ts`,
  `server/src/image-size.ts`, `server/src/image-size.test.ts`
- Modify:
  - Server: `server/src/schema.ts`, `server/src/tools.ts`.
  - Plugin: `plugin/src/main/code.ts` (`process_image` case) and
    `plugin/src/main/capabilities.guard.test.ts` (read-only list).
  - Docs: `README.md`, `.claude/CLAUDE.md` (tool count 65).

**Interfaces:**

- Consumes: `requestUiTask` and the kinds from Task 1; `isInsideWorkspace` / the workspace-path
  helpers; the DNS-pinned fetch in `server/src/image-fetch.ts`.
- Produces:
  - `image-size.ts`: `export function readImageSize(bytes: Uint8Array): { width: number; height: number; format: "png" | "jpeg" | "gif" | "webp" } | null`
    (headers only: PNG IHDR, JPEG SOF, GIF screen descriptor, WebP VP8/VP8L/VP8X).
  - `image-source.ts`: `export const MAX_IMAGE_INPUT_BYTES = 64 * 1024 * 1024`,
    `export const MAX_SOURCE_SIDE_PX = 32_767`, `export const MAX_SOURCE_PIXELS = 100_000_000`,
    `export const MAX_RESULT_BYTES = 64 * 1024 * 1024`.
  - `image-source.ts`: `export async function loadImageSource(src: { path?: string; url?: string; base64?: string }, deps: { cwd: string; fetchImage: (url: string) => Promise<Uint8Array>; readFile: (p: string) => Promise<Uint8Array> }): Promise<{ bytes: Uint8Array; width: number; height: number; format: string }>`.
    - It takes exactly one source.
    - A path must be inside `cwd`.
    - URLs keep `image-fetch.ts`'s 32 MB cap.
    - It reads the header with `readImageSize` and refuses before sending to the panel:
      - over the byte cap, with the size and the limit;
      - over the pixel limits, with
        `This image is <w>×<h> px (<n> million pixels). process_image handles up to 32,767 px on a side and 100 million pixels.`;
      - an unreadable header, with the formats it reads.
- Tool input:
  - `source: { path?; url?; base64? }`, exactly one of them.
  - `maxSidePx?`, `width?`, `height?` (each 1–16384), `crop?: { x; y; width; height }`.
  - `format?: "png" | "jpeg" | "webp"`, `quality?` (0.1–1), `info?: boolean` (report size only).
  - `output?: { path: string }`, inside the working directory. `fileKey?`.
- Plugin request: `{ type: "process_image", params: { base64, op } }`, where `op` is the
  resize/crop/convert settings.
- Result: a text block `{ width, height, format, bytes, original: { width, height, format, bytes } }`,
  plus either an image block or `savedTo: <path>`.
  - An image block over 5 MB is refused with
    `Result is <n> MB. Pass output.path to save it as a file instead.`
  - A result over 64 MB (`MAX_RESULT_BYTES`, so it fits back through the socket) is refused with
    `Result is <n> MB, over the 64 MB limit. Use format jpeg or webp, or a smaller size.`
- Description, first sentence: `Resize, crop, convert or measure an image inside the Figma plugin panel — a Figma file must be open with the relay plugin, and only PNG, JPEG and WebP (plus GIF's first frame) can be read.`

- [ ] **Step 1: Write the failing tests.**
  - `image-size.test.ts`: header fixtures for PNG, JPEG, GIF and WebP (lossy, lossless,
    extended) give the right size and format; `garbage returns null`.
  - `image-source.test.ts`:
    - `exactly one source is required`.
    - `path outside the workspace is refused` (`mkdtemp` dir).
    - `over 64 MB is refused with both numbers`.
    - `a 12,000×10,000 PNG header (120 million pixels) is refused before it is sent`.
    - `a 40,000 px wide header is refused`.
    - `a 30,000×3,000 header is accepted` (90 million pixels).
    - `base64 decodes`.
  - Schema (`schema.test.ts`): `maxSidePx above 16384 is refused`; `crop needs a positive size`.
  - Plugin (`dispatcher.test.ts`): `process_image info asks the panel for image-info` (fake
    `post` captures the `ui-task`, then `settleUiTask` answers it).
  - Guard test: `process_image` is read-only and runs in every editor.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd server && bun test src/image-size.test.ts src/image-source.test.ts src/schema.test.ts && cd ../plugin && bun test src/main/dispatcher.test.ts src/main/capabilities.guard.test.ts`
  - Expected: FAIL, module not found and unknown request type.
- [ ] **Step 3: Implement** the loader, schema, `rpcToArgs`, registration, the dispatcher case and
      the result.
  - When `output.path` is given, write it through the same contained writer `save_screenshots`
    uses.
  - Append the file-lookup notice through `appendNotice`.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `cd server && bun test && bun run build && cd ../plugin && bun test && bun run build`
  - Expected: PASS.
- [ ] **Step 5: Commit** `feat: process_image resizes, crops and converts in the plugin panel`.

### Task 3: `fields` on JSON reads [N-03]

**Files:**

- Create: `server/src/fields.ts`, `server/src/fields.test.ts`
- Modify: `server/src/schema.ts` (`fields?: string[]`, 1–30 names of 1–64 characters, on
  `get_document`, `get_node`, `get_selection`, `get_layout_tree`, `get_variable_defs` and
  `get_styles`, but only those whose `data` is JSON: check each and leave out any that return
  text), `server/src/tools.ts` (apply the filter where the handler renders `data`)

**Interfaces:**

- Produces: `export function pickFields(value: unknown, keep: readonly string[]): { value: unknown; matched: boolean }`
  - Objects keep only listed keys plus `children`, and recurse into what they keep.
  - Arrays map element by element; primitives pass through.
  - `matched` is false when no listed key appeared anywhere. The reply then adds
    `None of these fields exist here. Keys at the top level: <keys>.`

- [ ] **Step 1: Write the failing tests** in `fields.test.ts`:
  - `keeps listed keys at every depth`: `{ id, name, type, fills, children: [{ id, name, fills }] }`
    with `["id","name"]` gives `{ id, name, children: [{ id, name }] }`.
  - `children survive without being listed`.
  - `arrays of objects are filtered element by element`.
  - `no match reports the top-level keys`.
  - `a 1,000-node fixture filtered to id and name is under half its JSON length`.
  - `tools without fields return exactly today's text`: a handler test on `get_node`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd server && bun test src/fields.test.ts`
  - Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `pickFields` and wire it into the listed handlers.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `cd server && bun test && bun run build`
  - Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): fields keeps only the keys an agent asks for`.

### Task 4: Guide, then the live check [N-01, N-02, N-03]

- [ ] **Step 1: Update the agent guide.** In `docs/guides/agent-guide.md`, replace the
      "resize locally" workarounds with `process_image` and add a `fields` tip, both marked
      `fixed in v0.13.0`. Fix the parked line about tools only this relay has: `create_svg` and
      `import_html_layers` exist upstream too.
  - Run: `bun run format && bunx prettier --check --ignore-unknown "docs/**/*"`
  - Expected: all pass. Commit `docs: agent guide covers process_image and fields`.
- [ ] **Step 2: Live check through a Codex agent with computer use.** Start it with
      `delegate_task` (`target: { providerInstanceId: "codex", model: "gpt-6.1-sol" }`). Base its
      brief on the 0.12.0 one (`.superpowers/sdd/01b-files-versions-guide/live-check-brief.md` in
      the quick-wins worktree). It works only in the scratch files the user has open, holds this
      slot's leader with `hold-leader.mjs`, and calls tools through followers. The cases:
  - Shrink a 6,000×4,000 PNG to `maxSidePx: 2000` as WebP, and check the reported sizes.
  - Crop it, and check the result's size.
  - A 14,000×7,000 PNG (98 million pixels) resized to `maxSidePx: 12000` succeeds, and the panel
    stays connected.
  - A 12,000×10,000 PNG is refused before it is sent, with both numbers.
  - `info` on a JPEG URL.
  - `output.path` writes inside the working directory and refuses a path outside it.
  - `process_image` works in FigJam and Slides.
  - `get_document` with `fields: ["id","name","type"]` on the largest scratch page: record both
    reply lengths.
  - Expected: every case PASS, recorded in `docs/reference/<date>-native-image-data-live-check.md`
    and committed.
- [ ] **Step 3: Mark 1c done** in `00-overview.md` and rebuild the pages:
      `node docs/superpowers/_src/build-folder-plan.mjs docs/superpowers/plans/2026-11-02-relay-reliability`,
      then format. Release 2 ships after 2b, through `finish-task`.

## Acceptance checks

- `bun test` passes in `server/` and `plugin/`; typecheck zero errors.
- The live-check record shows every Task 4 case passed, with the tested commit.
- `CLAUDE.md` says 65 tools.
