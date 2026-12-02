# Phase 1c: Built-in image and data tools

[← Overview](00-overview.md) · Previous: [← 1b Files, versions, guide](01b-files-versions-guide.md)
· Next: [2a Screenshots that fit →](02a-screenshots.md)

## What changes for you

- An agent can check, shrink, crop or convert a picture (say a 6,000 px photo down to 2,000 px
  WebP) with one relay call, even with Figma closed. Nobody has to install ImageMagick, on your PC
  or anyone else's.
- A big resize never slows a Figma file's other calls and can't crash the plugin. The work runs in
  a separate helper process on the relay server, so even a failure there disconnects nothing.
- An agent can ask a big read for only the parts it needs, such as each layer's `id`, `name` and
  `type`, and get a reply a fraction of the size. That means fewer "reply too large" failures and
  less of the agent's memory spent reading. This covers what agents used jq for.
- The image toolkit built here is the one 2a uses to cut tall screenshots into tiles and 4a uses
  to shrink oversized uploads, so it is built once.

## Goal and scope

Image processing on the relay server, plus a field filter on JSON reads. Added on 2026-11-08 at
the user's request, after the 0.12.0 work. It runs on release 2's branch
(`feat/relay-daily-friction`), before 2a, and ships in 0.13.0.

**Revised 2026-11-13.** Tasks 1–4 first built the image work in the plugin panel's canvas. The
user then moved it to the server: it works with Figma closed, never stalls a file's other calls,
and a crash can't drop a file's connection. The server uses jSquash (the codecs behind Google's
Squoosh, Apache-2.0) as ordinary dependencies: `@jsquash/png`, `@jsquash/jpeg`, `@jsquash/webp`
and `@jsquash/resize`. AVIF is left out. Tasks 5–8 make the move and remove the panel code;
Task 9 is the guide and the live check.

**Revised again 2026-11-13, after the Task 5 spike.** One process doing decode, resize and encode
peaked at 4.5 GB for a 98-million-pixel resize, and at 4.4 GB even at 50 million, because each codec
keeps its peak memory until its process ends. Resizing in strips still peaked at 3.0 GB. The user
chose **one helper per step**: decode, resize and encode each run in their own short-lived child
process, and the resize does the transparency maths only for pictures that have transparency. That
fits the 2.5 GB budget up to **40 million pixels** (worst step 2.3 GB), so 40 million replaces 100
million everywhere below.

- **In:** N-01, N-02, N-03 below.
- **Out:**
  - Formats jSquash's four packages do not read: AVIF, HEIC, TIFF, PSD, RAW. Colour profiles
    and CMYK.
  - Changing a GIF. GIFs can be measured (`info`) only; anything else is refused with a "convert
    it to PNG first" step.
  - Filters and effects.
  - Images over 40 million pixels. jSquash holds the whole decoded picture in memory and each
    codec keeps its peak, so larger ones need an image library that works in pieces (wasm-vips).
  - A jq language: `fields` is a list of key names, nothing more.
  - Paged reads (4b).

## Requirements

These were added after the [spec](../../specs/2026-11-02-relay-reliability-requirements.md)
was written and are not in it. The spec's cross-cutting rules (R-X-01 result shapes, R-X-05 next
steps) still apply.

- **N-01** A server image toolkit: read size and format, resize, crop, crop into tiles, and
  convert between PNG, JPEG and WebP. It uses jSquash's PNG, JPEG, WebP and resize packages and
  runs each step (decode, resize, encode) in its own short-lived helper child process, one call at
  a time, so running out of memory ends a helper, never the relay, and no step's memory outlives
  it. The release archive ships the codecs, so end users install nothing.
- **N-02** A `process_image` tool:
  - **Sources:** a workspace file or base64 up to 64 MB, or a URL up to 32 MB (fetched
    DNS-pinned, `create_image`'s limit).
  - **Source pixels:** at most 32,767 px on a side and 40 million pixels, checked from the
    file's header before anything is decoded.
  - **Work:** info, resize, crop and convert.
  - **Result:** up to 16,384 px on a side, 40 million pixels and 64 MB.
  - **Over a limit:** refused with the image's size, the limit and a next step.
  - **Output:** an image block, or a file inside the working directory.
  - It needs no Figma file and changes nothing in any document.
- **N-03** An opt-in `fields` list on the JSON read tools keeps only those keys on every object,
  at every depth, plus `children`. Without `fields`, the reply is unchanged.

## Dependencies

1b on the branch: `appendNotice` and the workspace-path helpers.

## Implementation notes

- **Server (after the revision):**
  - `server/src/image-math.ts` (moved from the plugin), `server/src/image-codecs.ts`,
    `server/src/image-worker.ts`, `server/src/image-runner.ts` (all new in Tasks 5–6).
  - `server/src/fields.ts`, `server/src/image-source.ts` and `server/src/image-size.ts` (from
    Tasks 2–3). `image-size.ts` is the header reader that 4a reuses for upload downscaling.
  - `server/src/schema.ts`, `server/src/tools.ts`, `server/src/image-fetch.ts` (`Accept` header).
- **Plugin (after the revision):** nothing. Task 8 removes the panel toolkit and the
  `process_image` case.
- **Packaging:** `scripts/package-release.mjs` already runs a production install into the staged
  `server/` and ships `server/node_modules`, so the four packages and their `.wasm` files travel in
  the release archive with no script change. Task 5 adds a check that they arrived.
- **Loading codecs under Node:** jSquash fetches its `.wasm` files by URL in a browser. On the
  server, `loadCodecs` reads each file from the package folder (resolved with `createRequire`) and
  passes it to the package's `init`. Nothing is downloaded at run time.
- **Why helper processes, one per step:** tool handlers run in the agent's own relay process,
  which may be the leader every file connects through. A child process (`child_process.fork`,
  `serialization: "advanced"` so pixels travel as `Uint8Array`) keeps an out-of-memory crash away
  from it. WebAssembly memory never shrinks, so each step gets a fresh child that exits when it
  answers: the decoder's, resizer's and encoder's peaks never add up.
- **Why the limits (measured in Task 5, Node 24, per-step helpers):** at 40 million pixels the
  worst step (a near-full-size resize of a transparent PNG) peaks at 2.3 GB and the relay process
  at 0.6 GB; at 50 million the resize step reaches 2.9 GB. 40 million covers 8K (33 MP) and most
  camera files; 16,384 px per side still allows long banners. 64 MB caps the input the agent sends
  and the file written.
- **No AVIF from the web:** `image-fetch.ts` asks for PNG, JPEG, WebP and GIF only, so image
  hosts that pick a format from the request send one of those instead of AVIF. Figma can't place
  AVIF either, so `create_image` gains from the same change.
- **Docs:** `README.md` tool row, `.claude/CLAUDE.md` tool count (64 → 65) and layout, the agent
  guide.

## Tasks

Tasks 0–4 Step 1 were built on 2026-11-08 (commits `995ada4` to `6073f3b`), with the image work in
the plugin panel. Tasks 5–8 move it to the server. They run in the order 5, 8, 6, 7, 9: Task 8
removes the panel code (leaving the plugin's `image-math.ts` for Task 6 to move), so every commit
builds.

### Task 0: Claim the dev slot [N-01]

- [x] **Step 1: Set up the worktree this thread runs in.** Run `bun install`, then
      `(cd server && bun install)` and `(cd plugin && bun install)`. Check out `bun.lock` if it
      changed without a dependency change. Then run `bun scripts/dev-slot.mjs daily-friction`.
- [x] **Step 2: Build both and confirm the baseline.**

### Task 1: Panel image toolkit [N-01] (replaced by Tasks 5, 6 and 8)

- [x] Built `plugin/src/main/ui-tasks.ts`, `plugin/src/ui/image-math.ts`,
      `plugin/src/ui/image-tasks.ts` and the `App.tsx` / `code.ts` wiring. Task 6 moves
      `image-math.ts` and its tests to the server; Task 8 deletes the rest.

### Task 2: `process_image` [N-02] (revised by Task 7)

- [x] Built `server/src/image-size.ts`, `server/src/image-source.ts`, the schema, the
      registration and the plugin's `process_image` case. Task 7 points the handler at the
      server toolkit; Task 8 deletes the plugin case.

### Task 3: `fields` on JSON reads [N-03]

- [x] Built `server/src/fields.ts` (`pickFields`) and wired it into the JSON read tools. Unchanged
      by the revision.

### Task 4: Guide [N-01, N-02, N-03]

- [x] **Step 1: Update the agent guide** for `process_image` and `fields` (`c38a190` to
      `6073f3b`). Task 9 revises it for the server.
- Steps 2–3 (live check, mark done) moved to Task 9.

### Task 5: jSquash dependency and Node spike [N-01]

**Files:**

- Modify: `server/package.json`, `server/bun.lock`, `scripts/package-release.mjs` (staged-archive
  check), its test in `scripts/`

Done 2026-11-13 (`a14010f`): `@jsquash/png` 3.1.1, `@jsquash/jpeg` 1.6.0, `@jsquash/webp` 1.5.0,
`@jsquash/resize` 2.1.1. All four load under Node 24 (Node has no `ImageData` global, so the codecs
module installs a small one). The staging script refuses a dev-slot build, so the spike reproduced
its production install in a `mkdtemp` folder. Peak memory by design (lanczos3, premultiply on):

| Design                               | 24 MP  | 40 MP  | 50 MP          | 98 MP              |
| ------------------------------------ | ------ | ------ | -------------- | ------------------ |
| One process, half-width resize       | 1.2 GB | —      | 2.2 GB (48 MP) | 4.5 GB             |
| One process, near-full resize → WebP | —      | 3.5 GB | 4.4 GB         | —                  |
| Two-pass strips, 72 MP result        | —      | —      | —              | 3.0 GB, WebP fails |
| One helper per step, worst step      | —      | 2.3 GB | 2.9 GB         | —                  |
| One helper per step, relay process   | —      | 0.6 GB | 0.7 GB         | —                  |

A 40 MP near-full JPEG → WebP takes about 0.7 s decode, 5 s resize and 15 s encode, plus about
0.4 s per helper start.

- [x] **Step 1: Add the packages.** Pick the newest version of each of `@jsquash/png`,
      `@jsquash/jpeg`, `@jsquash/webp` and `@jsquash/resize` that is at least two weeks old, and
      add them with exact versions: `cd server && bun add --exact <each>@<version>`.
- [x] **Step 2: Spike under plain Node from a staged release.** In a `mkdtemp` directory, run
      `bun scripts/package-release.mjs <tmp>/stage` (after both builds). Write a throwaway `.mjs`
      outside the repo that imports the four packages from `<tmp>/stage/server/node_modules`,
      initialises each from its `.wasm` file, then decodes a PNG, a JPEG and a WebP, resizes
      6,000×4,000 to 2,000 px wide, and encodes all three formats. Run it with `node`, not `bun`.
      Repeat with a 14,000×7,000 PNG resized to 12,000 px.
  - Expected: every step works. Record each time and the peak `process.memoryUsage().rss` in the
    ledger.
  - **Stop and ask the user** if a package won't load under Node, or the 14,000×7,000 run peaks
    over 2.5 GB. Say which package or number, and the options (vendor that codec, wasm-vips, or a
    lower pixel limit).
- [x] **Step 3: Write the failing test** in the release script's tests:
      `staging refuses a jSquash package without its .wasm file` (fake install with one package
      folder missing its `.wasm`).
  - Run: `bun test ./scripts`
  - Expected: FAIL.
- [x] **Step 4: Implement** the check beside the existing runtime-dependency check: every
      `@jsquash/*` runtime dependency must have at least one `.wasm` file staged.
  - Run: `bun test ./scripts && (cd server && bun test)`
  - Expected: PASS.
- [x] **Step 5: Commit** `build(server): add jSquash PNG, JPEG, WebP and resize`.

### Task 6: Server image toolkit in helper processes, one per step [N-01]

**Files:**

- Create: `server/src/image-math.ts` and `server/src/image-math.test.ts` (moved from
  `plugin/src/ui/` with `git mv`, tests unchanged), `server/src/image-codecs.ts`,
  `server/src/image-codecs.test.ts`, `server/src/image-worker.ts`, `server/src/image-runner.ts`,
  `server/src/image-runner.test.ts`

**Interfaces:**

- Keeps (`image-math.ts`): `CropRect`, `OutFormat`, `targetSize` (fit inside every bound given,
  never enlarge), `clampCrop`, `MAX_RESULT_SIDE_PX`, `checkResultSize` (with the round-up
  "million" wording), as they stand after the 2026-11-08 final review. `MAX_PIXELS` becomes
  `40_000_000` and the refusal text says 40 million. Gains a pure
  `cropPixels(rgba: Uint8Array, width: number, height: number, rect: CropRect): { rgba: Uint8Array; width: number; height: number }`.
- Produces (`image-codecs.ts`), the per-step functions a helper runs:
  - `export async function loadCodecs(): Promise<void>`: initialises the four packages from their
    `.wasm` files and installs a minimal `ImageData` when Node lacks one; safe to call twice.
  - `export async function decodeImage(bytes: Uint8Array): Promise<{ width: number; height: number; format: OutFormat; rgba: Uint8Array; hasAlpha: boolean }>`.
    The format is read from the first bytes. A GIF is refused:
    `process_image can only measure GIFs. Convert it to PNG first, then resize or crop.`
    Anything else unreadable names the formats it reads. `hasAlpha` is true when any alpha byte is
    below 255.
  - `export async function resizePixels(rgba: Uint8Array, width: number, height: number, targetWidth: number, targetHeight: number, premultiply: boolean): Promise<Uint8Array>`
    (`@jsquash/resize`, `lanczos3`, `linearRGB: false`).
  - `export async function encodePixels(rgba: Uint8Array, width: number, height: number, format: OutFormat, quality?: number): Promise<Uint8Array>`.
    `quality` (0.1–1) becomes jSquash's 10–100 for JPEG and WebP. JPEG is composited over white
    first.
- Produces (`image-worker.ts`): the helper's entry. It handles exactly one message, then exits:
  `{ step: "decode", bytes }`, `{ step: "resize", rgba, width, height, targetWidth, targetHeight, premultiply }`
  or `{ step: "encode", images: Array<{ rgba, width, height }>, format, quality? }` (several images
  so 2a's tiles need one helper). It calls `loadCodecs`, runs the step, and answers
  `{ result }` or `{ error }`.
- Produces (`image-runner.ts`):
  - `export type ImageOp = { kind: "info" } | { kind: "transform"; crop?: CropRect; maxSidePx?: number; width?: number; height?: number; format?: OutFormat; quality?: number } | { kind: "tiles"; tiles: CropRect[]; maxBytes?: number }`.
  - `export const IMAGE_TASK_TIMEOUT_MS = 150_000`.
  - `export class ImageRunner { constructor(opts?: { spawn?: () => HelperLike; timeoutMs?: number }); run<T>(bytes: Uint8Array, op: ImageOp): Promise<T>; close(): void }`,
    plus one shared `export const imageRunner`.
  - `info` reads the header with `readImageSize` (`image-size.ts`) and starts no helper; it works
    for GIFs. It answers `{ width, height, format }`.
  - `transform`: a decode helper; then, in the runner, `clampCrop` + `cropPixels` in source
    pixels, `targetSize`, `checkResultSize`; then a resize helper (skipped when the size is
    unchanged; `premultiply` = `hasAlpha`); then an encode helper. The output format defaults to
    the source's. It answers `{ bytes, width, height, format, sourceWidth, sourceHeight }`.
  - `tiles`: one decode helper; each tile cropped in the runner; one encode helper for all tiles
    as PNG. A tile over `maxBytes` is shrunk once by `sqrt(maxBytes / bytes) * 0.9` (a resize
    helper, then an encode helper) and kept, even if it is still over. It answers
    `{ tiles: Array<{ bytes, width, height }> }`.
  - Every step forks a fresh helper beside its own module (`image-worker.js` from `dist/`, `.ts`
    under `bun test`), with `serialization: "advanced"`, and the helper exits after answering.
  - One call at a time; a call waiting in line counts its wait against its own time limit.
  - `IMAGE_TASK_TIMEOUT_MS` covers the whole call. At the limit it kills the running helper and
    rejects with the time limit and a next step.
  - If a helper exits before answering, the call rejects with
    `The image helper stopped while working on this image (it may have run out of memory). Try a smaller size or a crop.`
  - `close()` kills any running helper; nothing keeps the relay process alive while idle.

- [x] **Step 1: Move `image-math.ts`** and its test with `git mv`; fix imports. (Task 8 runs
      first, so nothing in the plugin imports it any more.)
- [x] **Step 2: Write the failing tests.**
  - `image-math.test.ts` (moved): the limit is now 40 million (`checkResultSize` refuses
    6,325×6,325); `cropPixels` copies the right rows and columns.
  - `image-codecs.test.ts` (real codecs, small fixtures made by the codecs themselves):
    - `PNG round trip keeps its size`.
    - `resizePixels turns 600×400 into 200×133`.
    - `transparent pixels turn white in JPEG`.
    - `WebP encodes and decodes`.
    - `hasAlpha is false for an opaque image and true when one pixel is see-through`.
    - `a GIF decode is refused with the convert step`.
  - `image-runner.test.ts` (fake helpers unless named):
    - `info reads the header and starts no helper` (also for a GIF).
    - `transform runs decode, resize and encode in three fresh helpers`.
    - `crop then resize works in source pixels`.
    - `resize is skipped when the size is unchanged`.
    - `premultiply follows hasAlpha`.
    - `one call at a time`.
    - `a helper exit rejects with the memory hint, and the next call still works`.
    - `a timeout kills the running helper`.
    - `a 100×700 PNG cut into three bands gives three tiles of the right heights`.
    - `an oversized tile is shrunk once`.
    - Real helpers: `the real helpers resize a PNG`.
- [x] **Step 3: Run them and see them fail.**
  - Run: `cd server && bun test src/image-codecs.test.ts src/image-runner.test.ts`
  - Expected: FAIL, modules not found.
- [x] **Step 4: Implement** the codecs module, the worker and the runner.
- [x] **Step 5: Run them and see them pass.**
  - Run: `cd server && bun test && bun run build`, then confirm `dist/image-worker.js` exists.
  - Expected: PASS; no type errors.
- [x] **Step 6: Commit** `feat(server): image toolkit with jSquash, one helper process per step`.

### Task 7: `process_image` runs on the server [N-02]

**Files:**

- Modify: `server/src/tools.ts` (`process_image` handler and description), `server/src/schema.ts`
  (drop `fileKey` from `process_image`; drop its relay-to-relay schema if nothing else uses it),
  `server/src/image-fetch.ts` (`Accept`), their tests, `README.md` tool row

**Interfaces:**

- The handler runs `loadImageSource`, then `imageRunner.run(bytes, op)`, then today's result
  rendering and `output.path` writer. It never sends a plugin request.
- Result shape and error texts stay as they stand after the 2026-11-08 final review.
- `image-source.ts`: `MAX_SOURCE_PIXELS` becomes `40_000_000`, and the refusal says 40 million.
- Description, first sentence:
  `Resize, crop, convert or measure an image on the relay server, with no Figma file needed — it reads PNG, JPEG and WebP (GIFs for size only), not AVIF, HEIC, TIFF or PSD.`
- `image-fetch.ts` sends `Accept: image/png,image/jpeg,image/webp,image/gif;q=0.9,*/*;q=0.5`.

- [x] **Step 1: Write the failing tests:**
  - `process_image never sends a plugin request` (a fake node records zero sends).
  - `process_image works with no file connected`.
  - `process_image shrinks a real PNG end to end` (real runner).
  - `image downloads never ask for AVIF`.
- [x] **Step 2: Run them and see them fail.**
  - Run: `cd server && bun test`
  - Expected: FAIL on the new cases.
- [x] **Step 3: Implement.**
- [x] **Step 4: Run them and see them pass.**
  - Run: `cd server && bun test && bun run build`
  - Expected: PASS.
- [x] **Step 5: Commit** `feat(server): process_image runs on the relay server, Figma not needed`.

### Task 8: Remove the panel image toolkit [N-01]

**Files:**

- Delete: `plugin/src/main/ui-tasks.ts`, `plugin/src/main/ui-tasks.test.ts`,
  `plugin/src/ui/image-tasks.ts`, `plugin/src/ui/image-tasks.test.ts`,
  `plugin/src/main/process-image.ts`, `plugin/src/main/process-image.test.ts`
- Keep for Task 6: `plugin/src/ui/image-math.ts` and its test (Task 6 moves them with `git mv`).
- Modify: `plugin/src/ui/App.tsx` (no `ui-task` handling), `plugin/src/main/code.ts` (no
  `ui-task-result` routing, no `process_image` case), `plugin/src/main/dispatcher.test.ts` and
  `plugin/src/main/capabilities.guard.test.ts` (drop `process_image`), `.claude/CLAUDE.md`
  (layout; tool count stays 65)

- [x] **Step 1: Delete and unwire.**
- [x] **Step 2: Check nothing is left.**
  - Run: `git grep -n -e "ui-task" -e "requestUiTask" -e "image-tasks" -e "process-image" -- plugin/`
  - Expected: no output.
- [x] **Step 3: Run everything.**
  - Run: `(cd plugin && bun test && bun run typecheck && bun run build)`, then
    `(cd server && bun test)`
  - Expected: PASS; zero type errors.
- [x] **Step 4: Commit** `refactor(plugin): remove the panel image toolkit`.

### Task 9: Guide, then the live check [N-01, N-02, N-03]

- [x] **Step 1: Revise the agent guide.** `process_image` runs on the relay server and works with
      Figma closed; it reads PNG, JPEG and WebP and measures GIFs; it doesn't read AVIF.
  - Run: `bun run format && bunx prettier --check --ignore-unknown "docs/**/*"`
  - Expected: all pass. Commit `docs: agent guide says process_image runs on the server`.
- [x] **Step 2: Live check through a Codex agent with computer use.** Start it with
      `delegate_task` (`target: { providerInstanceId: "codex", model: "gpt-6.1-sol" }`), after
      asking the user. Base its brief on the 0.12.0 one
      (`.superpowers/sdd/01b-files-versions-guide/live-check-brief.md` in the quick-wins worktree).
      It works only in the scratch files the user has open, holds this slot's leader with
      `hold-leader.mjs`, and calls tools through followers. The cases:
  - Shrink a 6,000×4,000 PNG to `maxSidePx: 2000` as WebP, and check the reported sizes.
  - Crop it, and check the result's size.
  - A 7,700×5,190 transparent PNG (40 million pixels) resized to `maxSidePx: 7000` as WebP
    succeeds. During it, `list_files` on the leader still answers and every file stays connected.
    Record the time and the helpers' peak memory (Task Manager or `Get-Process node`).
  - A 9,000×5,000 PNG (45 million pixels) is refused before it is decoded, with both numbers.
  - `info` on a JPEG URL; a GIF resize is refused with the convert step.
  - `output.path` writes inside the working directory and refuses a path outside it.
  - `process_image` works with the Dev plugin closed in every file.
  - The release archive: stage it, unzip it to a `mkdtemp` folder and run one `process_image`
    there with `node`.
  - `get_document` with `fields: ["id","name","type"]` on the largest scratch page: record both
    reply lengths.
  - Expected: every case PASS, recorded in `docs/reference/<date>-native-image-data-live-check.md`
    and committed.
- [x] **Step 3: Mark 1c done** in `00-overview.md` and rebuild the pages:
      `node docs/superpowers/_src/build-folder-plan.mjs docs/superpowers/plans/2026-11-02-relay-reliability`,
      then format. Release 2 ships after 2b, through `finish-task`.

## Acceptance checks

- `bun test` passes in `server/`, `plugin/` and `./scripts`; typecheck zero errors.
- `git grep` finds no panel image code in `plugin/`.
- The live-check record shows every Task 9 case passed, with the tested commit.
- `CLAUDE.md` says 65 tools.
