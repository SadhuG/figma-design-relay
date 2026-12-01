# Relay reliability and speed: requirements

Date: 2026-11-02 · Baseline: `main` at `8dda8db` (v0.11.1) · Status: draft for review

## 1. Purpose and scope

This turns the [reliability backlog](2026-11-02-relay-reliability-backlog.md) (items A1–A6, B1–B6,
C1–C8) and the agent-experience suggestions (D1–D8) into testable requirements. It says **what**
the relay must do and how we will know it does it. It does not fix the implementation; each
release gets its own folder plan (`docs/superpowers/plans/…/00-overview.md` plus phase files).

**In scope:** the MCP server (`server/`), the Figma plugin (`plugin/`), the dashboard, the agent
guidance the relay ships, the smoke harness, and setup on this PC.

**Out of scope:** Figma's own limits (plan limits, no plugin rollback, `figma.fileKey` being
private-plugin only), the upstream Bridge package, and agent-side tooling outside this repo.

### Sources and evidence

Numbers come from about 3,300 recorded relay calls in past Claude sessions, counted by Claude and
by Codex (GPT-6.1-Sol). Codex's deduplicated totals are used where both counted.

| Evidence                                    | Count |
| ------------------------------------------- | ----: |
| Replies too large to read (176 screenshots) |   196 |
| `run_script` timed out after 3 minutes      |    65 |
| Connection or wrong-file errors             |    61 |
| Python commands failed (now fixed)          |    34 |
| Agents cleaning up duplicate frames         |    29 |
| "Unable to establish connection to Figma"   |    23 |
| Confusing script errors (4 kinds)           |    24 |
| Screenshot calls in total                   |  ~780 |

### How to read a requirement

Each requirement has an ID (`R-<AREA>-NN`), a **release** (1–4, see §11), a **priority** (Must,
Should, Could), its **source** (backlog item and who proposed it), the **problem** it answers, the
**requirement** itself ("must" statements), and **acceptance** checks that decide it is done.
Defaults written as _(default N, tunable)_ are starting values to confirm in the release plan.

Areas: GUIDE agent guidance · SCRIPT script running · JOB script jobs · VIS screenshots and reads
· FILE files and connection · IMG images · CANVAS canvas helpers · CAP capabilities and import ·
OPS observability and testing · ENV this PC.

## 2. Cross-cutting requirements

These apply to every requirement below.

- **R-X-01 Compatibility.** An existing call that is valid today must keep working with the same
  result shape. New behaviour is opt-in or additive. A tool's name never changes.
- **R-X-02 Follower parity.** Every new tool and parameter must work the same through a follower
  (HTTP `/rpc`) as on the leader. Each release's live check includes one follower call per new path.
- **R-X-03 Editors.** Each new tool declares where it runs (design, FigJam, Slides, Dev Mode) in
  `plugin/src/main/capabilities.ts`, and refuses elsewhere with an error that says where it works.
- **R-X-04 Security.** The leader stays bound to `127.0.0.1`. No new network access in the plugin
  manifest. Any design asset or file the user asks the relay to write stays inside the working
  directory (`workspace-path.ts`). The relay's own data is the one exception: its dashboard
  history (`~/.figma-design-relay/history.jsonl`, R-OPS-01) lives in the relay's data folder, as
  the plan overview decided. Stored helper code and notes are data in the user's own file; the
  relay never fetches code.
- **R-X-05 Descriptions and errors.** A tool's first sentence says where it is narrower than
  Figma's own server. Every error says what to do next.
- **R-X-06 Overhead.** Tracking added for jobs, queueing or caching must add no more than 10 ms to
  a quick call (median, measured on the dashboard).
- **R-X-07 Tests and live checks.** Test-first for new behaviour. Each release passes the
  `live-figma-check` skill in every affected editor before its PR, and the GPT-6.1-Sol review gate.
- **R-X-08 Docs.** Each release updates the README tool list, `docs/reference/`, the CHANGELOG,
  CLAUDE.md's drifting facts, and the agent guide (R-GUIDE-04), and bumps the version.

## 3. Agent guidance (GUIDE)

### R-GUIDE-01 · Script guidance that prevents slow scripts

Release 1 · Must · Backlog A1 · both

**Problem.** Script length does not predict timeouts (138 to 10,029 characters timed out; 25,704
succeeded). The timed-out scripts waited on Figma inside loops and loaded fonts once per text
segment. The current `run_script` text tells agents to load fonts per segment and only says the
relay "times out after 3 minutes".

**Requirement.**

- The `run_script` description must state that a script still runs in Figma after the relay stops
  waiting, and that the agent must inspect the file (or the job, once R-JOB-02 ships) before
  re-running.
- It must tell agents to collect every font a script needs, dedupe the list, and load it once
  before any edits, using `Promise.all`.
- It must tell agents not to `await` once per item in loops over many nodes; batch lookups first.
- It must point web images at `create_image`, since `figma.createImageAsync(url)` is blocked.
- It must stay within the description's current length, give or take 15%.

**Acceptance.** A schema test asserts the four rules appear. In a live check, a 300-text-node
restyle script written to the new guidance finishes in under 30 s.

### R-GUIDE-02 · Rules sent to every agent on connect

Release 1 · Must · Suggestion D1 · Claude

**Problem.** The relay sends no MCP server instructions (`server/src/index.ts`). Agents in new
projects relearn the same gotchas, which today live only in scattered memory notes.

**Requirement.**

- The MCP server must send an `instructions` text at connection, at most 2,500 characters.
- It must cover: call `list_files` first; file keys can change (until R-FILE-04); prefer dedicated
  tools over `run_script`; load fonts once; check before re-running a timed-out script; save large
  screenshots to files (until R-VIS-01); use `create_image` for web images; and a link to the agent
  guide (R-GUIDE-04).
- The same text must be served by followers.

**Acceptance.** A test reads the server's `instructions` and checks length and the listed rules.
Live: a fresh Claude Code session shows the instructions under the relay's MCP server entry.

### R-GUIDE-03 · Script errors that say what to do

Release 1 · Must · Backlog A3 · both

**Problem.** Agents spent turns decoding Figma messages: `object is not extensible` (8),
`Limited to 1 modes only` (6), sync calls under `dynamic-page` (6), `allowedDomains` (4),
`Image is too large` (1).

**Requirement.** When a script or tool fails with one of these messages, the relay must keep
Figma's original text and add one plain next step:

| Figma says                                      | Relay adds                                                                                   |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `object is not extensible`                      | That property does not exist on this layer type; check `node.type` (text has no padding).    |
| `Limited to N modes only`                       | The file's Figma plan allows N modes per collection. Use a second collection, or upgrade.    |
| `Cannot call with documentAccess: dynamic-page` | Use the `…Async` version named in the message.                                               |
| `does not satisfy the allowedDomains`           | Scripts cannot fetch web images. Call `create_image` with the URL instead.                   |
| `Image is too large`                            | Figma's limit is 4096 px per side. Resize first, or let `create_image` downscale (R-IMG-03). |
| `unloaded font`                                 | Load that font first (named in the hint), or pass it in `fonts` (R-SCRIPT-03).               |

The table must live in one module, with a unit test per row.

**Acceptance.** Unit tests per row; one live check that triggers `not extensible`.

### R-GUIDE-04 · One agent guide in the repo

Release 1 · Should · Suggestion D-habits · Claude

**Problem.** Proven workarounds (HTML import fixes, screenshot decoding, the photo upload
pattern, helper preludes) sit in project memories that other projects cannot see.

**Requirement.** A guide at `docs/guides/agent-guide.md` must collect them, grouped by task
(building layouts, text and fonts, images, screenshots, importing HTML, variables and plans). Each
tip is marked "still needed" or "fixed in vX.Y" and is updated by every release that changes one.

**Acceptance.** The guide exists, R-GUIDE-02's instructions link to it, and every tip from the
memory notes listed in the backlog has an entry or a "dropped because" line.

## 4. Script running (SCRIPT)

### R-SCRIPT-01 · Timeout message that prevents duplicates

Release 1 · Must · Backlog A2 · both

**Problem.** "Request timed out (3 minutes)" reads as "failed". Agents re-ran scripts, creating
duplicates (29 recorded clean-ups).

**Requirement.** A timed-out call's error must say: Figma may still be running it; edits may
continue to appear; inspect the result (ids the agent planned to create, or the page) before
retrying; and do not re-run the same script blindly. For `run_script` it must include the request
id. Once R-JOB-01 ships, this message is replaced by the job response.

**Acceptance.** Bridge unit test with a fake socket that never answers asserts the message, on
the leader and through a follower.

### R-SCRIPT-02 · Each script is one undo step

Release 1 · Must · Suggestion D2 · Claude

**Problem.** A wrong or half-finished script is cleaned up layer by layer. The relay never calls
`figma.commitUndo()`, so undo history follows Figma's default grouping for a long-running plugin.

**Requirement.**

- The plugin must call `figma.commitUndo()` before and after every editing tool call, so one
  Ctrl+Z (Cmd+Z) undoes exactly that call's changes, no more and no less.
- Read-only tools must not create undo steps.
- If a call fails part-way, the changes it made must still form one undo step.
- This holds for calls that run one after another. Overlapping editing calls are serialized only
  from 0.14.0 (R-JOB-07, the EditQueue); until then, two editing calls that overlap in time can
  share one undo step.

**Acceptance.** Live check in a design file: run three scripts that each add a frame; one undo
removes only the third frame, a second undo only the second. Repeat with a script that throws
after adding a frame. Confirm in FigJam.

### R-SCRIPT-03 · Fonts loaded before the script starts

Release 2 · Should · Backlog B3 · Claude

**Requirement.**

- `run_script` must accept an optional `fonts` list of `{ family, style }` (at most 50).
- The plugin must load them all in parallel before the code runs, and report which failed with
  the closest available styles of that family (R-CANVAS-03).
- A font that fails to load must stop the script before any edit, unless `fontsOptional: true`.

**Acceptance.** Unit tests for the schema and the failure report; a live script that sets 200
text nodes with `fonts` passed runs with no in-script font loading.

### R-SCRIPT-04 · Saved helper library per file

Release 4 · Could · Backlog B4 · Claude

**Problem.** Sessions rebuilt the same helpers (frame, text, button) in every script, or hid them
in plugin data and evaluated them by hand.

**Requirement.**

- New calls to save, list and delete a named helper set in the current file (stored in the
  document's plugin data under the relay's namespace, at most 50,000 characters each).
- `run_script` must accept `use: ["<name>", …]`; the helpers' exports are in scope for the script.
- An error inside a helper must name the helper and line.
- Helpers must never be loaded from anywhere but the current file.

**Acceptance.** Unit tests for storage limits and scoping; live: save a helper, use it in two
scripts across a plugin restart.

## 5. Script jobs (JOB)

Release 3 delivers this area together. Terms: a **job** is one tracked tool call; its **state** is
`queued`, `running`, `done`, `failed`, `cancelled` or `lost`.

### R-JOB-01 · Every script is a job, and a timeout is not a failure

Release 3 · Must · Backlog C1 · both

**Problem.** 65 timeouts. When the server stops waiting it drops the request, the plugin keeps
going, and the result is thrown away.

**Requirement.**

- Every `run_script` call must get a job id at dispatch, recorded on the leader.
- If the call is still running at the wait limit _(default 170 s, tunable)_, the tool must return
  a normal, non-error result: `{ state: "running", jobId, elapsedMs, progress? }` and a sentence
  telling the agent to check the job before doing anything else to the same nodes.
- The plugin's eventual result must be stored against the job, not discarded.
- Other long tools (`import_html_layers`, `save_screenshots`, `generate_diagram`,
  `search_design_system` with `allPages`) should use the same mechanism.

**Acceptance.** Unit tests with a slow fake plugin: the tool returns `running` with a job id; the
late result is stored. Live: a script that waits 200 s returns `running`, then its result is
fetched with R-JOB-02.

### R-JOB-02 · Check a job and fetch its result

Release 3 · Must · Backlog C1 · both

**Requirement.**

- A new tool `get_job` must return a job's state, timings, progress, and, once finished, its
  result or error exactly as the original call would have returned it.
- It must accept `waitMs` _(default 0, max 60,000)_ to wait for the job to finish before answering.
- With no id, it must list recent jobs for a file (id, tool, state, age, short code preview).
- Finished jobs must be kept for _(default 30 minutes and the last 100 per file, tunable)_, then
  answer "expired" with the time they finished.

**Acceptance.** Unit tests for each state, `waitMs`, listing and expiry; follower round trip test.

### R-JOB-03 · The same request never runs twice

Release 3 · Must · Backlog C1 · both

**Requirement.**

- `run_script` (and every job-tracked tool) must accept an optional `requestKey` chosen by the
  agent.
- A second call with the same key and file within the retention window must not run again; it
  returns the existing job's state or result, marked `duplicate: true`.
- The same key with different code must be refused with an error.
- The description must tell agents to set a `requestKey` on any script that creates layers.

**Acceptance.** Unit tests for repeat, mismatch and expiry; live: sending the same frame-creating
script twice yields one frame.

### R-JOB-04 · Cancel a job

Release 3 · Must · Backlog C2 · both

**Problem.** Nothing can stop a script once sent.

**Requirement.**

- A new tool `cancel_job` must mark a queued job cancelled (it never starts) and signal a running
  one to stop.
- A running script must stop at its next call into the `figma` API, which throws
  `Cancelled by request`. The plugin must provide this by running the script with a guarded
  `figma` in scope; the guard must keep `figma.mixed` and other constants identical and bind
  methods to the real `figma`.
- The cancelled job's result must list what it had changed (R-JOB-06) and say the changes remain
  and can be undone in one step (R-SCRIPT-02).
- Limit, stated in the description: property writes on nodes the script already holds can run
  until the next `figma.*` call; a script that never calls `figma` again runs to the end.

**Acceptance.** Unit test of the guard (constants, `this` binding, throw after cancel). Live: a
script creating 500 frames one by one is cancelled after about 2 s and stops within one
iteration; undo removes what it made. The live check must confirm a guarded `figma` resolves
inside the direct eval (`eval-direct.ts`).

### R-JOB-05 · Progress keeps a healthy job alive

Release 3 · Should · Backlog C3 · both

**Requirement.**

- Scripts must be able to report progress (`relay.progress(done, total, note?)`), passed in
  alongside `figma`. Long built-in tools report it automatically, as reads already do for the
  panel (`read-progress.ts`).
- Progress must travel plugin → panel → server at most 5 times a second and show in `get_job`,
  the panel and the dashboard.
- The leader's hard ceiling for a job _(default 15 minutes, tunable)_ must be extended only while
  progress arrives; with no progress for _(default 120 s)_ it is reported as `stalled` (still
  running, still cancellable).
- The follower's HTTP wait (`AbortSignal.timeout(210_000)` in `follower.ts`) must always end after
  the leader's wait limit, so a follower never gives up before the leader answers `running`.

**Acceptance.** Unit tests for throttling, stall detection and the follower/leader timing order;
live: a 6-minute script that reports progress completes as one job.

### R-JOB-06 · What a job changed

Release 3 · Should · Backlog C4 · Claude

**Requirement.**

- Each editing job must record the ids of nodes it created, changed and removed, capped at
  _(default 2,000 ids, then a count)_.
- The record must appear in the job's result, including on failure and cancel.
- Collection must work under `documentAccess: "dynamic-page"`, which requires
  `loadAllPagesAsync` before document-wide change events. The plan must choose between page-level
  `nodechange` events on the pages a job touches and a one-off `loadAllPagesAsync`, and measure
  its cost.

**Acceptance.** Unit tests for the cap and summary; live: a script that creates 3, changes 2 and
deletes 1 node reports exactly those, and a cancelled job reports its partial set.

### R-JOB-07 · One script at a time per file

Release 3 · Must · Suggestion D4 · Claude

**Problem.** The plugin's message handler is `async` (`code.ts`, `figma.ui.onmessage`), so two
agents' scripts on one file interleave whenever either waits. In the Lavish work, three agents
built in one file at once.

**Requirement.**

- Editing calls to the same file must run one at a time, in arrival order. Read-only calls may run
  alongside.
- Calls to different files must not block each other.
- A queued job reports `queued` with its position; the queue wait counts toward the wait limit and
  the answer is `queued`/`running` with a job id, never a timeout.
- The dashboard and panel must show the running job's agent and the queue length.

**Acceptance.** Unit test: two scripts that each await between writes produce non-interleaved
writes. Live: two agents send scripts to one file; both finish, in order, with no interleaving.

### R-JOB-08 · Jobs survive restarts honestly

Release 3 · Must · Backlog C1 · both

**Requirement.**

- If the plugin closes, reloads or disconnects while a job runs, the job must become `lost` with
  the reason, and what it had changed so far if known.
- If the leader restarts or hands over, unfinished jobs must be reported as `lost` by the new
  leader on request, never silently forgotten. (Durable job storage across restarts is not
  required.)
- When the plugin reconnects, it must tell the leader about any job still running in it, so the
  job is re-attached rather than lost.

**Acceptance.** Unit tests for each transition; live: closing the plugin mid-script makes the job
`lost` within 5 s.

## 6. Screenshots and reads (VIS)

### R-VIS-01 · Screenshots come back as images

Release 2 · Must · Backlog B1 · both

**Problem.** The largest single failure: 176 oversized screenshots, one 3.4 million characters.
`get_screenshot` returns base64 inside JSON text (`renderResponse` in `tools.ts`), although
`content.ts` already defines an image block.

**Requirement.**

- `get_screenshot` must return each image as an MCP image block, with a short text block of
  metadata (node id, name, size, scale).
- Each image must fit a budget _(default long side ≤ 2,000 px and ≤ 1.5 MB, tunable)_; the relay
  lowers the scale to fit and reports the scale used.
- A frame taller than 3× its width (or above the budget at scale 0.5) must be split into tiles in
  reading order, each labelled `tile 2 of 5`.
- Above a total budget per call _(default 5 images or 6 MB)_, the relay must save the files with
  `save_screenshots`' logic and return their paths plus one small preview.
- `format: "SVG"` and `"PDF"` keep returning text or a file path.
- The old shape must remain available with `raw: true` for callers that decode it (R-X-01).
- This changes `get_screenshot`'s default result shape in 0.13.0: a planned, accepted exception
  to R-X-01. `raw: true` keeps the old JSON shape for callers that need it.

**Acceptance.** Unit tests for scaling, tiling and the fallback; live: a 1440×9000 homepage
returns readable tiles and no reply exceeds the budget.

### R-VIS-02 · Large reads in pages

Release 4 · Should · Backlog B6 · Codex

**Requirement.** `get_design_context`, `get_document` and `get_metadata` must stop at a size
budget _(default 150,000 characters)_ and return a `cursor` for the next page, instead of
truncating at 200,000 characters. A page must end on a whole node. Passing `cursor` continues the
same snapshot or says the document changed.

**Acceptance.** Unit tests on a synthetic 5,000-node tree; live on the largest page in the brand
file.

### R-VIS-03 · Layout check without a screenshot

Release 2 · Should · Suggestion D3 · Claude

**Problem.** Most of about 780 screenshots were taken only to confirm a change worked.

**Requirement.** A new tool `check_layout` must inspect a node and its descendants and return a
list of findings, each with node id, name, kind and a one-line explanation:

- text that overflows or is clipped by its frame, or has an auto-resize mismatch
- unintended overlaps between siblings in a non-auto-layout frame (over a threshold)
- children outside their parent's bounds where the parent clips content
- fonts missing in the file, and mixed fonts where a style is applied
- empty frames and zero-size or invisible-but-exported layers
- hard-coded colours where a variable or style with the same value exists (optional, `deep: true`)

It must cap findings _(default 200)_, run on at least 5,000 nodes in under 10 s, and change
nothing.

**Acceptance.** Unit tests per finding kind on fixtures; live on a wireframe with planted issues
finds each one and nothing else.

## 7. Files and connection (FILE)

### R-FILE-01 · Find the right file even with an unknown key

Release 1 · Must · Backlog A5 · both

**Requirement.** The fallback is for **reads only**. When a read names a `fileKey` the relay
doesn't know (unknown or stale, or a file's name):

- if the value matches one connected file's name, use that file and add a note to the result
  naming the file used. A file whose name matches exactly as displayed is preferred; otherwise
  names compare trimmed and case-insensitive, and two files that still tie match nothing;
- else, if exactly one file is connected, use it, with the note;
- else, keep today's error listing connected files (`bridge.ts`).

A **supplied** `fileKey` that is not exactly a connected file's key is never forgiven for an
edit, or anything else that changes the file or the editor: it is refused with the connected
files listed. An **omitted** `fileKey` is not a wrong key: with exactly one file connected, any
call, edits included, uses that file (unless the call asks for exact routing). A blank
`fileKey` is refused for every call. The relay must never pick a file when two or more could
match.

**Acceptance.** Unit tests for each branch, on the leader and through a follower.

### R-FILE-02 · Retry transient Figma upload failures

Release 1 · Must · Backlog A4 · Claude

**Requirement.** When creating an image fails with Figma's "Unable to establish connection to
Figma after 10 seconds", the plugin must retry twice, waiting 2 s and then 5 s, before reporting
the failure. The result reports retries used. Other errors are not retried. The same retry wraps
any relay-initiated image upload (`create_image`, HTML import images, helper uploads).

**Acceptance.** Unit test with an injected failing uploader; the final error names the attempts.

### R-FILE-03 · Versions shown in `list_files`

Release 1 · Should · Suggestion D8 · Claude

**Requirement.** `list_files` must report the server version, and for each file the plugin's
version and whether it is the stable or a Dev build (with the Dev slot name and port). It must
warn when plugin and server versions differ.

**Acceptance.** Unit test for the mismatch warning; live with the stable and one Dev plugin.

### R-FILE-04 · A file key that survives restarts

Release 2 · Must · Backlog B2 · both

**Problem.** Every file uses a random `unsaved-…` key that changes on reconnect, because
`figma.fileKey` is only given to private plugins (`getFileKey` in `code.ts`). Saving the file in
Figma does not help.

**Requirement.**

- On first connect the plugin must store a relay id in the document's plugin data and use it as
  the file key from then on, across plugin restarts and Figma restarts.
- A duplicated Figma file carries the same stored id; when two connected files report the same
  id, the relay must tell them apart (append a suffix to the newer one and warn) rather than mix
  them up.
- In files the user cannot edit, fall back to today's session key and say so in `list_files`.
- Keys already handed out this session keep working until the plugin closes.

**Acceptance.** Unit tests for duplicates and read-only fallback; live: reconnect and restart
Figma, the key is unchanged; duplicate the file, both connect with distinct keys.

## 8. Images (IMG)

### R-IMG-01 · Upload each image once per file

Release 4 · Should · Backlog B5 · both

**Requirement.** The relay must remember, per file, the image hash for each uploaded source
(file path plus modified time, or URL, or a hash of the bytes) and reuse it instead of uploading
again, for the life of the connection. `create_image` reports `reused: true`.

**Acceptance.** Unit test; live: placing the same photo 20 times uploads once.

### R-IMG-02 · Fill an existing layer with an image

Release 4 · Should · Backlog B5 · both

**Requirement.** `create_image` must accept `targetNodeId` to set the image as the fill of an
existing shape or frame, with the chosen fit mode, keeping its other fills unless
`replaceFills: true`.

**Acceptance.** Unit test for fills handling; live on a rectangle and a frame.

### R-IMG-03 · Size check and downscale before upload

Release 4 · Should · Backlog A3 · both

**Requirement.** Before sending an image to the plugin, the server must read its dimensions; if a
side exceeds 4096 px it must downscale (keeping aspect ratio) when `downscale` is true (the
default), else refuse with the size and the limit. The result reports the original and final
size.

**Acceptance.** Unit tests with a 6000 px fixture; live upload of the same file.

## 9. Canvas helpers (CANVAS)

### R-CANVAS-01 · Find free space on a page

Release 4 · Could · Suggestion D6 · Claude

**Requirement.** A new tool `find_free_space` must return a position on a page (or inside a
section) where a box of a given size fits without overlapping existing top-level content, with a
gap _(default 200 px)_, preferring right of, below, or near a given node. It changes nothing.

**Acceptance.** Unit tests on synthetic layouts; live: three placements in a busy page never
overlap.

### R-CANVAS-02 · Project notes kept in the file

Release 4 · Could · Suggestion D7 · Claude

**Requirement.** New calls to read and update short notes stored in the file (document plugin
data, at most 20,000 characters): what was built, where (node ids and names) and its status. Each
entry records the time and agent. `list_files` says when a file has notes.

**Acceptance.** Unit tests for limits; live: notes written in one session are read in a fresh one.

### R-CANVAS-03 · Remembered font list

Release 2 · Should · Suggestion D5 · Claude

**Requirement.** The plugin must load the available-font list once per connection and answer
"is this font available?" and "which styles does this family have?" from it, through a new tool
`list_fonts` (filter by family) and inside R-SCRIPT-03's failure report. It refreshes on request.

**Acceptance.** Unit test for lookup; live: second query answers in under 100 ms.

## 10. Capabilities, import, observability, setup

### R-CAP-01 · Plan limits known before editing

Release 4 · Should · Backlog C5 · Codex

**Requirement.** `whoami` (or `list_files`) must report limits that scripts commonly hit, learned
by probing once per file or from the first refusal and remembered for the connection: variable
modes per collection first. R-GUIDE-03's message names the remembered limit.

**Acceptance.** Live on the brand file reports 1 mode per collection.

### R-CAP-02 · HTML import fidelity

Release 4 · Could · Backlog C6 · both

**Requirement.**

- Each problem in the HTML-import memory must be re-tested on the current build and recorded in the
  agent guide as fixed or still open: image fills, stacking order, font weights, polygon fills,
  gradients, pseudo-elements, transforms, text width.
- Still-open problems that the importer can solve (image formats beyond `intArr`, stacking order)
  must be fixed.
- `import_html_layers` must return a list of unsupported CSS features it skipped, with counts.

**Acceptance.** A fixture page exercising each feature imports with the listed problems fixed or
reported.

### R-OPS-01 · Reliability panel on the dashboard

Release 4 · Should · Backlog C7 · Claude

**Requirement.** The dashboard must show, per tool for the current session and the last 7 days:
calls, errors by kind (timeout, not connected, plugin error, validation), median and slowest
duration, jobs running, queued, stalled, lost, and duplicates prevented (R-JOB-03). History is
kept in a small local file in the relay's data folder, capped _(default 5 MB)_.

**Acceptance.** Render tests (`render.js`); live: the panel matches a scripted run of known calls.

### R-OPS-02 · Live checks for the new paths

Release 3 · Must · Backlog C8 · Claude

**Requirement.** The smoke harness (`server/.smoke/`) must script, against real Figma: timeout →
`running` → `get_job` result; repeat with the same `requestKey`; cancel; queueing two agents;
plugin close → `lost`; a 1440×9000 screenshot; reconnect keeps the file key; one undo per script.
Each runs on the leader and through a follower.

**Acceptance.** The suite passes on the release candidate and its output is recorded in the PR.

### R-ENV-01 · Image tools on this PC

Release 1 · Should · Backlog A6 · both

**Requirement.** Install ImageMagick and jq (`winget`), confirm `magick -version` and `jq
--version` from Git Bash and PowerShell, and record them in the global CLAUDE.md's machine list.

**Acceptance.** Both commands work in a fresh agent session.

### R-ENV-02 · Does a minimised Figma slow scripts?

Release 1 · Could · Suggestion D-habits · Claude

**Requirement.** Time the same 60-second script with Figma focused, behind another window, and
minimised. If minimised is more than 25% slower, add the advice to R-GUIDE-02 and the panel.

**Acceptance.** Timings recorded in the agent guide.

## 11. Releases

| Release | Theme          | Requirements                                                              |
| ------- | -------------- | ------------------------------------------------------------------------- |
| 1       | Quick wins     | R-GUIDE-01–04, R-SCRIPT-01–02, R-FILE-01–03, R-ENV-01–02                  |
| 2       | Daily friction | R-VIS-01, R-VIS-03, R-FILE-04, R-SCRIPT-03, R-CANVAS-03                   |
| 3       | Script jobs    | R-JOB-01–08, R-OPS-02                                                     |
| 4       | Polish         | R-SCRIPT-04, R-VIS-02, R-IMG-01–03, R-CANVAS-01–02, R-CAP-01–02, R-OPS-01 |

New tools across all releases: `get_job`, `cancel_job`, `check_layout`, `list_fonts`,
`find_free_space`, helper-library and notes calls (count settled in each plan; each follows the
`add-mcp-tool` skill).

## 12. Traceability

| Backlog / suggestion   | Requirements         |
| ---------------------- | -------------------- |
| A1 script guidance     | R-GUIDE-01           |
| A2 timeout message     | R-SCRIPT-01          |
| A3 error translations  | R-GUIDE-03, R-IMG-03 |
| A4 upload retries      | R-FILE-02            |
| A5 file lookup         | R-FILE-01            |
| A6 image tools         | R-ENV-01             |
| B1 screenshots         | R-VIS-01             |
| B2 file identity       | R-FILE-04            |
| B3 font preload        | R-SCRIPT-03          |
| B4 helper library      | R-SCRIPT-04          |
| B5 image reuse         | R-IMG-01, R-IMG-02   |
| B6 paged reads         | R-VIS-02             |
| C1 script jobs         | R-JOB-01, 02, 03, 08 |
| C2 cancel              | R-JOB-04             |
| C3 progress            | R-JOB-05             |
| C4 change record       | R-JOB-06             |
| C5 plan preflight      | R-CAP-01             |
| C6 HTML import         | R-CAP-02             |
| C7 dashboard           | R-OPS-01             |
| C8 live checks         | R-OPS-02             |
| D1 rules on connect    | R-GUIDE-02           |
| D2 one undo per script | R-SCRIPT-02          |
| D3 layout check        | R-VIS-03             |
| D4 one script per file | R-JOB-07             |
| D5 font list           | R-CANVAS-03          |
| D6 free space          | R-CANVAS-01          |
| D7 notes in file       | R-CANVAS-02          |
| D8 versions            | R-FILE-03            |
| Habits                 | R-GUIDE-04, R-ENV-02 |

## 13. Open questions

1. **Undo grouping** (R-SCRIPT-02): confirm live how Figma groups a long-running plugin's edits
   today and that `commitUndo` before and after gives exactly one step per call.
2. **Guarded `figma`** (R-JOB-04): confirm a parameter named `figma` shadows the sandbox's scope
   proxy inside the direct eval without breaking any API.
3. **Image budget** (R-VIS-01): the largest image Claude Code and Codex accept per block; set the
   default from that.
4. **Change record cost** (R-JOB-06): page events versus `loadAllPagesAsync` on the brand file.
5. **Queue scope** (R-JOB-07): should reads that walk the whole document also wait behind an
   editing job, to avoid reading half-finished work?
6. **Retention** (R-JOB-02): are 30 minutes and 100 jobs per file enough for subagent fan-outs?
7. **Tool budget:** five or more new tools grows the list past 70; consider folding the helper and
   notes calls into one tool each with an `action` parameter.
