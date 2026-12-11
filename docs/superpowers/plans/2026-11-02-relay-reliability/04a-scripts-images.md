# Phase 4a: Scripts and images

[← Overview](00-overview.md) · Previous: [← 3d Live suite and ship](03d-live-suite.md) · Next:
[4b Reads and canvas →](04b-reads-canvas.md)

## What changes for you

- An agent saves its "make a button / make a card" helpers in the file once. Every later script,
  even in a new session, can use them by name.
- A photo placed twenty times uploads once. The rest reuse it, so image-heavy screens build much
  faster.
- An agent can drop a photo into an existing rectangle or frame instead of making a new layer.
- An image over Figma's 4096 px limit is scaled down automatically, and the reply says from what
  size to what size.

## Goal and scope

Helpers saved per file, each image uploaded once, images filling existing layers, oversized
images downscaled. First part of release 0.15.0 (branch `feat/relay-polish`, dev slot `polish`).
Re-read the interfaces below against the code at phase start, since releases 1–3 may have moved
them.

- **In:** R-SCRIPT-04, R-IMG-01, R-IMG-02, R-IMG-03.
- **Out:** reads, canvas helpers and plan limits (4b).

## Requirements

From the [spec](../../specs/2026-11-02-relay-reliability-requirements.md):

- **R-SCRIPT-04** Save, list and delete named helpers in the file's plugin data (at most 50,000
  characters each); `run_script.use`; helper errors name the helper and line; never loaded from
  outside the current file.
- **R-IMG-01** Reuse the image hash per file for the same path and modified time, URL or bytes;
  report `reused: true`.
- **R-IMG-02** `create_image.targetNodeId` fills an existing shape or frame, keeping other fills
  unless `replaceFills: true`.
- **R-IMG-03** Read dimensions before upload; over 4096 px, downscale (default) or refuse with
  both numbers; report original and final size.

## Dependencies

Release 3 merged into `dev`. Uses 1c's `imageRunner.run(bytes, { kind: "transform", maxSidePx })`
and `readImageSize`, and 3b's `runScript` scope.

## Implementation notes

- **Plugin:** `plugin/src/main/helpers-store.ts` (new), `plugin/src/main/script-runner.ts`,
  `plugin/src/main/code.ts`.
- **Server:** `server/src/image-cache.ts` (new), `server/src/schema.ts`, `server/src/tools.ts`;
  `server/src/image-size.ts` comes from 1c.
- **Docs:** `README.md` tool row, `.claude/CLAUDE.md` tool count (70).
- Helpers are data stored in the user's own file (R-X-04). They are evaluated only when a script
  names them in `use`.

## Tasks

### Task 0: Worktree

- [ ] **Step 1: Claim the worktree.** Run `start-feature` with name `polish` and branch
      `feat/relay-polish`.

### Task 1: `script_helpers` and `run_script.use` [R-SCRIPT-04]

**Files:**

- Create: `plugin/src/main/helpers-store.ts`, `plugin/src/main/helpers-store.test.ts`
- Modify: `server/src/schema.ts`, `server/src/tools.ts`, `plugin/src/main/code.ts`,
  `plugin/src/main/script-runner.ts`, `README.md`, `.claude/CLAUDE.md` (tool count 70)

**Interfaces:**

- `script_helpers` input `{ action: "save" | "list" | "delete"; name?: string; code?: string; fileKey?: string }`;
  `name` matches `/^[a-z][a-z0-9-]{0,39}$/`, `code` at most 50,000 characters. Stored in
  `figma.root` plugin data under `relayHelper:<name>`.
- `run_script.use?: string[]` (at most 5). Each helper's source is evaluated as
  `(async (figma, relay) => { <helper> })` and must return an object. Its keys become extra
  parameters of the script. A thrown helper error is prefixed `helper "<name>" line <n>:`.
- Produces: `export function helperParams(helpers: Array<{ name: string; exports: Record<string, unknown> }>): { names: string[]; values: unknown[] }`,
  which refuses duplicate export names.

- [ ] **Step 1: Write the failing tests:**
  - `save, list and delete round trip`; `name and size limits`.
  - `script sees helper exports`.
  - `duplicate export names are refused with both helper names`.
  - `helper error names the helper and line`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd plugin && bun test src/main/helpers-store.test.ts`
  - Expected: FAIL, module not found.
- [ ] **Step 3: Implement** the store, `helperParams`, `use` and the tool (`add-mcp-tool`).
- [ ] **Step 4: Run them and see them pass.**
  - Run: `(cd plugin && bun test && bun run typecheck)`, then `(cd server && bun test)`
  - Expected: PASS everywhere.
- [ ] **Step 5: Commit** `feat: saved script helpers`.

### Task 2: Upload once, fill an existing layer [R-IMG-01, R-IMG-02]

**Files:**

- Create: `server/src/image-cache.ts`, `server/src/image-cache.test.ts`
- Modify: `server/src/schema.ts` (`create_image.targetNodeId?`, `create_image.replaceFills?`),
  `server/src/tools.ts`, `plugin/src/main/code.ts`

**Interfaces:**

- Produces: `export class ImageCache { key(source: { path?: string; mtimeMs?: number; url?: string; bytes?: Uint8Array }): string; get(fileKey: string, key: string): string | undefined; set(fileKey: string, key: string, hash: string): void; forgetFile(fileKey: string): void }`.
- On a hit the server sends `{ imageHash }` instead of bytes. The plugin uses
  `figma.getImageByHash`, answers the error `image-missing` when it is gone, and the server
  resends the bytes once. The result gains `reused`. With `targetNodeId` the image fill is
  appended, or replaces the fills with `replaceFills: true`.

- [ ] **Step 1: Write the failing tests:**
  - `same path and mtime hit`; `changed mtime misses`; `url keys`; `bytes key by hash`.
  - `cache forgets a disconnected file`; `image-missing triggers one resend`.
  - Plugin: `fill keeps other fills unless replaceFills`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd server && bun test src/image-cache.test.ts`
  - Expected: FAIL, module not found.
- [ ] **Step 3: Implement** the cache, the hash path and `targetNodeId`.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `(cd server && bun test)`, then `(cd plugin && bun test && bun run typecheck)`
  - Expected: PASS everywhere.
- [ ] **Step 5: Commit** `feat: images upload once and can fill layers`.

### Task 3: Size check and downscale [R-IMG-03]

**Files:**

- Modify: `server/src/tools.ts` (`create_image`), `server/src/schema.ts`
  (`create_image.downscale?`), `docs/guides/agent-guide.md` (the 40-million-pixel limit). The
  plugin is unchanged: it receives bytes that already fit.

**Interfaces:**

- Consumes: `readImageSize` (`server/src/image-size.ts`), `MAX_SOURCE_PIXELS` (40 million,
  `server/src/image-source.ts`) and `imageRunner.run(bytes, { kind: "transform", maxSidePx: 4096, format })`
  from 1c. That is three helper steps (decode, resize, encode), a few seconds plus the work, and
  only images over 4096 px take it.
- Produces: `create_image.downscale?: boolean`, default true. Over 4096 px the server shrinks the
  image to 4096 px on its long side before sending it, keeping PNG or JPEG (WebP becomes PNG), and
  reports `{ originalSize, finalSize }`.
- Refusals, each with the image's size and the limit:
  - `downscale: false` or a GIF over 4096 px.
  - Over 40 million pixels (1c's helper memory limit), checked from the header before any helper
    starts: `This image is <w>×<h> (<n> million pixels). The relay can shrink images up to 40 million pixels; shrink it in another app first.`
    A 48-megapixel phone photo hits this; the agent guide says so.

- [ ] **Step 1: Write the failing tests:**
  - `6000 px PNG is sent at 4096 px` (fake runner); `downscale false refuses with the limit`;
    `a 6000 px GIF is refused`; `an 8064×6048 JPEG header is refused before the runner is called`
    (in the `create_image` handler's test file).
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd server && bun test` (the new `create_image` cases)
  - Expected: FAIL, `downscale` is not in the schema.
- [ ] **Step 3: Implement** the downscale path.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `cd server && bun test && bun run build`
  - Expected: PASS; no type errors.
- [ ] **Step 5: Commit** `feat: oversized images are downscaled`.

## Acceptance checks

- Server and plugin tests green; typecheck zero errors.
- The live checks for these requirements run in 4d's last task.
