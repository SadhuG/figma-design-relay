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

- [ ] **Step 1: Write the failing tests** (in a `mkdtemp` directory only):
  - `appends and summarises per tool`; `classifies each kind`;
    `trims past maxBytes`; `7-day window excludes older`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd server && bun test src/history.test.ts`
  - Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `CallHistory` and hook it into `activity.ts`.
  - From 3a's final review: a tracked call is logged when its **job** finishes, with the job's
    real outcome and duration. It is not logged at its 170 s `running` answer, which today
    shows as a 170 s "ok".
  - `running` answers and duplicates are counted separately, so per-tool error rates and
    durations stay true.
  - Add the test `a job answered running is logged once, when it settles`.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `cd server && bun test`
  - Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): call history`.

### Task 2: Dashboard panel [R-OPS-01]

**Files:**

- Modify: `server/dashboard/render.js`, `server/dashboard/render.test.ts`,
  `server/dashboard/dashboard.js`, `server/dashboard/dashboard.css`, `server/src/leader.ts`
  (`status()` gains `reliability: { session: ToolStats[]; week: ToolStats[] }` and job counts by
  state)

**Interfaces:**

- Consumes: `CallHistory.summary` (Task 1); per-file `jobs` (3c Task 4).

- [ ] **Step 1: Write the failing render tests:**
  - `table lists calls, errors by kind, median and slowest per tool`.
  - `job states and duplicates prevented shown`.
  - `empty history shows "no calls yet"`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd server && bun test dashboard/render.test.ts`
  - Expected: FAIL on the new cases.
- [ ] **Step 3: Implement** the panel in the dashboard's existing style.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `cd server && bun test && bun run build`
  - Expected: PASS; no type errors.
- [ ] **Step 5: Commit** `feat(dashboard): reliability panel`.

### Task 3: Live check and ship release 4

- [ ] **Step 1: Run `live-figma-check`** and record each case in `live-check.md`:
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
- [ ] **Step 2: Run `finish-task`.** Bump to 0.15.0 and land it as in release 1. Mark 4a–4d done
      in the overview.

## Acceptance checks

- Server tests green; `bun run build` clean.
- `live-check.md` records every case in Task 3 as passed, with the tested commit.
- The release-4 PR is merged into `dev` after its review rounds.
