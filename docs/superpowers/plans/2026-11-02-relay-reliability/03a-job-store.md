# Phase 3a: Job store

[← Overview](00-overview.md) · Previous: [← 2b File key, fonts, layout check](02b-file-fonts-layout.md)
· Next: [3b Cancel and progress →](03b-cancel-progress.md)

## What changes for you

- A long script no longer ends with "timed out". The agent hears "still running in Figma as job
  42" and knows not to send it again.
- The agent can ask how job 42 is doing, or wait for it, and gets the same result the script
  would have returned.
- If the agent sends the same script twice by mistake, the second copy doesn't run. You get one
  set of frames, not two.

## Goal and scope

A tracked call that outlives the wait limit answers `running` with a job id; its late result is
kept; `get_job` reads it; `requestKey` stops double runs. First part of release 0.14.0 (branch
`feat/relay-script-jobs`, dev slot `script-jobs`).

- **In:** R-JOB-01, R-JOB-02, R-JOB-03.
- **Out:** cancel and progress (3b); queue, change record and restarts (3c).

## Requirements

From the [spec](../../specs/2026-11-02-relay-reliability-requirements.md):

- **R-JOB-01** Every tracked call gets a job id at dispatch; at 170 s it answers a normal
  `{ state: "running", jobId, elapsedMs, progress? }` result; the late result is stored.
- **R-JOB-02** `get_job` returns state, timings, progress and the original result; `waitMs` up to
  60,000; lists recent jobs without an id; keeps finished jobs 30 minutes and 100 per file, then
  answers "expired".
- **R-JOB-03** `requestKey`: a repeat with the same key and file returns the existing job marked
  `duplicate: true`; the same key with different code is refused; the description asks for it on
  layer-creating scripts.

## Dependencies

Release 2 merged into `dev`. Uses release 1's `timeoutMessage` (untracked tools keep it) and
`matchFile`.

## Implementation notes

- **Server only:** `server/src/jobs.ts` (new), `server/src/bridge.ts`, `server/src/leader.ts`,
  `server/src/node.ts`, `server/src/follower.ts`, `server/src/schema.ts`, `server/src/tools.ts`.
- **Docs:** `README.md` tool row, `.claude/CLAUDE.md` tool count (68).
- The job store lives on the leader. A follower reaches it through `/rpc` like any other tool, so
  the follower's HTTP wait must outlast the leader's wait limit plus the longest `waitMs`.
- Tracked tools are the overview's list. Every other tool keeps today's 180 s timeout.

## Tasks

### Task 0: Worktree

- [ ] **Step 1: Claim the worktree.** Run `start-feature` with name `script-jobs` and branch
      `feat/relay-script-jobs`.

### Task 1: `JobStore` [R-JOB-01, R-JOB-02]

**Files:**

- Create: `server/src/jobs.ts`, `server/src/jobs.test.ts`

**Interfaces:**

- Produces:
  - `export type JobState = "queued" | "running" | "stalled" | "done" | "failed" | "cancelled" | "lost" | "expired"`
  - `export interface JobProgress { done?: number; total?: number; percent?: number; note?: string; queuePosition?: number }`
  - `export interface JobRecord { jobId: string; tool: string; fileKey: string; fileName: string; agent?: string; requestKey?: string; paramsHash: string; preview: string; state: JobState; createdAt: number; startedAt?: number; finishedAt?: number; lastProgressAt?: number; progress?: JobProgress; response?: BridgeResponse; reason?: string }`
  - `export type JobSummary = Pick<JobRecord, "jobId" | "tool" | "state" | "createdAt" | "finishedAt" | "preview">`
  - `export const JOB_TRACKED_TOOLS: ReadonlySet<string>` (`run_script`, `import_html_layers`,
    `render_diagram`, `search_design_system`)
  - `export const WAIT_LIMIT_MS = 170_000`, `HARD_CEILING_MS = 900_000`, `STALL_MS = 120_000`,
    `RETENTION_MS = 1_800_000`, `PER_FILE_LIMIT = 100`
  - `export class JobStore { constructor(opts?: { now?: () => number; retentionMs?: number; perFileLimit?: number }); create(input: Omit<JobRecord, "state" | "createdAt">): JobRecord; get(jobId: string): JobRecord | undefined; findByKey(fileKey: string, requestKey: string): JobRecord | undefined; list(fileKey?: string): JobSummary[]; progress(jobId: string, p: JobProgress): void; settle(jobId: string, resp: BridgeResponse): void; fail(jobId: string, state: "failed" | "cancelled" | "lost", reason: string): void; waitFor(jobId: string, ms: number): Promise<JobRecord>; sweep(): void }`
- `state` reads `stalled` while running with no progress for `STALL_MS`. `preview` is the first
  120 characters of the code (or the tool name for non-script tools).

- [ ] **Step 1: Write the failing tests:**
  - `create then settle reaches done with the response`; `error response settles failed`.
  - `stalled after 120 s without progress`; `progress clears stalled`.
  - `waitFor resolves on settle`; `waitFor returns the running record at its deadline`.
  - `sweep expires after 30 min and keeps an expired tombstone with finishedAt`.
  - `keeps only the last 100 per file`; `findByKey matches file and key only`.
  - `preview is the first 120 characters of code`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd server && bun test src/jobs.test.ts`
  - Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `JobStore` with an injected clock.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `cd server && bun test src/jobs.test.ts`
  - Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): job store`.

### Task 2: The bridge answers `running` and keeps late results [R-JOB-01]

**Files:**

- Modify: `server/src/bridge.ts`, `server/src/bridge.test.ts`

**Interfaces:**

- Consumes: `JobStore`, `JOB_TRACKED_TOOLS`, `WAIT_LIMIT_MS`, `HARD_CEILING_MS` (Task 1).
- Produces: `Bridge.jobs: JobStore` (read-only); `nextId()` returns `req-<hhmmss>-<n>-<tag4>`.
  For a tracked tool, `sendWithParams` creates the job, keeps the pending entry past
  `WAIT_LIMIT_MS`, and resolves with
  `{ type, requestId, data: { state, jobId, elapsedMs, progress?, message } }` (not an error).
  `message` reads: `Still running in Figma as job <id>. Call get_job with this jobId before changing these layers or re-running.`
  The late plugin answer settles the job. At `HARD_CEILING_MS` the job fails with
  `exceeded 15 minutes` (3b adds the cancel).

- [ ] **Step 1: Write the failing tests:**
  - `tracked call answers running at the wait limit`.
  - `running answer names get_job and the job id` (review focus 1).
  - `late answer settles the job`.
  - `quick tracked call returns its normal result unchanged` (deep-equal to today's shape).
  - `untracked call still times out at 180 s`.
  - `ids are unique across two bridges`; `job failed at the hard ceiling`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd server && bun test src/bridge.test.ts`
  - Expected: FAIL on the new cases; existing cases still pass.
- [ ] **Step 3: Implement** the tracked path in `sendWithParams` and the tagged `nextId()`.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `cd server && bun test`
  - Expected: PASS, every existing test included.
- [ ] **Step 5: Commit** `feat(server): long scripts answer running instead of timing out`.

### Task 3: `get_job` and leader-local routing [R-JOB-02]

**Files:**

- Modify: `server/src/bridge.ts` (`handleLocal`), `server/src/leader.ts` (`/rpc` local tools),
  `server/src/node.ts`, `server/src/follower.ts`, `server/src/schema.ts`, `server/src/tools.ts`,
  `README.md`, `.claude/CLAUDE.md` (tool count 68)
- Test: `server/src/bridge.test.ts`, `server/src/node.test.ts`, `server/src/schema.test.ts`

**Interfaces:**

- Produces: `export const LOCAL_TOOLS: ReadonlySet<string>` (`list_files`, `get_job`,
  `cancel_job`); `Bridge.handleLocal(tool: string, params: Record<string, unknown> | undefined, fileKey?: string): Promise<BridgeResponse>`;
  `export const FOLLOWER_RPC_TIMEOUT_MS = 210_000` in `follower.ts`.
- `get_job` input: `{ jobId?: string; waitMs?: number; fileKey?: string }`, `waitMs` 0–60,000,
  default 0. With `jobId` it returns the record with the original call's `response.data` or
  `error` inline. Without one it returns `list(fileKey)`. An unknown id returns
  `{ state: "lost", reason: "unknown to this relay — it may have restarted" }`.

- [ ] **Step 1: Write the failing tests:**
  - `get_job returns a finished result exactly as the call would`.
  - `waitMs waits for completion`; `waitMs above 60000 is refused by the schema`.
  - `lists a file's recent jobs`; `unknown id reads lost`.
  - In `node.test.ts`: `get_job round-trips through a follower`.
  - `follower timeout outlasts the wait limit plus the longest waitMs`:
    `FOLLOWER_RPC_TIMEOUT_MS > WAIT_LIMIT_MS` and `FOLLOWER_RPC_TIMEOUT_MS > 60_000`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd server && bun test src/bridge.test.ts src/node.test.ts src/schema.test.ts`
  - Expected: FAIL, `get_job` unknown.
- [ ] **Step 3: Implement** `handleLocal`, the routing and the tool (`add-mcp-tool`).
- [ ] **Step 4: Run them and see them pass.**
  - Run: `cd server && bun test && bun run build`
  - Expected: PASS; no type errors.
- [ ] **Step 5: Commit** `feat: get_job`.

### Task 4: `requestKey` [R-JOB-03]

**Files:**

- Modify: `server/src/schema.ts` (`requestKey: z.string().min(1).max(128).optional()` on every
  tracked tool), `server/src/bridge.ts`, `server/src/tools.ts` (one `RUN_SCRIPT_DESCRIPTION`
  sentence: set a `requestKey` on any script that creates layers)
- Test: `server/src/bridge.test.ts`, `server/src/instructions.test.ts`

**Interfaces:**

- `paramsHash` is the SHA-256 of the canonical JSON (sorted keys) of the params without
  `requestKey`. A repeat returns the existing job's current answer with `duplicate: true`.

- [ ] **Step 1: Write the failing tests:**
  - `same key and params returns the existing job with duplicate: true and sends nothing to the plugin`.
  - `same key with different code is refused` (the error names the original job).
  - `expired key runs again`; `keys are per file`.
  - `run_script description asks for requestKey` (keeps the ±15% length test green).
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd server && bun test src/bridge.test.ts src/instructions.test.ts`
  - Expected: FAIL on the new cases.
- [ ] **Step 3: Implement** the lookup before dispatch and the description sentence.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `cd server && bun test`
  - Expected: PASS.
- [ ] **Step 5: Commit** `feat: requestKey stops double runs`.

## Acceptance checks

- Server tests green; `bun run build` clean.
- A fake-plugin test runs a 200 s script to `running`, then `get_job` returns its result.
- Untracked tools behave exactly as before (their existing tests unchanged and passing).
