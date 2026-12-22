# Release 0.14.0 live check (shipping pass): 2026-12-19 and 2026-12-20

**Status: a rerun is due.** The code changed after this pass (review rounds 33 to 35), so it must be
repeated on the build that ships.

**The complete run on `0ba7f7f` passed** in a design file, a FigJam board and a Slides deck: the
tables under "Design file" and "FigJam and Slides". Earlier runs, their failures and the checks made
on other builds are described after them. What was not run is listed at the end. This completes the automated part
recorded in [`2026-11-14-release-3-live-check.md`](2026-11-14-release-3-live-check.md).

## Setup

- **Candidate:** branch `feat/relay-script-jobs` at `0ba7f7f`. Plugin build: `code.js` SHA-256
  `6b1d3bc072fcd703…`. The results in "Design file" and "FigJam and Slides" ran on
  this build on 2026-12-20, 00:26 to 00:40 IST. Checks made on other builds name them.
- **Relay:** the candidate's own leader on 127.0.0.1:2017 (`server/.smoke/hold-leader.mjs`,
  `FIGMA_DESIGN_RELAY_WAIT_MS=20000`). The Dev plugin dials its slot's port, 1998, where a small
  proxy passes everything to 2017 and can cut the socket on demand.
- **Calls:** every call went through a follower, so each one crossed the follower hop.
- **Figma:** the desktop app with the scratch files only: **DS** (design), an untitled FigJam board
  and an untitled Slides deck. The Dev plugin was relaunched in each file after the build.
- **Cleanup:** in the file under test, the suite fails a scenario whose own layers are still at the top of the current page
  (in Slides, also in a slide) after it cleans up. None did. Layers an earlier run left there are
  reported and left in place, not counted. It does not look on other pages.

## Design file

| Check                           | Result | Key evidence                                                                                                                                                                                                                      |
| ------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Automated suite                 | PASS   | 19 scenarios pass; `quick-call-overhead` is skipped (no baseline)                                                                                                                                                                 |
| Wait limit                      | PASS   | Answered `running` after 20,019 ms, then `get_job` returned the script's own result                                                                                                                                               |
| Cancel                          | PASS   | The loop stopped 156 ms after `cancel_job`; the record lists exactly the 44 frames made                                                                                                                                           |
| Queue                           | PASS   | The second script read `queued` at position 1 and started 18 ms after the first ended                                                                                                                                             |
| Progress                        | PASS   | 30 updates reached the relay while the script ran, 4.9 a second on average                                                                                                                                                        |
| Socket drop mid-job             | PASS   | running → lost → running → done                                                                                                                                                                                                   |
| Plugin relaunch mid-job         | PASS   | Read `lost` at once                                                                                                                                                                                                               |
| Import under another page       | PASS   | 4 created ids listed. A repeat with the same `requestKey` is marked duplicate and one wrapper exists. With the source file gone, the stored record is returned. A mistyped file key gives the source error                        |
| Hung, cancelled script          | PASS   | The queue moved on after 10,050 ms. The next job's `changes` are marked unreliable and name the hung job. The status page no longer shows it as active. A failing script beside it says "Unreliable: …" in its error text         |
| Stalled script                  | PASS   | Reads `stalled` after 120 s of silence, with the not-a-failure message                                                                                                                                                            |
| Quick edit stuck in the queue   | PASS   | `create_frame` was refused after 170 s with "Not run", and never ran afterwards                                                                                                                                                   |
| Socket drop with an edit queued | PASS   | A `create_frame` waiting behind a 20 s script when the socket dropped never ran. Its caller was told the edit "may still finish: check the file before retrying it"                                                               |
| Layer moved between pages       | PASS   | A script moved a frame in from a page it never opened, then threw. The error's `Changes:` line and `get_job` (`mayIncludeMoved: true`) both say a created id may be an existing layer                                             |
| Relay restart mid-job           | PASS   | The leader was stopped mid-job and a new one started. All three plugins reconnected with the same keys. The old job reads `lost` by id and `none` by its `requestKey`, both saying to make sure it has ended and inspect the file |
| Design-system search, all files | PASS   | Searched DS and said it skipped the FigJam board and the Slides deck                                                                                                                                                              |
| Relaunch after a hung script    | PASS   | The next record is clean again                                                                                                                                                                                                    |

## FigJam and Slides

`guard-apis`, `guard-basics`, `guard-namespaces`, `cancel-awaiting-loop`, `queue-two-scripts` and
`change-record` pass in both. In FigJam, `generate_diagram` sent twice with one `requestKey` drew
the diagram once.

## What the pass found in the suite

- In Slides, Figma moves a script's new layers from the page into a slide. The suite's cleanup now
  looks inside slides.
- The FigJam colour check read a palette as if it were a colour. It now uses a real palette entry.
- The progress check judged arrival times one second at a time, so one slow delivery could fail it.
  It now uses the average; unit tests hold the 200 ms gap where updates are sent.

## A covered Figma window slows timers to one a minute

A rerun on `8d2a941` passed the design-file suite, then failed the socket-drop case: running →
lost → running → `stalled`. Figma was fully covered by a full-screen game at the time. Measured in
that state, four 100 ms sleeps took 59.9, 60.0, 60.0 and 60.0 s, so a script that pauses between
batches advances one pause a minute, and `stalled` (two minutes with no report) was the true
answer. The run was stopped.

**Bringing Figma to the front did not end it.** The first run on `0ba7f7f` began after the game had
left the screen, with Figma in front and visible. 100 ms sleeps still took from 0.8 s to many
seconds, and a script's `figma.getNodeByIdAsync("0:0")` threw "Unable to establish connection to
Figma after 10 seconds". Of the 15 scenarios it reached, five failed: four with that error, and
`progress-rate`, which saw no progress. Relaunching the plugin changed nothing. Minimising the
Figma window and restoring it did: the same sleeps then took 100 to 107 ms, and the whole run was
repeated from the start with the results above. Time a few sleeps before a live run.

## Checks deferred by the first record

[`2026-11-14-release-3-live-check.md`](2026-11-14-release-3-live-check.md) left these to the
shipping pass. "By hand" means driven in Figma on 2026-12-18, on an earlier build of this branch
(`291fa9d`), and not repeated on `0ba7f7f`.

| Deferred check                                         | Where it stands                                                                |
| ------------------------------------------------------ | ------------------------------------------------------------------------------ |
| Closing the plugin mid-job                             | Run on `0ba7f7f` (table above)                                                 |
| A forced socket drop                                   | Run on `0ba7f7f` (table above)                                                 |
| `generate_diagram`, `import_html_layers` with a key    | Run on `0ba7f7f` (above)                                                       |
| `stalled` and `hung-release`                           | Run on `0ba7f7f` (table above)                                                 |
| A Dev rebuild mid-job                                  | By hand on `291fa9d`: PASS. Due again on the final build                       |
| Hand edits during a script, and the undo boundaries    | By hand on `291fa9d`: PASS (three undo cases). Due again on the final build    |
| Two windows of one file (the copy gets its own key)    | Run for release 2, which owns the re-keying; not run with a job on this branch |
| The suite as the leader itself, not through a follower | **Not run.** Every pass so far went through a follower. Due on the final build |
| Version mixes, timing baselines, the panel's look      | Not run: see below                                                             |

## Not run

- Older plugin with this relay, and this plugin with an older relay (covered by unit tests only).
- Client timeouts in Codex and Claude Code, and a follower held for 170 s at the default limit.
- The timing comparisons that need a baseline relay: `quick-call-overhead`, `guard-overhead`,
  `change-record` cost and parameter hashing.
- Dev Mode: it needs a paid seat.
- The look of the panel's job line and the status page: the user's design check.
