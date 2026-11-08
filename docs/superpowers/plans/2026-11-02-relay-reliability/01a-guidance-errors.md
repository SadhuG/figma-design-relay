# Phase 1a: Guidance and errors

[← Overview](00-overview.md) · Next: [1b Files, versions, guide →](01b-files-versions-guide.md)

## What changes for you

- An agent opening the relay in a new project is told the house rules up front: check which files
  are open, load fonts once, use `create_image` for web pictures. It no longer learns them by
  failing.
- When Figma refuses something ("object is not extensible"), the agent sees a plain next step
  under Figma's message, such as "text layers have no padding".
- A slow script's message now says "it may still be running in Figma, look before retrying"
  instead of "timed out". That alone stops most duplicate frames.
- Press Ctrl+Z once after an agent's script and the whole script is undone, not one layer of it.

## Goal and scope

Small, low-risk changes that remove most day-to-day confusion. First half of release 0.12.0
(branch `feat/relay-quick-wins`).

- **In:** R-GUIDE-01, R-GUIDE-02, R-GUIDE-03, R-SCRIPT-01, R-SCRIPT-02.
- **Out:** jobs, cancel and progress (3a–3c), the screenshot format (2a), file lookup (1b).

## Requirements

From the [spec](../../specs/2026-11-02-relay-reliability-requirements.md):

- **R-GUIDE-01** `run_script` guidance: still runs after the relay stops waiting, fonts once,
  no `await` per item in loops, `create_image` for web images, length within ±15%.
- **R-GUIDE-02** MCP `instructions` on connect, at most 2,500 characters, the same on followers.
- **R-GUIDE-03** One table of Figma messages and their next steps, a unit test per row.
- **R-SCRIPT-01** A timeout says the work may continue, to inspect before retrying, and gives the
  request id for `run_script`.
- **R-SCRIPT-02** `figma.commitUndo()` before and after every editing call; reads make no step.

## Dependencies

None. This is the first phase.

## Implementation notes

- **Server:** `server/src/instructions.ts` (new), `server/src/index.ts`, `server/src/tools.ts`,
  `server/src/bridge.ts`.
- **Plugin:** `plugin/src/main/error-hints.ts` and `plugin/src/main/undo.ts` (new),
  `plugin/src/main/code.ts`.
- Error hints are added in the plugin, where the message starts, so leader and follower see the
  same text with no extra work on the server.
- `isEditingRequest` reads `CAPABILITIES`, so a new editing tool gets its undo step without being
  listed anywhere else.

## Tasks

### Task 0: Worktree and the undo spike [R-SCRIPT-02]

- [x] **Step 1: Claim the worktree.** Run the `start-feature` skill with name `quick-wins` and
      branch `feat/relay-quick-wins`.
- [ ] **Step 2: Measure today's undo grouping (spec open question 1).** With the Dev plugin open in
      a scratch design file, run three `run_script` calls that each create one frame, then press
      Ctrl+Z once. Record in `live-check.md` how many frames disappear.
  - Expected: more than one frame disappears (Figma's default grouping). This is the "before"
    number for Task 4.

### Task 1: Script guidance and rules on connect [R-GUIDE-01, R-GUIDE-02]

**Files:**

- Create: `server/src/instructions.ts`, `server/src/instructions.test.ts`
- Modify: `server/src/tools.ts` (export and rewrite `RUN_SCRIPT_DESCRIPTION`), `server/src/index.ts`

**Interfaces:**

- Produces: `export const RELAY_INSTRUCTIONS: string`; `RUN_SCRIPT_DESCRIPTION` becomes
  `export const RUN_SCRIPT_DESCRIPTION: string`.

- [x] **Step 1: Measure the current description.** Print `RUN_SCRIPT_DESCRIPTION.length` on
      `main` and pin it as `OLD_LENGTH` in the test.
- [x] **Step 2: Write the failing tests** in `server/src/instructions.test.ts`:
  - `instructions stay under 2500 characters`: `RELAY_INSTRUCTIONS.length <= 2500`.
  - `instructions name the core rules`: contains `list_files`, `create_image`, `save_screenshots`,
    `load fonts once`, `still be running`, `docs/guides/agent-guide.md`.
  - `run_script description carries the four speed rules`: matches `/still runs? in Figma/`,
    `/load .*fonts? once/i`, `/do not await .* loop/i`, `/create_image/`, and its length is within
    15% of `OLD_LENGTH`.
- [x] **Step 3: Run them and see them fail.**
  - Run: `cd server && bun test src/instructions.test.ts`
  - Expected: FAIL, `Cannot find module './instructions'`.
- [x] **Step 4: Write both texts.** Replace the per-segment font rule with: collect every font,
      dedupe by `family|style`, then `await Promise.all(fonts.map((f) => figma.loadFontAsync(f)))`
      once, before any edit. In `index.ts` pass `{ instructions: RELAY_INSTRUCTIONS }` as
      `McpServer`'s second argument. Leaders and followers share `index.ts`, so both send it.
- [x] **Step 5: Run them and see them pass.**
  - Run: `cd server && bun test src/instructions.test.ts && bun run build`
  - Expected: PASS; `tsc` reports no errors.
- [x] **Step 6: Commit** `feat(server): agent rules on connect and faster-script guidance`.

### Task 2: Error hints [R-GUIDE-03]

**Files:**

- Create: `plugin/src/main/error-hints.ts`, `plugin/src/main/error-hints.test.ts`
- Modify: `plugin/src/main/code.ts` (the final `catch` of `handleRequest`)

**Interfaces:**

- Produces: `export const ERROR_HINTS: ReadonlyArray<{ match: RegExp; hint: (m: RegExpMatchArray) => string }>`
  and `export function withHint(message: string): string`. It returns
  `` `${message}\n\nNext step: ${hint}` `` for the first matching row, or the message unchanged.
  A message that already contains `Next step:` is returned as is.

- [x] **Step 1: Write the failing tests**, one per spec row, each asserting the original text
      stays and the hint is appended:
  - `not extensible` → hint mentions `node.type` and that text has no padding.
  - `Limited to 3 modes only` → hint contains `3 modes per collection` (the number echoed).
  - `Cannot call with documentAccess: dynamic-page` → hint contains `Async`.
  - `does not satisfy the allowedDomains` → hint contains `create_image`.
  - `Image is too large` → hint contains `4096`.
  - `unloaded font "Inter Bold"` → hint names `Inter Bold` and `fonts`.
  - `unknown message is unchanged`; `withHint is idempotent`.
- [x] **Step 2: Run them and see them fail.**
  - Run: `cd plugin && bun test src/main/error-hints.test.ts`
  - Expected: FAIL, module not found.
- [x] **Step 3: Implement** the table and `withHint`, and wrap `error.message` with `withHint` in
      `handleRequest`'s catch.
- [x] **Step 4: Run them and see them pass.**
  - Run: `cd plugin && bun test src/main/error-hints.test.ts && bun run typecheck`
  - Expected: PASS; zero type errors.
- [x] **Step 5: Commit** `feat(plugin): plain next steps for common Figma errors`.

### Task 3: A timeout that prevents duplicates [R-SCRIPT-01]

**Files:**

- Modify: `server/src/bridge.ts`, `server/src/bridge.test.ts`, `server/src/node.test.ts`

**Interfaces:**

- Produces: `export const REQUEST_TIMEOUT_MS = 180_000` and
  `export function timeoutMessage(requestType: string, requestId: string): string`.

- [x] **Step 1: Write the failing tests:**
  - `timeout message warns the work may continue`: contains `may still be running`, `inspect` and
    `before retrying`; for `run_script` it contains the request id; for `get_node` it does not.
  - `timed-out call rejects with timeoutMessage`: a fake socket that never answers, fake timers
    advanced by `REQUEST_TIMEOUT_MS`.
  - In `node.test.ts`: `follower sees the same timeout message`.
- [x] **Step 2: Run them and see them fail.**
  - Run: `cd server && bun test src/bridge.test.ts src/node.test.ts`
  - Expected: FAIL, `timeoutMessage` is not exported.
- [x] **Step 3: Implement** `timeoutMessage` and use it in `sendWithParams`' timer.
- [x] **Step 4: Run them and see them pass.**
  - Run: `cd server && bun test src/bridge.test.ts src/node.test.ts`
  - Expected: PASS.
- [x] **Step 5: Commit** `fix(server): a timeout says the script may still be running`.

### Task 4: One undo step per editing call [R-SCRIPT-02]

**Files:**

- Create: `plugin/src/main/undo.ts`, `plugin/src/main/undo.test.ts`
- Modify: `plugin/src/main/code.ts` (the `server-request` branch of `figma.ui.onmessage`)

**Interfaces:**

- Produces: `export function isEditingRequest(type: string): boolean` and
  `export async function withUndoStep<T>(type: string, run: () => Promise<T>, commit: () => void): Promise<T>`.
  It calls `commit` before `run` and again in `finally`, only when `isEditingRequest(type)`.

- [x] **Step 1: Write the failing tests:**
  - `run_script and create_frame are editing`; `get_node and get_prototype_connections are not`.
  - `editing call commits before and after` (commit called twice, in order around `run`).
  - `failed call still commits after` (`run` rejects; commit still called twice; error rethrown).
  - `read call never commits`.
- [x] **Step 2: Run them and see them fail.**
  - Run: `cd plugin && bun test src/main/undo.test.ts`
  - Expected: FAIL, module not found.
- [x] **Step 3: Implement** from `CAPABILITIES`. In `code.ts` call
      `withUndoStep(request.type, () => handleRequest(request), () => figma.commitUndo())`.
- [x] **Step 4: Run them and see them pass.**
  - Run: `cd plugin && bun test src/main/undo.test.ts && bun run typecheck`
  - Expected: PASS; zero type errors.
- [x] **Step 5: Commit** `feat(plugin): each editing call is one undo step`.

## Acceptance checks

- `bun test` passes in `server/` and `plugin/`; `bun run typecheck` reports zero errors.
- The live checks for these requirements run in 1b's last task, with the whole release.
