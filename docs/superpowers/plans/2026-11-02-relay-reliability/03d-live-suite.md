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
- From 3b's final review:
  - **Cancel an awaiting loop:** a 500-frame loop that pauses about 20 ms and calls Figma each step, cancelled
    at 2 s, stops within one iteration, and one undo removes all of it.
  - **Cancel a synchronous loop:** a loop with no await, cancelled. Record the cancel answer,
    the job's final state, and whether the queued cancel lands later.
  - **Which awaits let a cancel through:**
    - Try `await Promise.resolve()`, `await figma.getNodeByIdAsync(…)`,
      `await figma.loadFontAsync(…)`, and `setTimeout(0)`.
    - Test each with the tab active and in the background, and record the cost of each.
  - **Progress from a synchronous loop:** does `get_job` show progress before the end?
  - **Background tab:** progress still arrives, at most 5 a second.
  - **Figma APIs through the guard**, in design, FigJam, Slides and Dev Mode:
    - `figma.ui.postMessage`;
    - `figma.on` / `figma.off` with the same handler actually removes it;
    - `loadFontAsync(node.fontName)`;
    - `setCurrentPageAsync`;
    - read `viewport.center` and write it back;
    - `scrollAndZoomIntoView`;
    - `Object.keys(figma)`;
    - a `figma.constants` colour on a sticky's fill;
    - return `figma.viewport.bounds`;
    - a held `figma.variables` throws after a cancel.
  - **Redeclarations in Figma's engine:** `const relay`, `function relay`, `const figma`. The
    last one runs uncancellable, with a note.
  - **Mixed versions:**
    - The new Dev plugin against the stable 1994 leader: a big `get_document`, and a script
      calling `relay.progress`. Neither answer may be broken.
    - The Dev leader sending `cancel_job` to an older plugin.
  - **Follower:** `cancel_job` through a follower on a really running script.
  - **Guard overhead:** 10,000 `createFrame` calls and 100,000 `figma.mixed` reads, guarded
    against the stable build. Median of 5 runs.
  - **Cancel during the font preload:** `run_script` with `fonts`; the body never runs.
  - **Cancel, then re-run at once on the same layers:** no interleaving, and no split undo.
  - **What the guard actually covers** (after the 3b fix wave):
    - **Inspect the real objects.** A script that declares its own `figma`
      (`const figma = globalThis.figma`) runs unguarded with the note. It reports, for
      `viewport`, `variables`, `ui`, `clientStorage`, `util`, `constants` and `teamLibrary`:
      - the prototype: `Object.prototype` or null;
      - the number of own keys;
      - how many own keys hold functions, getters and setters.

      Any namespace showing none of these is no longer guarded, which is a regression.

    - **Behaviour.** Take `const vars = figma.variables; const vp = figma.viewport`, then loop
      on `await vars.getLocalVariableCollectionsAsync()` and read `vp.zoom`. Cancel it mid-run;
      the job ends `cancelled`.
    - **Plain data passes through:** `figma.viewport.center` is a plain `{x, y}`, and so on.
- From 3c's final review:
  - **Two agents on one file:**
    - their scripts run in order, without interleaving;
    - each queued script's position is reported;
    - two undos remove B's work, then A's;
    - a follower call answers `queued` before its 210 s wait ends.
  - **`create_frame` behind a script that runs longer than 3 minutes:** it is refused before
    the timeout with "Not run … Nothing was changed", and it never runs later.
  - **Hand edits during a script:**
    - the undo boundaries hold;
    - the change record includes layers made by hand, and its note says so;
    - a hand page switch and the panel's "show nodes" are both compared.
  - **Cancel in four states** (queued, running, lost after a relaunch, re-attached): each final
    state is honest, and a cancelled job's record still lists its changes, both in the answer
    and in `get_job`.
  - **A Dev rebuild mid-script:**
    - the job is `lost` within 5 s; time whether the close frame or the heartbeat caused it;
    - the next hello, from the new session, finalises it;
    - note what Figma's undo does with the partial edits.
  - **A panel-only socket drop** (force one):
    - the job re-attaches, and the buffered answers flush;
    - a job that started during the drop reads `running`;
    - the chip line returns.
  - **Change-record cost:**
    - a 20k-node page and a page over 50k nodes;
    - `dynamic-page` with a guarded page switch;
    - a page deleted mid-job;
    - FigJam and Slides.
  - **The panel chip at 200 px:**
    - a long agent name, "+10" and "1234 done";
    - the collapsed bar and the dark theme;
    - the dashboard jobs line (the user's design check).
  - **Version mixes:**
    - a 0.13 leader with the new plugin: stderr noise, queue refusals;
    - a 0.13 plugin with the new leader.
  - **A hung script that is cancelled:** it releases the queue after 10 s.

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
  - From 3b's final review, also cover:
    - `relay.cancelled()`;
    - that a script must pause about 20 ms on a timer between steps, then call Figma, to be
      cancellable (the live check showed that awaiting a Figma call alone lets no cancel in), which replaces the guide's "a script cannot be stopped from
      outside" and "avoid awaits in loops" lines;
    - progress is throttled to 5 a second;
    - `stalled` also appears for jobs that never report progress, and means "not reporting", not
      "stuck";
    - a script that declares its own `figma` runs but can't be cancelled;
    - the guard is cooperative, not a security boundary.
  - From 3c's final review, also cover:
    - **`run_script` results** gain `changes`:
      - `changed` is always empty, with `counts.changed: null`; also cover `truncated` and the
        note;
      - which pages are compared;
      - that hand edits and other people's edits are included.
    - **Errors** end with a `Changes:` line; the full list is in `get_job`.
    - **Queueing:**
      - editing calls to one file run one at a time;
      - a call can answer `queued`, with `queuePosition` and the job it waits behind;
      - a quick editing call stuck behind a job is refused with "Not run … Nothing was
        changed";
      - a hung script, once cancelled, releases the queue after 10 s, and it can still write to
        layers it already holds.
    - **`get_job`:**
      - explain `queued` and `queuePosition`;
      - a `lost` job can return to `running` or settle late, so `lost` isn't a verdict;
      - a restarted plugin finalises its lost jobs.
    - **`cancel_job`:** a queued job is removed, and the answer says "Nothing was changed".
    - **`import_html_layers` and `render_diagram`:** their results gain `changes`.
    - **The disconnect error's job suffix.**
  - Run: `cd server && bun test src/instructions.test.ts`
  - Expected: PASS (length limits still hold).
- [ ] **Step 2: Run `finish-task`.** Bump to 0.14.0 and land it as in release 1, with the suite
      output in the PR. Mark 3a–3d done in the overview.

## Acceptance checks

- `jobs-live.mjs` passes on the release candidate, as leader and through a follower, with the
  output recorded in `live-check.md` and the PR.
- The release-3 PR is merged into `dev` after its review rounds.
