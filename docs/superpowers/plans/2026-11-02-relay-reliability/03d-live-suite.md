# Phase 3d: Live suite and ship

[← Overview](00-overview.md) · Previous: [← 3c Queue, changes, restarts](03c-queue-changes-restarts.md)
· Next: [4a Scripts and images →](04a-scripts-images.md)

## What changes for you

- Nothing new to see. This phase proves every job path in real Figma before release 0.14.0
  reaches you.
- The same checks stay in the repo, so a later change that breaks cancel, retries or the file
  key is caught before it ships.

## Goal and scope

Run every job path against real Figma, as leader and through a follower, record the results,
then release 0.14.0.

- **In:** R-OPS-02, and the overhead check for R-X-06.
- **Out:** new behaviour of any kind.

## Requirements

From the [spec](../../specs/2026-11-02-relay-reliability-requirements.md):

- **R-OPS-02** The smoke harness scripts: timeout → `running` → `get_job` result; repeat with the
  same `requestKey`; cancel; two agents queueing; plugin close → `lost`; a 1440×9000 screenshot;
  reconnect keeps the key; one undo per script. Each runs on the leader and through a follower.
- **R-X-06** Job tracking and queueing add at most 10 ms to a quick call, median.

## Dependencies

3a, 3b and 3c on the branch.

## Implementation notes

- **Smoke harness:** `server/.smoke/jobs-live.mjs` (new), `server/.smoke/README.md`. It reuses
  `call.mjs`'s RPC helper.
- **Docs:** `server/src/tools.ts` and `server/src/instructions.ts` texts, `docs/guides/agent-guide.md`.
- Closing the plugin cannot be scripted from outside Figma, so that scenario prompts the person
  running the suite and waits.

## Tasks

### Task 1: Smoke scenarios [R-OPS-02, R-X-06]

**Files:**

- Create: `server/.smoke/jobs-live.mjs`
- Modify: `server/.smoke/README.md`

**Interfaces:**

- `bun server/.smoke/jobs-live.mjs --port <slot port> [--follower] [--baseline 1994]` runs each
  scenario and prints `PASS|FAIL <name> <details>`, exiting 1 on any failure.
- Scenarios: `timeout → running → get_job result` (a script awaiting 200 s);
  `same requestKey twice creates one frame`;
  `cancel after 2 s stops a 500-frame loop and undo removes it`;
  `two agents queue on one file without interleaving`;
  `closing the plugin makes the job lost within 5 s` (prompted);
  `1440×9000 screenshot fits`; `reconnect keeps the file key`; `one undo per script`;
  `quick-call overhead` (median of 50 `get_selection` calls, compared with `--baseline`; fails
  when more than 10 ms slower).
- From 3a's final review, also exercise these. Agent-client and UI ones run by hand and are
  recorded in `live-check.md`:
  - **Codex at its default MCP tool timeout:** a 90 s script. Record what the agent sees. Then
    `get_job` without a `jobId` finds it, and `get_job` with the largest `waitMs` survives the
    client.
  - **Claude Code:** record the effective `MCP_TOOL_TIMEOUT`. Press Esc mid-script, then
    re-send with the same `requestKey`: the answer is a duplicate.
  - **Real time through a follower:** a real 170 s follower call reaches `running`, then
    `get_job` with `waitMs` through the follower.
  - **A blocking script with no awaits, over 60 s:** does the 30 s heartbeat drop the socket
    and mark the job `lost` while Figma still finishes?
  - **Leader handover mid-job:** `get_job` reads `lost` with the inspect-first text.
  - **Mixed versions:** a new follower with a 0.13 leader, using `get_job` and `requestKey`.
  - **Search over the limit:** `search_design_system` with `allPages` over 170 s gives a
    "still running as job" entry, then a `get_job` result.
  - **`requestKey` on other tools:** `generate_diagram` and `import_html_layers` sent twice
    with one `requestKey` produce one result.
  - **Two sessions:** the same key re-sent from a second session while the first job runs.
  - **Hashing cost:** `canonicalParamsHash` on a multi-megabyte `import_html_layers` with a
    key. Record the leader's time.

- [ ] **Step 1: Write the script** with every scenario above.
- [ ] **Step 2: Run it against the Dev slot as leader.**
  - Run: `bun server/.smoke/jobs-live.mjs --port <slot port> --baseline 1994`
  - Expected: every line `PASS`; exit code 0.
- [ ] **Step 3: Run it through a follower.**
  - Run: `bun server/.smoke/jobs-live.mjs --port <slot port> --follower`
  - Expected: every line `PASS`; exit code 0. Paste both outputs into `live-check.md`.
- [ ] **Step 4: Commit** `test: live suite for script jobs`.

### Task 2: Ship release 3

- [ ] **Step 1: Update the texts.** `RUN_SCRIPT_DESCRIPTION`, `RELAY_INSTRUCTIONS`, the agent
      guide and `docs/guides/run-script.md` now describe jobs, `get_job`, `cancel_job`,
      `requestKey` and `relay.progress`.
  - Replace the old TIMEOUTS rule ("after 3 minutes"), and `run-script.md`'s line 47.
  - Add: "If your client timed out before the relay answered, call get_job without a jobId, or
    re-send with the same requestKey. A requestKey is forgotten when the leader relay session
    changes."
  - Add: "Use a fresh requestKey for each distinct script."
  - Run: `cd server && bun test src/instructions.test.ts`
  - Expected: PASS (length limits still hold).
- [ ] **Step 2: Run `finish-task`.** Bump to 0.14.0 and land it as in release 1, with the suite
      output in the PR. Mark 3a–3d done in the overview.

## Acceptance checks

- `jobs-live.mjs` passes on the release candidate, as leader and through a follower, with the
  output recorded in `live-check.md` and the PR.
- The release-3 PR is merged into `dev` after its review rounds.
