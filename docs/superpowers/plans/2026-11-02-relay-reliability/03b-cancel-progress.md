# Phase 3b: Cancel and progress

[← Overview](00-overview.md) · Previous: [← 3a Job store](03a-job-store.md) · Next:
[3c Queue, changes, restarts →](03c-queue-changes-restarts.md)

## What changes for you

- A script that's going wrong can be stopped. It halts at its next step in Figma, and one Ctrl+Z
  removes what it had made.
- Long scripts can report progress ("120 of 500 frames"). The agent sees it, and a script that
  keeps reporting is not cut off for being slow within limits: the 15-minute hard ceiling is
  extended only while progress keeps arriving, and nothing runs past an absolute cap (60 minutes
  in release 3's build), however steadily it reports.
- A script that goes quiet for two minutes is flagged "stalled". It isn't killed, and you can
  still cancel it.

## Goal and scope

Jobs can be cancelled and stop at their next Figma call; progress keeps healthy jobs alive and
reaches the server. Same branch as 3a.

- **In:** R-JOB-04, R-JOB-05 (the server side; the panel and dashboard display is 3c Task 4).
- **Out:** queue, change record and restarts (3c).

## Requirements

From the [spec](../../specs/2026-11-02-relay-reliability-requirements.md):

- **R-JOB-04** `cancel_job` cancels a queued job before it starts and makes a running one throw
  `Cancelled by request` at its next `figma` call; the guard keeps `figma.mixed` identical and
  binds methods; the result lists changes and says one undo removes them; the description states
  the limit.
- **R-JOB-05** `relay.progress(done, total, note?)` in scripts; at most 5 updates a second; the
  hard ceiling extends only while progress arrives; 120 s of silence reads `stalled`.

## Dependencies

3a (`JobStore.progress`, `LOCAL_TOOLS`, `handleLocal`).

## Implementation notes

- **Plugin:** `plugin/src/main/script-guard.ts`, `plugin/src/main/jobs.ts` (new),
  `plugin/src/main/script-runner.ts`, `plugin/src/main/code.ts`, `plugin/src/ui/App.tsx`.
- **Server:** `server/src/bridge.ts`, `server/src/schema.ts`, `server/src/tools.ts`.
- **Docs:** `README.md` tool row, `.claude/CLAUDE.md` tool count (69).
- Cancel is cooperative: Figma has no way to stop running plugin code from outside. The script is
  given a guarded `figma` as a parameter that shadows the sandbox's `figma`, and the guard throws
  once the token is cancelled. Task 1 proves the shadowing works before anything depends on it.

## Tasks

### Task 1: Spike — does a `figma` parameter shadow the sandbox? [R-JOB-04]

- [ ] **Step 1: Build a throwaway check (spec open question 2).** In a temporary build,
      `runScript` evaluates `(async (figma) => { return typeof figma.createFrame })` with a Proxy
      of `figma` passed in.
- [ ] **Step 2: Run it in the Dev plugin** and record in `live-check.md`: the script sees the
      proxy; `figma.mixed === figma.mixed` through it; `figma.variables.getLocalVariablesAsync()`
      works through it.
  - Expected: all three hold. If shadowing fails, stop and revise Task 2 with the user.

### Task 2: Guarded `figma` and the `relay` API in scripts [R-JOB-04, R-JOB-05]

**Files:**

- Create: `plugin/src/main/script-guard.ts`, `plugin/src/main/script-guard.test.ts`
- Modify: `plugin/src/main/script-runner.ts`, `plugin/src/main/script-runner.test.ts`

**Interfaces:**

- Produces: `export interface CancelToken { cancelled: boolean; reason?: string }`;
  `export function guardFigma<T extends object>(target: T, token: CancelToken): T`, a Proxy that
  throws `Error("Cancelled by request")` on any property read once cancelled, binds functions to
  their real owner, wraps nested namespaces (`variables`, `viewport`, `util`, …) through a
  WeakMap cache, and returns primitives and symbols such as `figma.mixed` untouched;
  `export interface RelayScriptApi { progress(done: number, total?: number, note?: string): void; cancelled(): boolean }`.
- `runScript(code, evaluate?, scope?: { figma: unknown; relay: RelayScriptApi })` evaluates
  `(async (figma, relay) => {…})`. When compiling fails with
  `Identifier 'relay' has already been declared`, it recompiles as `(async (figma) => {…})`.

- [ ] **Step 1: Write the failing tests:**
  - `guard passes reads before cancel`; `guard throws on the next read after cancel`.
  - `figma.mixed is identical through the guard`; `methods keep this bound to the target`.
  - `nested namespace is guarded`.
  - `script sees the injected figma`; `script calls relay.progress`.
  - `script declaring const relay still runs` (review focus 2).
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd plugin && bun test src/main/script-guard.test.ts src/main/script-runner.test.ts`
  - Expected: FAIL, module not found.
- [ ] **Step 3: Implement** the guard and the new `runScript` scope.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `cd plugin && bun test && bun run typecheck`
  - Expected: PASS, the existing script-runner tests included; zero type errors.
- [ ] **Step 5: Commit** `feat(plugin): cancellable scripts`.

### Task 3: Plugin job registry and `cancel_job` [R-JOB-04]

**Files:**

- Create: `plugin/src/main/jobs.ts`, `plugin/src/main/jobs.test.ts`
- Modify: `plugin/src/main/code.ts` (a token per tracked request; pass `guardFigma(figma, token)`;
  new `cancel_job` case), `server/src/bridge.ts` (`handleLocal("cancel_job")` forwards
  `{ type: "cancel_job", params: { jobId } }` to the job's file; `HARD_CEILING_MS` sends the same
  cancel), `server/src/schema.ts`, `server/src/tools.ts`, `README.md`, `.claude/CLAUDE.md` (tool
  count 69)
- Test: `server/src/bridge.test.ts`, `server/src/node.test.ts`

**Interfaces:**

- Consumes: `CancelToken`, `guardFigma` (Task 2); `handleLocal`, `LOCAL_TOOLS` (3a).
- Produces: `export class PluginJobs { start(requestId: string, type: string): CancelToken; cancel(jobId: string): "cancelled" | "not-running"; finish(requestId: string): void; running(): Array<{ requestId: string; type: string; startedAt: number }> }`.
- `cancel_job` input `{ jobId: string; fileKey?: string }` → `{ jobId, state, message }`. A
  finished job returns its state unchanged. The cancelled job's error reads:
  `Cancelled by request. Changes made before the cancel remain; one undo removes them.`
- Description, first sentence: `Stops a running script at its next call into figma; property writes on layers it already holds can continue until then, and a script that never calls figma again runs to the end.`

- [ ] **Step 1: Write the failing tests:**
  - Plugin: `start, cancel, finish lifecycle`; `cancel of an unknown id is not-running`.
  - Server: `cancel_job on a finished job returns its state`;
    `hard ceiling sends cancel_job to the plugin`.
  - `cancel_job round-trips through a follower`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `(cd plugin && bun test src/main/jobs.test.ts)`, then
    `(cd server && bun test src/bridge.test.ts src/node.test.ts)`
  - Expected: FAIL, module and tool missing.
- [ ] **Step 3: Implement** both sides and the tool (`add-mcp-tool`).
- [ ] **Step 4: Run them and see them pass.**
  - Run: `(cd plugin && bun test && bun run typecheck)`, then
    `(cd server && bun test && bun run build)`
  - Expected: PASS everywhere.
- [ ] **Step 5: Commit** `feat: cancel_job`.

### Task 4: Progress reaches the server [R-JOB-05]

**Files:**

- Modify: `plugin/src/main/code.ts` (`relay.progress` → throttled `job-progress`; `read-progress`
  is also emitted as `job-progress` with `percent`), `plugin/src/ui/App.tsx` (forward
  `job-progress` as the WebSocket frame `{ type: "relay-progress", requestId, progress }`, in a
  branch placed **before** the `"requestId" in msg` response path), `server/src/bridge.ts` (handle
  `relay-progress` before response validation; call `jobs.progress`; extend the deadline while
  progress arrives, up to `HARD_CEILING_MS`)
- Test: `server/src/bridge.test.ts`, `plugin/src/main/read-progress.test.ts`

**Interfaces:**

- Consumes: `PROGRESS_INTERVAL_MS` (200, `read-progress.ts`), `JobStore.progress` (3a).

- [ ] **Step 1: Write the failing tests:**
  - Bridge: `relay-progress frame updates the job and is not treated as a response`.
  - `progress past 170 s keeps the job running and no running answer is lost`.
  - `stalled after 120 s of silence`.
  - Plugin: `progress throttled to one per PROGRESS_INTERVAL_MS`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `(cd server && bun test src/bridge.test.ts)`, then
    `(cd plugin && bun test src/main/read-progress.test.ts)`
  - Expected: FAIL on the new cases.
- [ ] **Step 3: Implement** the three hops.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `(cd server && bun test)`, then `(cd plugin && bun test && bun run build)`
  - Expected: PASS; the build succeeds.
- [ ] **Step 5: Commit** `feat: progress keeps long jobs alive`.

## Acceptance checks

- Plugin and server tests green; typecheck zero errors.
- In the Dev plugin, a 500-frame loop cancelled after 2 s stops within one iteration, and one
  undo removes what it made (recorded in `live-check.md`).
