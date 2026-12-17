# Phase 3c: Queue, changes, restarts

[← Overview](00-overview.md) · Previous: [← 3b Cancel and progress](03b-cancel-progress.md) ·
Next: [3d Live suite and ship →](03d-live-suite.md)

## What changes for you

- Three agents building in one file take turns. Each script finishes before the next starts, so
  their frames never get mixed together. Reading the file never waits.
- After every script the agent gets a list of exactly which layers it created, changed or
  deleted. After a cancel or failure it can clean up precisely instead of hunting by eye.
- If you close or relaunch the plugin mid-script, the job reads "lost" within seconds. It never
  silently hangs, and if the script is still running after reconnect it is picked up again.
- The plugin panel shows the running script, its progress and who is waiting. The status page
  shows the same per file.

## Goal and scope

Editing calls to one file run one at a time; every editing job reports what it changed; restarts
mark jobs lost or re-attach them; jobs are visible. Same branch as 3a.

- **In:** R-JOB-06, R-JOB-07, R-JOB-08, and R-JOB-05's panel and dashboard display.
- **Out:** the reliability history panel (4d).

## Requirements

From the [spec](../../specs/2026-11-02-relay-reliability-requirements.md):

- **R-JOB-06** Created, changed and removed ids per editing job, capped at 2,000 then a count, in
  the result on success, failure and cancel; works under `dynamic-page`.
- **R-JOB-07** Editing calls to one file run one at a time in arrival order; reads run alongside;
  files never block each other; queued jobs report their position; panel and dashboard show the
  running job's agent and the queue length.
- **R-JOB-08** A plugin close makes its jobs `lost` with a reason; a restarted leader reports
  unknown jobs as `lost`; a reconnecting plugin re-attaches jobs still running.
- **R-JOB-05** (display) progress shows in the panel and on the dashboard.

## Dependencies

3a and 3b (`PluginJobs`, progress frames); release 1 (`isEditingRequest`, `withUndoStep`).

## Implementation notes

- **Plugin:** `plugin/src/main/edit-queue.ts`, `plugin/src/main/change-record.ts` (new),
  `plugin/src/main/code.ts`, `plugin/src/ui/App.tsx`, `plugin/src/ui/panel-state.ts`.
- **Server:** `server/src/bridge.ts`, `server/src/leader.ts`, `server/dashboard/render.js`.
- As shipped for R-JOB-06: snapshots, not `nodechange` subscriptions. Figma delivers no
  `nodechange` or `documentchange` events for a plugin's own edits, so Task 2's spike ruled the
  spec's choice out. A tracked editing job takes a snapshot of the node ids on each page it
  touches (the start page, and every page made current during the job) before and after it runs,
  and diffs them: `created` and `removed` ids, capped at 2,000. Property changes can't be seen
  from ids, so `changed` is always empty and `counts.changed` is `null`; the note says so. It
  works under `dynamic-page` without loading every page. Quick untracked edits take no snapshot
  (R-X-06).
- The queue wraps `withUndoStep`, so a queued job's undo step starts when it runs, not when it
  arrives.

## Tasks

### Task 1: `EditQueue` [R-JOB-07]

**Files:**

- Create: `plugin/src/main/edit-queue.ts`, `plugin/src/main/edit-queue.test.ts`
- Modify: `plugin/src/main/code.ts` (the `server-request` branch runs `editQueue.run(...)` around
  `withUndoStep`; `cancel_job` removes a queued job)

**Interfaces:**

- Consumes: `isEditingRequest`, `withUndoStep` (1a); `PluginJobs` (3b).
- Produces: `export class EditQueue { constructor(onQueued: (requestId: string, position: number) => void); run<T>(requestId: string, type: string, task: () => Promise<T>): Promise<T>; remove(requestId: string): boolean; get length(): number }`.
  Editing types are serialised in arrival order; others run at once. Queue positions go out as
  `job-progress { queuePosition }`, and the server reports `queued`.

- [ ] **Step 1: Write the failing tests:**
  - `two editing tasks that await between writes do not interleave`.
  - `a read runs while an edit is in progress`.
  - `positions are reported and decrease`.
  - `removed task never starts and rejects with Cancelled before it started`.
  - `a failing task does not block the next`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd plugin && bun test src/main/edit-queue.test.ts`
  - Expected: FAIL, module not found.
- [ ] **Step 3: Implement** the queue and wire it.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `cd plugin && bun test && bun run typecheck`
  - Expected: PASS; zero type errors.
- [ ] **Step 5: Commit** `feat(plugin): one editing call at a time`.

### Task 2: Change record [R-JOB-06]

**Files:**

- Create: `plugin/src/main/change-record.ts`, `plugin/src/main/change-record.test.ts`
- Modify: `plugin/src/main/code.ts`

**Interfaces:**

- Produces: `export interface ChangeRecord { created: string[]; changed: string[]; removed: string[]; counts: { created: number; changed: number; removed: number }; truncated: boolean; note: string }`
  and `export class ChangeRecorder { constructor(limit?: number); record(e: { type: "CREATE" | "DELETE" | "PROPERTY_CHANGE"; id: string }): void; stop(): ChangeRecord }`
  (default limit 2,000).
- Wiring: subscribe `figma.currentPage.on("nodechange")` at job start and again on each
  `currentpagechange`. Before `stop()`, wait one `setTimeout(0)` so pending events arrive. `note`
  says edits by other people during the job may be included. Every editing response's `data`
  gains `changes`; on failure or cancel the error text appends the counts and ids.
- **Pages covered.** Either way (events or the fallback below), only the page current when the
  job starts and the pages made current during it are watched. A script that edits another page
  without making it current (say `otherPage.appendChild(frame)`) has those changes left out, and
  the `note` must say so. Release 3's build does exactly this: it compares the start page and
  each page made current during the job (`followPageSwitches`, including switches made by hand),
  skips a page with more than 50,000 nodes or one it cannot read (named in the note), and its
  note states that layers made on any other page are not listed.
- As shipped, the spike's fallback: `ChangeTracker` (`change-record.ts`) snapshots page ids
  before and after, follows `currentpagechange` and the guard's `setCurrentPageAsync`, and
  `diffSnapshots` reports created and removed ids only (`changed: []`, `counts.changed: null`).
  A job released from the queue while still running reports `{ unreliable: true }` instead.

- [ ] **Step 1: Spike (spec open question 4).** In the Dev plugin, check that `nodechange` events
      for a 3-create, 2-change, 1-delete script arrive before the next macrotask, and time the
      subscription on the brand file. Record both in `live-check.md`.
  - Expected: all six events arrive. If not, fall back to diffing `findAll` ids on the touched
    pages and record why. Ids alone cannot show a property change, so with the fallback the
    record reports `created` and `removed` only; `changed` is best effort (empty, its count
    unknown), and the `note` says changed layers are not listed. Release 3 took this fallback:
    Figma sends no `nodechange` events for a plugin's own edits, so its record diffs before and
    after id snapshots, and `counts.changed` is `null`.
- [ ] **Step 2: Write the failing tests:**
  - `create then delete reports neither`; `change after create stays created`.
  - `caps at 2000 ids and keeps counts`.
  - `recorder ignores events after stop` (review focus 3).
- [ ] **Step 3: Run them and see them fail.**
  - Run: `cd plugin && bun test src/main/change-record.test.ts`
  - Expected: FAIL, module not found.
- [ ] **Step 4: Implement** the recorder and its wiring.
- [ ] **Step 5: Run them and see them pass.**
  - Run: `cd plugin && bun test && bun run typecheck`
  - Expected: PASS; zero type errors.
- [ ] **Step 6: Commit** `feat: editing jobs report what they changed`.

### Task 3: Lost and re-attached jobs [R-JOB-08]

**Files:**

- Modify: `server/src/bridge.ts` (socket close → `jobs.fail(id, "lost", "plugin disconnected")`
  for that socket's jobs; `relay-hello { running }` re-attaches), `plugin/src/main/code.ts` (the
  `plugin-status` payload gains `runningJobs`), `plugin/src/ui/App.tsx` (send `relay-hello` on
  open; keep up to 20 undelivered responses for 5 minutes and flush them on reconnect)
- Test: `server/src/bridge.test.ts`

**Interfaces:**

- Consumes: `PluginJobs.running()` (3b); `JobStore.fail`, `JobStore.settle` (3a).
- Produces: the WebSocket frame `{ type: "relay-hello", running: Array<{ requestId: string; type: string; startedAt: number }> }`.
- From 2b: a newcomer is accepted or re-keyed the moment it connects (the 2 s wait was removed in
  review), so an accepted socket has its message listener before any frame arrives, and a re-keyed
  one is closed and sends `relay-hello` again on its new connection.
- From 3a's final review: three things in 3a's bridge block a late answer from settling a `lost`
  job, and this task must relax all three:
  - `JobStore.settle` ignores finished jobs, `lost` included. `lost` must accept a late settle.
  - `rejectPendingForSocket` deletes the pending entry. A lost job's entry must be kept, or
    found again by its request id.
  - The `pending.ws === ws` check (around `bridge.ts:315`) drops an answer that arrives on the
    reconnected socket.
  - A disconnect before the wait limit marks the job `failed`. It should be `lost`, because
    the outcome is unknown.

- [ ] **Step 1: Write the failing tests:**
  - `closing the socket marks its running jobs lost within one tick`.
  - `a re-keyed panel's relay-hello on its new connection is not lost`.
  - `relay-hello re-attaches a lost job and its late answer settles it`.
  - `a flushed late response settles a lost job`.
  - `hello for an unknown id is ignored`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd server && bun test src/bridge.test.ts`
  - Expected: FAIL on the new cases.
- [ ] **Step 3: Implement** both sides.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `(cd server && bun test)`, then `(cd plugin && bun test && bun run build)`
  - Expected: PASS; the build succeeds.
- [ ] **Step 5: Commit** `feat: jobs survive plugin reconnects honestly`.

### Task 4: Jobs on the panel and the status page [R-JOB-05, R-JOB-07]

**Files:**

- Modify: `plugin/src/ui/panel-state.ts`, `plugin/src/ui/panel-state.test.ts`,
  `plugin/src/ui/App.tsx`, `server/src/leader.ts` (`status()` gains per-file `jobs`),
  `server/dashboard/render.js`, `server/dashboard/render.test.ts`

**Interfaces:**

- Consumes: `job-progress` (3b), `JobStore.list` (3a).
- Produces: `export function jobLine(job: { tool: string; agent?: string; percent?: number; done?: number; total?: number }, waiting: number): string`
  in `panel-state.ts` (for example `Running script · 45% · Claude Code · 1 waiting`); `status()`
  files gain `jobs: { running?: { jobId: string; agent?: string; progress?: JobProgress }; queued: number }`.

- [ ] **Step 1: Write the failing tests:**
  - Panel: `jobLine shows percent, agent and waiting count`; `jobLine without total shows done`.
  - Dashboard: `file row shows the running job, its agent and the queue length`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `(cd plugin && bun test src/ui/panel-state.test.ts)`, then
    `(cd server && bun test dashboard/render.test.ts)`
  - Expected: FAIL, `jobLine` missing and no jobs column.
- [ ] **Step 3: Implement** the panel line in the existing progress row and the dashboard column.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `(cd plugin && bun test && bun run build)`, then `(cd server && bun test)`
  - Expected: PASS everywhere.
- [ ] **Step 5: Commit** `feat: running jobs on the panel and status page`.

## Acceptance checks

- Plugin and server tests green; typecheck zero errors.
- The live proof for every job path runs in 3d.
