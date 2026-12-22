# Relay reliability and speed: overview

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task by task. Load this file
> plus the one phase file you are working on, not the whole folder. Steps use checkbox (`- [ ]`)
> syntax for tracking.

## Project

**Goal:** Long scripts never silently duplicate work, screenshots and big reads always fit, files
keep one identity, and agents get rules and errors that say what to do. Shipped in four releases.

**Architecture:** The leader's `Bridge` gains a job store, so a long call answers "still running"
instead of failing, and keeps the late result. The plugin gains a guarded `figma` (for cancel), an
edit queue (one editing call at a time per file) and a change recorder. Image work (tiles,
resizing, converting) runs on the relay server with jSquash, in a helper process.

**Tech stack:** TypeScript, Bun (tests, scripts), `@modelcontextprotocol/sdk`, `ws`, `zod`;
`@jsquash/png`, `@jsquash/jpeg`, `@jsquash/webp`, `@jsquash/resize` (from 1c); plugin built with
Vite; React panel. No other new runtime dependencies.

**Spec:** [requirements](../../specs/2026-11-02-relay-reliability-requirements.md) (the source of
every `R-…` id in these files), built from the
[backlog](../../specs/2026-11-02-relay-reliability-backlog.md).

### What you'll notice, release by release

- **Release 1 (0.12.0).** Agents write faster scripts and get errors in plain words with a next
  step. One Ctrl+Z undoes one whole script. A key copied from a figma.com link still finds the
  file. `list_files` shows which plugin version each file runs.
- **Release 2 (0.13.0).** Agents resize, crop and convert pictures, and ask big reads for only
  the fields they need, with nothing extra installed. Screenshots of tall pages come back as
  readable tiles, never a reply too big to read. A file keeps the same key after you restart the plugin or Figma. Agents can check a
  layout for overflow and overlaps without taking a screenshot.
- **Release 3 (0.14.0).** A long script no longer "times out" and gets re-sent, so no more
  duplicate frames. The agent is told "still running, job 42" and can check it, wait for it or
  cancel it. Two agents in one file take turns instead of mixing their edits. The panel shows the
  running script's progress.
- **Release 4 (0.15.0).** Each photo uploads once. Agents keep saved helpers and project notes in
  the file and find empty canvas space. HTML import reports what it skipped. The dashboard shows
  which tools fail and how often.

### Context (found 2026-11-02, `main` at `8dda8db`, v0.11.1)

- `bridge.ts` `sendWithParams` deletes the pending request at 180 s and rejects
  `"Request timed out (3 minutes)"`. The plugin keeps running and its late answer is dropped.
- The plugin's `figma.ui.onmessage` is `async`, so two editing requests interleave at every `await`.
- `runScript` (`script-runner.ts`) evaluates `(async () => {code})` through `evalDirect`. Scripts
  see the sandbox's `figma` through the realm's `with` scope.
- `getFileKey` (`code.ts`) falls back to a random `unsaved-…` key on every plugin run, because
  `figma.fileKey` is private-plugin only.
- `get_screenshot` returns `JSON.stringify(resp.data)` text, although `content.ts` already has
  `imageBlock`.
- The server sends no MCP `instructions` (`new McpServer({ name, version })` in `index.ts`).
- Reads report progress to the panel only (`read-progress.ts`, message `read-progress`,
  `PROGRESS_INTERVAL_MS = 200`).
- The follower's `/rpc` fetch aborts at 210 s (`follower.ts`). The leader answers `list_files`
  and `save_screenshots` itself in `leader.ts`.
- Nothing calls `figma.commitUndo()`.

## Decisions

| Topic                | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Releases             | One release = one feature branch, worktree and dev slot (`start-feature`), one PR → `dev`, a minor bump: 0.12.0, 0.13.0, 0.14.0, 0.15.0. Sub-phases (1a–1b, 1c–2b, 3a–3d, 4a–4d) are commits on their release's branch; 1c opens release 2's branch, stacked on release 1's.                                                                                                                                                                                                |
| Job id               | `jobId` is the bridge `requestId`. `nextId()` gains a per-process tag (`req-<hhmmss>-<n>-<tag4>`) so ids never repeat across restarts.                                                                                                                                                                                                                                                                                                                                      |
| Tracked tools        | Plugin request types `run_script`, `import_html_layers`, `render_diagram` (what `generate_diagram` sends) and `search_design_system`. `save_screenshots` stays untracked: it fans out into per-node `get_screenshot` calls that keep full resolution and do not send `fit`.                                                                                                                                                                                                 |
| Where jobs live      | Server: `JobStore` on the leader's `Bridge`. Plugin: `PluginJobs` (cancel tokens, running list) and `EditQueue`.                                                                                                                                                                                                                                                                                                                                                            |
| Leader-local tools   | `list_files`, `get_job`, `cancel_job` run in `Bridge.handleLocal`. `leader.ts` `/rpc` and `Node.sendWithParams` route them there instead of to the plugin.                                                                                                                                                                                                                                                                                                                  |
| Editing vs read      | `isEditingRequest(type)` is true for a `CAPABILITIES` entry whose `editors` exclude `"dev"` (plugin, `undo.ts`). Undo steps and the edit queue both use it.                                                                                                                                                                                                                                                                                                                 |
| Queue scope          | Reads never wait behind an editing job, even document-wide ones (spec open question 5). A read during a job may see half-finished work, and `get_job` says a job is running.                                                                                                                                                                                                                                                                                                |
| Images on the server | All image work (info, resize, crop, tiles, convert) runs on the relay server through 1c's `imageRunner`: jSquash (PNG, JPEG, WebP, resize; no AVIF) in short-lived helper child processes, one per step (decode, resize, encode), one call at a time, up to 40 million pixels (measured 2026-11-13). Built once in 1c and reused by 2a's tiles and 4a's downscale. Decided 2026-11-13, replacing the panel canvas, so it works with Figma closed and a crash drops no file. |
| Progress transport   | main → panel `job-progress` (throttled by `PROGRESS_INTERVAL_MS`, 200 ms = at most 5 a second) → WebSocket frame `relay-progress` → `Bridge`. Reads' `read-progress` travels the same way.                                                                                                                                                                                                                                                                                  |
| Defaults             | Wait limit 170 s; hard ceiling 15 min; stall 120 s; retention 30 min and 100 jobs per file; screenshot 2,000 px long side and 1.5 MB per image, 5 images or 6 MB per call; read page 150,000 chars. All exported constants.                                                                                                                                                                                                                                                 |
| Duplicated files     | A newcomer with the same file id takes a session key `<key>-w<4 random>`, the spec's per-session suffix, and writes nothing into the document. A permanent re-key is dropped: two windows of one file share one document, so a written id would move the first window's key too. A nonce check that gives a true duplicate its own lasting key is later work.                                                                                                               |
| Tool count           | +8: `process_image` (1c), `list_fonts`, `check_layout`, `get_job`, `cancel_job`, `script_helpers` (actions save, list, delete), `find_free_space`, `file_notes` (actions read, append, replace). 64 → 72.                                                                                                                                                                                                                                                                   |
| Dashboard history    | `~/.figma-design-relay/history.jsonl`, capped at 5 MB. It is the relay's own data, so the working-directory rule (which covers design assets) does not apply.                                                                                                                                                                                                                                                                                                               |
| HTML pages           | Each `.md` here has an `.html` page beside it, built by `node docs/superpowers/_src/build-folder-plan.mjs docs/superpowers/plans/2026-11-02-relay-reliability`. Tick steps in the markdown, then rebuild.                                                                                                                                                                                                                                                                   |
| Attribution          | Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`, as this repo's history does.                                                                                                                                                                                                                                                                                                                                                                    |

## Global constraints

- Bun for every repo command; never `npm` or `yarn`. LF line endings. Prettier via `bun run format`.
- The leader binds `127.0.0.1`. No new `allowedDomains`. No new runtime dependencies beyond 1c's
  four jSquash packages.
- Every call that is valid today keeps its result shape (R-X-01). Additions are opt-in fields or
  extra content blocks.
- A tool description's first sentence says where the relay is narrower than Figma's server; every
  error says what to do next (R-X-05).
- New tools follow `.claude/skills/add-mcp-tool`: schema, `rpcToArgs`, registration, dispatcher
  case, `CAPABILITIES`, README row, CLAUDE.md tool count, one live follower call.
- Job tracking, queueing and caching add at most 10 ms to a quick call, median (R-X-06).
- Write regex-bearing source with the Edit or Write tools, never a heredoc.
- Tests that delete anything use `mkdtemp` directories only.
- Each release ends with `live-figma-check` in every affected editor, then `finish-task`: facts,
  bump, GPT-6.1-Sol review rounds, PR → `dev`, and the `dev` → `main` PR left for the user.

## Review focus

The five situations the spec implies but no requirement spells out, most likely first. Each has a
test in the task that owns it.

1. **An agent re-sends a timed-out script out of habit, without `requestKey`.** Expected: the
   `running` answer tells it to call `get_job` first. Pinned in 3a Task 2
   (`running answer names get_job and the job id`).
2. **A script declares its own `relay`** (or uses `relay` as a variable name). Expected: it still
   runs. Pinned in 3b Task 2 (`script declaring const relay still runs`).
3. **The user edits by hand while a job runs.** Expected: undo stays one step per call, and the
   change record says it may include other people's edits. Pinned in 3c Task 2
   (`recorder ignores events after stop`, and the `note` text).
4. **The same stored file id arrives twice** (a duplicated file, or one file open in two windows).
   Expected: the newcomer takes a session key, writes nothing, and nothing mixes. Pinned in 2b Task 1
   (`connectionDecision rekeys a live duplicate`).
5. **The plugin is relaunched mid-job** (every Dev rebuild does this). Expected: the job reads
   `lost` within 5 s, or is re-attached if it is still running after the reconnect. Pinned in 3c
   Task 3.

## Phases

| #   | Phase                                                     | Summary                                                                                                           | Release | Status                                                                                           |
| --- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------ |
| 1a  | [Guidance and errors](01a-guidance-errors.md)             | Faster-script guidance, rules sent on connect, plain error hints, an honest timeout, one undo per call.           | 1       | done (0.12.0)                                                                                    |
| 1b  | [Files, versions, guide](01b-files-versions-guide.md)     | Find the file from a stale key or its name, retry uploads, versions in `list_files`, the agent guide.             | 1       | done (0.12.0) except R-ENV-01, deferred: installing ImageMagick and jq needs the user's approval |
| 1c  | [Built-in image and data tools](01c-native-image-data.md) | The server image toolkit (jSquash), `process_image` (resize, crop, convert, info) and `fields` on JSON reads.     | 2       | done (0.13.0)                                                                                    |
| 2a  | [Screenshots that fit](02a-screenshots.md)                | Screenshots sized to a budget, tall frames as tiles, returned as real images.                                     | 2       | done (0.13.0)                                                                                    |
| 2b  | [File key, fonts, layout check](02b-file-fonts-layout.md) | A file key that survives restarts, font preload and `list_fonts`, `check_layout`.                                 | 2       | done (0.13.0)                                                                                    |
| 3a  | [Job store](03a-job-store.md)                             | Server `JobStore`, a `running` answer instead of a timeout, `get_job`, `requestKey` against double runs.          | 3       | done (0.14.0)                                                                                    |
| 3b  | [Cancel and progress](03b-cancel-progress.md)             | A guarded `figma`, `relay.progress`, `cancel_job`, progress that keeps a healthy job alive.                       | 3       | done (0.14.0)                                                                                    |
| 3c  | [Queue, changes, restarts](03c-queue-changes-restarts.md) | One editing call at a time per file, a change record, lost and re-attached jobs, jobs on panel and status.        | 3       | done (0.14.0)                                                                                    |
| 3d  | [Live suite and ship](03d-live-suite.md)                  | Smoke scenarios for every job path, leader and follower, then release 0.14.0.                                     | 3       | done (0.14.0)                                                                                    |
| 4a  | [Scripts and images](04a-scripts-images.md)               | Saved helpers, upload once, fill an existing layer, size check and downscale.                                     | 4       | done (0.15.0)                                                                                    |
| 4b  | [Reads and canvas](04b-reads-canvas.md)                   | Paged reads, `find_free_space`, `file_notes`, learned plan limits.                                                | 4       | done (0.15.0)                                                                                    |
| 4c  | [HTML import](04c-html-import.md)                         | The relay serves its own html-to-figma serializer; images load, stacking and weights fixed, skipped CSS reported. | 4       | done (0.15.0)                                                                                    |
| 4d  | [Reliability dashboard and ship](04d-dashboard.md)        | Per-tool errors, durations, job states and duplicates prevented; release 0.15.0.                                  | 4       | done (0.15.0)                                                                                    |
