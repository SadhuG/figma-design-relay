# Release 0.14.0 live check (automated part): 2026-11-14

**Overall: the automated suite passes. The manual, slow and baseline items are deferred** to the
shipping pass, which the user scheduled for after all phases are built.

## Setup

- **Candidate:**
  - Branch `feat/relay-script-jobs`.
  - Code at `6560aaa` (3a–3c complete).
  - Suite at `a3d6867`.
  - Plugin build: `code.js` SHA-256 `d97f4530c28b65df…`, `index.html` SHA-256 `b9d26a35549216c4…`.
- **Relay:**
  - The leader runs on 127.0.0.1:1998, held by `server/.smoke/hold-leader.mjs` with `FIGMA_DESIGN_RELAY_WAIT_MS=20000`.
  - The suite ran as a follower: `bun server/.smoke/jobs-live.mjs --port 1998 --follower --file <Screen> --wait-ms 20000`.
  - Every call went through the follower hop.
- **Figma:**
  - File: the scratch design file **Screen**, key `relay-mwfobz4l-p0bnifkw`.
  - Plugin: "Figma Design Relay (Dev: script-jobs, port 1998)", imported and launched by a Codex computer-use agent.
- **Cleanup:** every scenario removed its `JOBS-LIVE-` layers. The suite fails a scenario that leaves any behind, and none did.

## Results (runs 1–5)

| Scenario                                                            | Result | Key evidence                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| timeout-running                                                     | PASS   | Answered `running` after 20,007 ms; `get_job` returned the script's own result                                                                                                                                                                              |
| request-key-once                                                    | PASS   | Same key twice gave one frame, and the second answer was a duplicate. A different script on the same key was refused                                                                                                                                        |
| request-key-second-session                                          | PASS   | The same key from a second session came back as a duplicate while the first job ran                                                                                                                                                                         |
| cancel-awaiting-loop                                                | PASS   | Cancelled at 2 s. The loop stopped within 0.1–0.9 s, and the record listed exactly the frames made                                                                                                                                                          |
| cancel-queued-job                                                   | PASS   | Removed from the queue: "Nothing was changed"                                                                                                                                                                                                               |
| queue-two-scripts                                                   | PASS   | B read `queued` at position 1 and started 35–37 ms after A ended. Layers were not interleaved                                                                                                                                                               |
| progress-rate                                                       | PASS   | At most 5 progress arrivals a second                                                                                                                                                                                                                        |
| change-record                                                       | PASS   | Created 2, removed 1, `changed: null`. A failure's error carries a `Changes:` line                                                                                                                                                                          |
| unguarded-const-figma                                               | PASS   | Ran with the unguarded note, and its cancel answered `cannot-stop`                                                                                                                                                                                          |
| guard-namespaces / guard-basics / guard-held-namespace / guard-apis | PASS   | The guarded and real `figma` agree: 0 enumerable keys and 117 own names. `figma.mixed` is one symbol, and `viewport.center` round-trips. 8 Figma APIs worked through the guard, and `figma.off` removed its handler. A held namespace throws after a cancel |
| redeclarations                                                      | PASS   | `const relay`, `function relay` and `const figma` all run. Only `const figma` is unguarded                                                                                                                                                                  |
| await-kinds / cancel-needs-a-pause                                  | PASS   | See the cancel finding below                                                                                                                                                                                                                                |
| cancel-sync-loop                                                    | PASS   | A loop with no awaits can't receive a cancel. The job ends `done` with "a cancel was requested, but the script finished first"                                                                                                                              |
| cancel-then-rerun                                                   | PASS   | A re-run sent straight after a cancel started only after the cancelled script stopped                                                                                                                                                                       |
| queued-create-frame-refused (slow)                                  | PASS   | A `create_frame` stuck behind a 200 s script was refused at 171 s with "Not run", and it never ran afterwards                                                                                                                                               |
| screenshot-1440x9000                                                | PASS   | 5 labelled tiles in 2.4 s                                                                                                                                                                                                                                   |
| quick-call-overhead                                                 | SKIP   | No baseline given (deferred)                                                                                                                                                                                                                                |

## Finding: what lets a cancel through

A loop step had the form `await <pause>; figma.currentPage.name;`, and `cancel_job` was sent at 2 s. The jobs were matched by `requestKey`.

| Pause between steps                    | Cancel received                 | Script stopped                                                         |
| -------------------------------------- | ------------------------------- | ---------------------------------------------------------------------- |
| `setTimeout` 20 ms                     | yes                             | **yes, 0.3–1.3 s after the cancel**                                    |
| `setTimeout` 0 ms                      | yes                             | no: it ran far past its own 8 s limit (0 ms timers starve the sandbox) |
| `await figma.getNodeByIdAsync(…)` only | no (not until the script ended) | no                                                                     |
| `await Promise.resolve()` only         | no                              | no                                                                     |

**Conclusion for agents:** to make a long script cancellable, pause about 20 ms between steps (`await new Promise(r => setTimeout(r, 20))`) and keep calling `figma`. Awaiting Figma's own async calls doesn't let a cancel in.

## Other observations

- **Timers slow down when Figma isn't visible.** Background tabs, and a Figma window behind another app, throttle timers. With the window behind T3 Code, a 100 ms sleep took about 0.9 s per step. Time-based checks should run with Figma in front.
- **Every Dev plugin build has its own file keys.** The release-2 and release-3 Dev plugins have different plugin ids, so the same file has a different key under each one (the stored id is per plugin).

## Deferred to the shipping pass

These need a person at Figma, a second relay, or a long run:

- the 26 `MANUAL` items the suite prints, including:
  - closing the plugin mid-job;
  - a Dev rebuild mid-job;
  - a forced socket drop;
  - hand edits and the undo boundaries;
  - two windows;
  - version mixes;
  - the chip's look at 200 px and the dashboard jobs line (the user's design check);
  - `generate_diagram` and `import_html_layers` with `requestKey`;
- the slow `stalled`, `hung-release` and `guard-overhead` scenarios;
- `quick-call-overhead` against the stable 1994 baseline;
- running the suite with its own leader as well as through a follower.
