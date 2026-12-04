# Phase 1b: Files, versions, guide

[← Overview](00-overview.md) · Previous: [← 1a Guidance and errors](01a-guidance-errors.md) · Next:
[1c Built-in image and data tools →](01c-native-image-data.md)

## What changes for you

- An agent that pastes a key from a figma.com link, or types the file's name, still reaches the
  right file. The reply says which file it used.
- Photo uploads that hit Figma's "Unable to establish connection" blip retry on their own.
- `list_files` says which relay and plugin versions are running, and whether a file uses the
  stable or a Dev plugin, so "why is it acting old?" has an answer.
- One agent guide in the repo collects the workarounds that only lived in memory notes.

## Goal and scope

The rest of release 0.12.0, on the same branch as 1a, then the live check and ship.

- **In:** R-FILE-01, R-FILE-02, R-FILE-03, R-GUIDE-04, R-ENV-01, R-ENV-02.
- **Out:** the lasting file key (2b), image reuse and downscale (4a).

## Requirements

From the [spec](../../specs/2026-11-02-relay-reliability-requirements.md):

- **R-FILE-01** For eligible **reads** only, an unknown or stale key, or a file's name, falls back
  to the one file whose name matches (exactly as displayed first, then trimmed and any case) or
  to the only connected file, and the reply notes it. A supplied key that is not exactly a
  connected file's key is never forgiven for an edit. An omitted key still uses the only
  connected file for any call, edits included, unless exact routing is requested. A blank key is
  refused. Never guess between two.
- **R-FILE-02** Retry Figma's "Unable to establish connection" twice (2 s, then 5 s) on every
  relay image upload; report the retries.
- **R-FILE-03** `list_files` shows the server version, each plugin's version and build (stable, or
  Dev with slot and port), and warns on a mismatch.
- **R-GUIDE-04** `docs/guides/agent-guide.md`, grouped by task, each tip marked still needed or
  fixed.
- **R-ENV-01** ImageMagick and jq on this PC.
- **R-ENV-02** Time a 60-second script with Figma focused, behind a window, and minimised.

## Dependencies

1a on the branch (`RELAY_INSTRUCTIONS` gets the guide link and any minimised-window advice).

## Implementation notes

- **Server:** `server/src/bridge.ts`, `server/src/types.ts`, `server/src/follower.ts`,
  `server/src/leader.ts`, `server/src/tools.ts`, `server/src/versions.ts` (new).
- **Plugin:** `plugin/src/main/retry.ts` (new), `plugin/src/main/code.ts`,
  `plugin/src/ui/App.tsx`.
- **Docs:** `docs/guides/agent-guide.md` (new), `docs/README.md`.
- The file-lookup note travels as a `notice` field beside `data`, so a valid call's `data` keeps
  its shape (R-X-01). `renderResponse` turns it into one extra text block.

## Tasks

### Task 1: Forgiving file lookup for reads [R-FILE-01]

The fallback (a name match or the only connected file, with a notice) applies to the read
allowlist in `server/src/reads.ts` only. Every other request with a supplied key needs the exact
key of a file connected now; any other key, and a blank key, is refused with the connected files
listed. An omitted key is not a wrong key: with one file open, any request uses it, unless exact
routing is requested. The review rounds after this task added that limit; the tests below
cover reads, and `bridge.test.ts` covers the refusals.

**Files:**

- Modify: `server/src/bridge.ts`, `server/src/types.ts`, `server/src/follower.ts`,
  `server/src/leader.ts`, `server/src/tools.ts` (`renderResponse`)
- Test: `server/src/bridge.test.ts`, `server/src/node.test.ts`

**Interfaces:**

- Produces: `export function matchFile(files: ConnectedFile[], requested: string): { file?: ConnectedFile; notice?: string }`;
  `BridgeResponse.notice?: string`; `RPCResponse.notice?: string`. `renderResponse` appends
  `textBlock(notice)` when present.

- [x] **Step 1: Write the failing tests:**
  - `exact key wins` (no notice).
  - `unknown key with one file uses it and notes it`: the notice names the file and its key.
  - `unknown key matching one file name (any case) uses it`.
  - `two name matches pick nothing`; `unknown key with two files keeps the listing error`.
  - In `node.test.ts`: `notice survives the follower hop`.
- [x] **Step 2: Run them and see them fail.**
  - Run: `cd server && bun test src/bridge.test.ts src/node.test.ts`
  - Expected: FAIL, `matchFile` is not exported.
- [x] **Step 3: Implement.** `resolveConnection` returns `{ entry, notice? }` via `matchFile`;
      `sendWithParams` sets `resp.notice`; `/rpc` and `Follower` pass it through.
- [x] **Step 4: Run them and see them pass.**
  - Run: `cd server && bun test`
  - Expected: PASS, every existing test included.
- [x] **Step 5: Commit** `feat(server): find the file from a stale key or its name`.

### Task 2: Upload retries [R-FILE-02]

**Files:**

- Create: `plugin/src/main/retry.ts`, `plugin/src/main/retry.test.ts`
- Modify: `plugin/src/main/code.ts` (`create_image` and the HTML-import image creation)

**Interfaces:**

- Produces: `export const TRANSIENT_PATTERN = /Unable to establish connection to Figma/` and
  `export async function retryTransient<T>(run: () => T | Promise<T>, opts?: { delaysMs?: number[]; sleep?: (ms: number) => Promise<void> }): Promise<{ value: T; retries: number }>`.
  Default delays `[2000, 5000]`. On final failure it rethrows with `(after 3 attempts)` appended.

- [x] **Step 1: Write the failing tests:**
  - `succeeds on the second try and reports 1 retry`.
  - `gives up after three attempts and names them`.
  - `does not retry other errors` (one call only).
  - `waits 2000 then 5000` (recorded by an injected `sleep`).
- [x] **Step 2: Run them and see them fail.**
  - Run: `cd plugin && bun test src/main/retry.test.ts`
  - Expected: FAIL, module not found.
- [x] **Step 3: Implement.** Wrap each `figma.createImage` call; add `retries` to the
      `create_image` result only when it is above 0.
- [x] **Step 4: Run them and see them pass.**
  - Run: `cd plugin && bun test src/main/retry.test.ts && bun run typecheck`
  - Expected: PASS; zero type errors.
- [x] **Step 5: Commit** `feat(plugin): retry image uploads on Figma's connection blips`.

### Task 3: Versions in `list_files` [R-FILE-03]

**Files:**

- Create: `server/src/versions.ts`, `server/src/versions.test.ts`
- Modify: `plugin/src/ui/App.tsx` (socket URL), `server/src/bridge.ts` (`handleUpgrade` reads the
  query), `server/src/types.ts` (`ConnectedFile.pluginVersion?`, `ConnectedFile.build?`),
  `server/src/tools.ts` (`list_files`)

**Interfaces:**

- Produces: `export function versionWarnings(serverVersion: string, files: ConnectedFile[]): string[]`.
  The panel adds `pluginVersion=<VITE_FIGMA_DESIGN_RELAY_VERSION>` and `build=stable` or
  `build=dev:<slot>:<port>` to the WebSocket URL.

- [x] **Step 1: Write the failing tests:**
  - `same versions warn nothing`.
  - `mismatch names the file and both versions`.
  - `missing plugin version says the plugin is older than 0.12.0`.
  - Bridge: `query params land in listConnectedFiles()`.
- [x] **Step 2: Run them and see them fail.**
  - Run: `cd server && bun test src/versions.test.ts src/bridge.test.ts`
  - Expected: FAIL, module not found.
- [x] **Step 3: Implement.** `list_files` keeps its JSON array block unchanged and adds a second
      text block: `Relay server v<VERSION>` plus one line per warning.
- [x] **Step 4: Run them and see them pass.**
  - Run: `(cd server && bun test) && (cd plugin && bun run build)`
  - Expected: PASS; the plugin build succeeds.
- [x] **Step 5: Commit** `feat: list_files shows relay and plugin versions`.

### Task 4: Agent guide, machine tools, minimised-Figma timing [R-GUIDE-04, R-ENV-01, R-ENV-02]

**Files:**

- Create: `docs/guides/agent-guide.md`
- Modify: `docs/README.md` (link), `server/src/instructions.ts` (only if Step 3 says so)

- [x] **Step 1: Write the guide.** Group it by task (layouts, text and fonts, images, screenshots,
      HTML import, variables and plans). Include every tip from the memories the backlog names,
      each marked `still needed` or `fixed in v0.12.0`, with a "dropped because" line for any left
      out.
- [ ] **Step 2: Install the image tools, with the user's approval.** Ask first. Then
      `winget install ImageMagick.ImageMagick jqlang.jq`.
  - Run: `magick -version` and `jq --version`, in Git Bash and in PowerShell.
  - Expected: both print a version in both shells. Add both to the global CLAUDE.md machine list.
  - **Deferred (R-ENV-01).** Installing software needs the user's approval, which has not been
    given, so this step was not run and stays unchecked. ImageMagick and jq are still not
    installed. Phase 1c moves image work into the server, which reduces the need; ask the user
    before running it.
- [x] **Step 3: Time a 60-second script** with Figma focused, behind another window, and
      minimised. Record the three times in the guide. If minimised is more than 25% slower, add
      one line to `RELAY_INSTRUCTIONS` (the length test must stay green), so agents get the
      advice on connect.
- [x] **Step 4: Format and commit.**
  - Run: `bun run format && bunx prettier --check --ignore-unknown "docs/**/*"`
  - Expected: all files pass. Commit `docs: agent guide for working through the relay`.

### Task 5: Live check and ship release 1

- [ ] **Step 1: Run `live-figma-check`** in design, FigJam and Slides, and record each case in
      `live-check.md`:
  - A fresh Claude Code session shows the instructions under the relay's server entry, on the
    leader and through a follower.
  - A 300-text-node restyle script written to the new guidance finishes in under 30 s.
  - Each error hint appears once; trigger `not extensible` with `text.paddingTop = 1`.
  - Three scripts, then one Ctrl+Z removes only the third frame and a second only the second.
    Repeat with a script that throws after adding a frame. Repeat once in FigJam.
  - A stale key and a file name both reach the file through a follower, with the notice.
  - `list_files` shows versions with the stable and the Dev plugin open.
- [ ] **Step 2: Run `finish-task`.** Bump to 0.12.0, refresh CLAUDE.md facts, GPT-6.1-Sol review
      rounds, PR → `dev`, open `dev` → `main` for the user. Mark 1a and 1b done in the overview.

## Acceptance checks

- `bun test` passes in `server/` and `plugin/`; typecheck zero errors.
- `live-check.md` records every case in Task 5 as passed, with the tested commit.
- The release-1 PR is merged into `dev` after its review rounds.
