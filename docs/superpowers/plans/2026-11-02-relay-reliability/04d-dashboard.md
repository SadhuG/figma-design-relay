# Phase 4d: Reliability dashboard and ship

[← Overview](00-overview.md) · Previous: [← 4c HTML import](04c-html-import.md)

## What changes for you

- The relay's status page gets a reliability table. For each tool you can see how often it was
  called, how often it failed and why, how slow it was, and how many duplicate runs were
  prevented, for today and for the last 7 days.
- If an update makes something worse, it shows up there right away. Nobody has to dig through old
  transcripts.

## Goal and scope

Per-tool reliability on the dashboard for this session and the last 7 days, then release 0.15.0.
Same branch as 4a.

- **In:** R-OPS-01.
- **Out:** any charts beyond the table; sending the history anywhere.

## Requirements

From the [spec](../../specs/2026-11-02-relay-reliability-requirements.md):

- **R-OPS-01** Per tool, this session and the last 7 days: calls, errors by kind (timeout, not
  connected, plugin error, validation), median and slowest duration, jobs running, queued,
  stalled and lost, and duplicates prevented. History in a small local file, capped at 5 MB.

## Dependencies

4a–4c on the branch; 3c's per-file jobs in `status()`.

## Implementation notes

- **Server:** `server/src/history.ts` (new), `server/src/activity.ts`, `server/src/leader.ts`,
  `server/dashboard/render.js`, `server/dashboard/dashboard.js`, `server/dashboard/dashboard.css`.
- The history file is `~/.figma-design-relay/history.jsonl` (overview decision). It is local
  only, and nothing is sent anywhere.

## Tasks

### Task 1: History file [R-OPS-01]

**Files:**

- Create: `server/src/history.ts`, `server/src/history.test.ts`
- Modify: `server/src/activity.ts` (append each finished call)

**Interfaces:**

- Produces: `export type ErrorKind = "timeout" | "not-connected" | "plugin" | "validation"`;
  `export function classifyError(message: string): ErrorKind`;
  `export interface ToolStats { tool: string; calls: number; errors: Record<ErrorKind, number>; medianMs: number; slowestMs: number; duplicates: number }`;
  `export class CallHistory { constructor(path: string, opts?: { maxBytes?: number; now?: () => number }); append(e: { at: number; tool: string; ms: number; errorKind?: ErrorKind; duplicate?: boolean }): void; summary(sinceMs: number): ToolStats[] }`.
  The default path is `~/.figma-design-relay/history.jsonl`; `maxBytes` is 5,000,000 and the
  oldest half is dropped when full.

- [x] **Step 1: Write the failing tests** (in a `mkdtemp` directory only):
  - `appends and summarises per tool`; `classifies each kind`;
    `trims past maxBytes`; `7-day window excludes older`.
- [x] **Step 2: Run them and see them fail.**
  - Run: `cd server && bun test src/history.test.ts`
  - Expected: FAIL, module not found.
- [x] **Step 3: Implement** `CallHistory` and hook it into `activity.ts`.
  - From 3a's final review: a tracked call is logged when its **job** finishes, with the job's
    real outcome and duration. It is not logged at its 170 s `running` answer, which today
    shows as a 170 s "ok".
  - `running` answers and duplicates are counted separately, so per-tool error rates and
    durations stay true.
  - Add the test `a job answered running is logged once, when it settles`.
- [x] **Step 4: Run them and see them pass.**
  - Run: `cd server && bun test`
  - Expected: PASS.
- [x] **Step 5: Commit** `feat(server): call history`.

### Task 2: Dashboard panel [R-OPS-01]

**Files:**

- Modify: `server/dashboard/render.js`, `server/dashboard/render.test.ts`,
  `server/dashboard/dashboard.js`, `server/dashboard/dashboard.css`, `server/src/leader.ts`
  (`status()` gains `reliability: { session: ToolStats[]; week: ToolStats[] }` and job counts by
  state)

**Interfaces:**

- Consumes: `CallHistory.summary` (Task 1); per-file `jobs` (3c Task 4).

- [x] **Step 1: Write the failing render tests:**
  - `table lists calls, errors by kind, median and slowest per tool`.
  - `job states and duplicates prevented shown`.
  - `empty history shows "no calls yet"`.
- [x] **Step 2: Run them and see them fail.**
  - Run: `cd server && bun test dashboard/render.test.ts`
  - Expected: FAIL on the new cases.
- [x] **Step 3: Implement** the panel in the dashboard's existing style.
- [x] **Step 4: Run them and see them pass.**
  - Run: `cd server && bun test && bun run build`
  - Expected: PASS; no type errors.
- [x] **Step 5: Commit** `feat(dashboard): reliability panel`.

### Task 3: Live check and ship release 4

- [x] **Step 1: Run `live-figma-check`** and record each case in
      [`2026-12-23-release-4-live-check.md`](../../../reference/2026-12-23-release-4-live-check.md)
      (its "Not run" section lists the cases left out, and why):
  - A helper is saved and used in two scripts across a plugin restart.
  - The same photo placed 20 times uploads once; a 6000 px image is downscaled; a rectangle and a
    frame are filled through `targetNodeId`.
  - A paged read of the brand file's biggest page joins up whole.
  - Three `find_free_space` placements on a busy page never overlap.
  - Notes written in one session are read in a fresh one.
  - `whoami` reports 1 mode per collection on the brand file.
  - The fidelity fixture imports as recorded in 4c.
  - The dashboard matches a scripted run of known calls.
  - One follower call for each new tool.
  - From 4d's final review:
    - **Scripted run:** quick reads, one plugin error, one call with no plugin, one with several
      files and no fileKey, one bad `/rpc` input from a follower, one `requestKey` repeat, and
      one `run_script` past the wait limit that settles later: the Session row's counts, error
      kinds, median and slowest, answered running, duplicates prevented and error rate.
    - **Jobs now:** close the plugin while a job runs (running, then lost), and a job silent
      for 2 minutes (stalled).
    - **History:** a relay restart keeps the 7-day view and empties Session; a leader handover
      appends to the same file; `history.jsonl` on 1994 and `history-dev-<port>.jsonl` on a dev
      slot hold only tool names, durations, kinds and the version; a blocked history folder
      leaves tool calls working, shows the warning, and clears it once writable.
    - **Browser:** the Session / Last 7 days switch by keyboard and mouse across several polls,
      table scroll at phone width, light and dark, no CSP errors.
  - From 4a's final review:
    - **Hash reuse:**
      - The same path placed twice answers `reused: true`.
      - After a save and reopen, `getImageByHash` still works, or `image-missing` triggers one resend.
    - **Cross-file hash:**
      - A hash from file A passed to file B: does `getImageByHash` return null?
      - Does the fill render for a second viewer?
    - **`targetNodeId`:**
      - a rectangle (appends) and a frame;
      - text with mixed fills, refused without `replaceFills` and taken with it;
      - a group or page, refused;
      - a layer inside an instance;
      - one undo removes the fill.
    - **Shrinking:**
      - 6000 px PNG, JPEG and WebP: `finalSize`, the time, and the size of the PNG made from WebP;
      - a portrait JPEG with EXIF Orientation 6 lands upright, which also shows whether Figma
        honours EXIF on unshrunk images;
      - an 8064×6048 photo is refused before any helper starts;
      - a GIF over 4096 px is refused;
      - `downscale: false` on a cached oversized image is refused;
      - 3–5 oversized images in parallel: the runner queue and its deadline.
    - **Mixed versions:**
      - a plugin built before 4a, repeating `create_image`: one fallback, then bytes;
      - a leader from before 4a with a new follower, repeating `create_image`.
    - **Helpers:**
      - save, list and delete in design, FigJam and Slides;
      - in Dev Mode, `list` works and save is refused;
      - three 50,000-character helpers, plus one 50,000-character helper in non-ASCII text, to test
        Figma's 100 kB entry limit and its message;
      - an error line number (does Figma's engine honour `//# sourceURL`?);
      - `cancel_job` while a helper loops with 20 ms pauses;
      - `list` answers while a long script holds the queue;
      - the stable plugin and a Dev plugin don't see each other's helpers.
    - **Follower:**
      - a `create_image` hash hit with `targetNodeId`;
      - `script_helpers save`;
      - `run_script` with `use`.
  - From 4b's final review:
    - **Paged reads:**
      - the brand file's biggest page, joined, equals one whole read at 9eb31fe; also through a
        follower;
      - `get_document` with `fields` is one whole read, timed against 9eb31fe, and still answers
        while a person drags a layer on that page;
      - small-page read time on a library-heavy file, against 9eb31fe;
      - a cursor goes stale after a person's edit, a collaborator's edit, Ctrl+Z of a relay edit
        and a relay `set_solid_fill`, but not after an edit on another page or a `file_notes`
        append;
      - a read during a running `run_script` hands out no cursor and says an edit is running;
      - an edit on a non-current, loaded page stales its cursor;
      - progress reaches 100 in a background tab.
    - **`get_design_context` in parts:** the screenshot comes with part 1 only, "More:" appears,
      assets export per part, `depth` is kept, cut blocks are named, and a multi-selection over the
      budget notes the first root.
    - **Mixed versions:** an older stable leader on 1994 with the new plugin answers whole reads
      and logs one unknown frame per notes change.
    - **`find_free_space`:** on a page, with `nearNodeId`, with `prefer: "below"`, in a section
      (feed `relativeX`/`relativeY` to `create_frame`), in FigJam and Dev Mode, and its time on a
      page with thousands of top-level layers.
    - **`file_notes`:** read, append and replace in design, FigJam and Slides; Dev Mode reads and
      refuses append; the agent label arrives through leader and follower; `hasNotes` flips in
      `list_files` without a reconnect and survives a relaunch and a rekey; Ctrl+Z after an
      append; stable and Dev plugins keep separate notes.
    - **Plan limits:** a real Starter-plan `addMode` refusal matches and its hint reads well;
      `whoami` keeps the limit after a relaunch and another file doesn't show it; a tracked
      `run_script` answered `running` and then refused on modes shows the hint in `get_job`.
  - From 4c's final review:
    - **Serializer:** `/html-to-figma.js` loads by script tag and by `addScriptTag` on a
      localhost page, on a public HTTPS site (Chrome's local-network rules may block it; then
      document `addScriptTag({ path })`), and on a page whose CSP restricts scripts or styles.
    - **Fixture import:** weights match installed fonts; stacking matches the page; polygon and
      `currentColor` colours; the `::before` box sits where the browser draws it; `skipped` and
      `notes` arrive in the direct answer and through `get_job`.
    - **Images:** data URL, workspace file, `file:` url, a web address, a private address
      (refused with a note); one over 4096 px is shrunk; WebP, SVG and AVIF `<img>`.
    - **Size:** about 40 MB of images on the leader and through a follower: plugin memory,
      message passing, and load time against the 170 s `running` answer; an 80 MB layers file.
    - **Text:** a CJK page through a follower; single-style text widths; the wrapped
      mixed-inline paragraph.
    - **Limits:** a tree near 500 levels deep imports; 501 is refused.
    - **Mixed versions:** an older plugin with the new relay (no crash, no report); upstream JSON
      (the no-serializer note).
    - **Retries:** the same `requestKey` while an image fails now and then returns the first job.
    - **Export:** time on a big page with many pseudo-elements; the page is unchanged afterwards
      apart from `<use>`.
- [ ] **Step 2: Run `finish-task`.** Bump to 0.15.0 and land it as in release 1. Mark 4a–4d done
      in the overview.

## Acceptance checks

- Server tests green; `bun run build` clean.
- The live-check record covers every case in Task 3, passed or listed as not run with the
  reason, with the tested commit.
- The release-4 PR is merged into `dev` after its review rounds.
