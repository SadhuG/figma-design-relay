# Release 0.14.0 live check (shipping pass): 2026-12-19 to 2026-12-22

**Status: passed on the final build, `296946b`**, on 2026-12-22, in a design file, a FigJam board
and a Slides deck. "The final build" lists what was run on it. The tables before that section are
the fuller run on `8a6439e` the same morning; the commits between the two are covered under "After
the candidate" and "The final build". Earlier runs, on
`0ba7f7f` (2026-12-20) and on the commits of review rounds 35 to 39, are superseded; what they
found is described after the tables. "The 26 manual items" says which of them were run and which
were not. This completes the automated part recorded in
[`2026-11-14-release-3-live-check.md`](2026-11-14-release-3-live-check.md).

## Setup

- **Candidate:** branch `feat/relay-script-jobs` at `8a6439e`. Plugin build: `code.js` SHA-256
  `72c5bb821529433a…`. All times are IST, 11:00 to 11:18.
- **Relay:** the candidate's own leader on 127.0.0.1:2017 (`server/.smoke/hold-leader.mjs`,
  `FIGMA_DESIGN_RELAY_WAIT_MS=20000`). The Dev plugin dials its slot's port, 1998, where a small
  proxy passes everything to 2017 and can cut the socket on demand.
- **Calls:** every call went through a follower, so each one crossed the follower hop, except in
  the run where the suite was the leader itself.
- **Figma:** the desktop app with the scratch files only: **DS** (design), an untitled FigJam board
  and an untitled Slides deck. The Dev plugin was relaunched in each file after the build.
- **Cleanup:** in the file under test, the suite fails a scenario whose own layers are still at the
  top of the current page (in Slides, also in a slide) after it cleans up. None did. Layers an
  earlier run left there are reported and left in place, not counted. A search of every page of DS
  at the end of its checks found no test layers.

## Design file

A row marked † was observed in the controlling session, from a one-off probe or a step driven
beside the automated run, so the suite's own log doesn't show it.

| Check                             | Result | Key evidence                                                                                                                                                                                               |
| --------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Automated suite                   | PASS   | 19 scenarios pass; `quick-call-overhead` is skipped (no baseline)                                                                                                                                          |
| Suite as the leader itself        | PASS   | The same 19 pass with no follower in between                                                                                                                                                               |
| Wait limit                        | PASS   | Answered `running` after 20,007 ms, then `get_job` returned the script's own result                                                                                                                        |
| Cancel                            | PASS   | The loop stopped 86 ms after `cancel_job`; the record lists exactly the 56 frames made                                                                                                                     |
| Cancel a script ran past †        | PASS   | It ended by itself; its answer, and a retry with the same `requestKey`, both carry the note that a cancel was requested and its work may be incomplete                                                     |
| Queue                             | PASS   | The second script read `queued` at position 1 and started 16 ms after the first ended                                                                                                                      |
| Progress                          | PASS   | 29 updates reached the relay while the script ran, 4.9 a second on average                                                                                                                                 |
| A script with its own `figma` †   | PASS   | It runs, its `relay.progress` reaches `get_job`, and it says it can't be cancelled                                                                                                                         |
| A script with fonts to load †     | PASS   | The panel reads `Script 50% · tool-smoke`                                                                                                                                                                  |
| Socket drop mid-job               | PASS   | running → lost → running → done, with progress heard after the reconnect                                                                                                                                   |
| Plugin closed mid-job             | PASS   | Read `lost` at once                                                                                                                                                                                        |
| Dev rebuild mid-job †             | PASS   | Read `lost` at once; the plugin was relaunched afterwards                                                                                                                                                  |
| Relay stopped mid-call †          | PASS   | The script's caller was told that Figma may still be running it, and a queued `create_frame`'s that the edit may still finish                                                                              |
| Relay restart †                   | PASS   | All three plugins reconnected with the same keys. The old job reads `lost` by id and `none` by its `requestKey`, both saying to make sure it has ended and inspect the file                                |
| Import under another page †       | PASS   | 4 created ids listed. A repeat with the same `requestKey` is marked duplicate and one wrapper exists. With the source file gone, the stored record is returned. A mistyped file key gives the source error |
| Hung, cancelled script            | PASS   | The queue moved on after 10,041 ms. The next job's `changes` are marked unreliable and name the hung job. A failing script beside it says "Unreliable: …" in its error text †                              |
| Stalled script                    | PASS   | Reads `stalled` after 120 s of silence, with the not-a-failure message                                                                                                                                     |
| Quick edit stuck in the queue     | PASS   | `create_frame` was refused after 170 s with "Not run", and never ran afterwards                                                                                                                            |
| Socket drop with an edit queued † | PASS   | A `create_frame` waiting behind a 20 s script when the socket dropped never ran. Its caller was told the edit may still finish                                                                             |
| Layer moved between pages †       | PASS   | A script moved a frame in from a page it never opened, then threw. The error's `Changes:` line and `get_job` (`mayIncludeMoved: true`) both say a created id may be an existing layer                      |
| Hand edits during a script †      | PASS   | A rectangle drawn by hand during an 80-frame script: the record lists 81 created layers and says others' edits may be included                                                                             |
| Undo †                            | PASS   | One Ctrl+Z takes back one script's 5 frames; after two scripts sent together, each takes back one script's; after a cancelled script, one takes back all 71 frames it had made                             |
| Design-system search, all files † | PASS   | Searched DS and said it skipped the FigJam board and the Slides deck                                                                                                                                       |

## Version mixes

With a 0.13.0 leader (the stable release's build), this build's plugin and this build's follower:

- All three plugins connected under the same keys, and `list_files` warned about both mismatches.
- When the socket dropped, the 0.13.0 leader said only "Plugin disconnected". The follower added
  that Figma may still be running the script, or that the quick edit may still finish.
- The plugin reconnected and ran the next script.
- A script that calls `relay.progress` returned its result, and a `create_frame` sent while a
  script ran waited for it and then ran.
- The follower refused a call with a `requestKey`, and `get_job`, saying that nothing was sent to
  Figma and to restart the older session.

A request as a 0.13 follower sends it, to this build's leader, got the script's result after 24 s;
a current follower's got `running` after 20 s.

## After the candidate

`5159d13` changes one condition in the follower: a refused connection is also recognised in the
form Bun on Linux reports, which CI's tests hit. The relay runs under Node, whose form was already
recognised, and the plugin is unchanged. On that build, the relay stop, the restart and the 0.13.0
leader checks were repeated on 2026-12-22 at 11:20 and passed. At 11:24 a real handover was checked
on it: two sessions ran on port 1998, the leader's process was killed mid-job, and the follower
already running took over. The plugin was connected to it within 5.2 s with the same key, and the
old job read `lost` with the inspect-first advice. The last two 0.13.0 points under "Version mixes"
were checked then too.

## The final build

`8586bef` and `296946b` changed the plugin and the relay after CodeRabbit's review, so the affected
checks were repeated on `296946b` (plugin `code.js` SHA-256 `d58dc9a715b6346e…`; `8586bef` itself
was not run live). Same setup as above; FigJam at 11:50 IST, the rest 12:09 to 12:54.

| Check                               | Result | Key evidence                                                                                                                                                                         |
| ----------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| FigJam and Slides                   | PASS   | The six scenarios listed under "FigJam and Slides" in each; the keyed diagram was drawn once                                                                                         |
| Design file: automated suite        | PASS   | 19 scenarios through a follower; `quick-call-overhead` skipped (no baseline)                                                                                                         |
| Hidden layers in instances †        | PASS   | A script that turns on `figma.skipInvisibleInstanceChildren`, and the one after it, list no hidden layer as removed                                                                  |
| Socket drop mid-job                 | PASS   | running → lost → running → done                                                                                                                                                      |
| The panel through a drop †          | PASS   | One capture a second: `Script 36%`, then `Relay lost · retry in 1 s`, then `Script 46%` again 1.8 s after the drop                                                                   |
| Plugin closed mid-job               | PASS   | Read `lost` at once                                                                                                                                                                  |
| Dev rebuild mid-job                 | PASS   | `lost` 0.4 s after the new build was written (limit 5 s), now timed from the build and not from the person's Enter                                                                   |
| Hung, stalled and refused calls     | PASS   | The queue moved on after 10,066 ms; `stalled` after 120 s; a queued `create_frame` refused after 170 s and never run                                                                 |
| Import, moved layer, queued edit †  | PASS   | As in the "Design file" table                                                                                                                                                        |
| Own `figma`, keyed retry, cancels † | PASS   | As in the "Design file" table; a request as a 0.13 follower sends it got its result after 24 s                                                                                       |
| Relay stopped, restarted, 0.13.0 †  | PASS   | Both callers told what may still be running; the old job `lost` by id and `none` by key; with a 0.13.0 leader, the drop advice, the reconnect and the refusals                       |
| Handover to a running follower †    | PASS   | Took over with the plugin back 1.0 s after the leader was killed; the old job read `lost`                                                                                            |
| Suite as the leader itself          | PASS   | The same 19 scenarios, on port 1998 with no follower or proxy                                                                                                                        |
| Quick-call overhead †               | PASS   | Median of 50 `get_selection` calls, three times each: 1.5 to 3.9 ms on this build, 1.3 to 3.0 ms with a 0.13.0 relay (limit: 10 ms more). See below                                  |
| Real wait limit through a follower  | PASS   | No wait setting on the leader: `running` after 170,010 ms, then `get_job` returned the script's result                                                                               |
| Cancel after a relaunch †           | PASS   | The job stays `lost`; `cancel_job` says no cancel could be sent and to make sure the script has ended. Once the plugin is back it refuses that file key as another run of the plugin |
| Cancel after a re-attach †          | PASS   | lost → running → `cancelled`. The record lists all the frames made (5 of 5, then 4 of 4), in the answer to a repeated key too                                                        |
| 0.13.0 plugin with this relay †     | PASS   | See below                                                                                                                                                                            |

**Quick calls.** The two builds were measured one after the other in DS, not side by side: the Dev
plugin dials a single port. The loop is the one `quick-call-overhead` uses. This relay with this
plugin gave 2.6, 2.6 and 1.9 ms, and later 3.9, 1.5 and 2.2 ms. A 0.13.0 relay with a 0.13.0 plugin
gave 2.8, 2.6 and 2.5 ms, and later 1.4, 1.3 and 1.5 ms; with this plugin, 2.9, 3.0 and 2.5 ms.

**A 0.13.0 plugin with this relay.** 0.13.0's plugin was built for the Dev slot and loaded in
place of this one, which was put back afterwards (same SHA-256). `list_files` warned about the
version. Short scripts and reads worked. A 24 s script answered `running` after 20,005 ms, and
`get_job` then read `done`. `cancel_job` was refused with the advice to relaunch the plugin. A
`create_frame` ran beside a script, as 0.13.0 has no queue. The first attempt ran while Figma was
slowing timers ("A covered Figma window" below) and was repeated.

Not repeated on it: undo, hand edits during a script, and the all-files design-system search. They
passed on `8a6439e`. DS had no test layers at the end.

## FigJam and Slides

`guard-apis`, `guard-basics`, `guard-namespaces`, `cancel-awaiting-loop`, `queue-two-scripts` and
`change-record` pass in both. In FigJam, `generate_diagram` sent twice with one `requestKey` drew
the diagram once.

## What the earlier passes found

- In Slides, Figma moves a script's new layers from the page into a slide. The suite's cleanup now
  looks inside slides.
- The FigJam colour check read a palette as if it were a colour. It now uses a real palette entry.
- The progress check judged arrival times one second at a time, so one slow delivery could fail it.
  It now uses the average; unit tests hold the 200 ms gap where updates are sent.
- **A relay killed mid-call** (found on `34159d2`): a follower's caller heard only "fetch failed",
  which invites a blind retry. It now hears what may still be running (table above).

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
repeated from the start and passed. The slowdown came back on 2026-12-22 at about 12:48 with DS in
front and nobody at the computer: 400 ms sleeps took several seconds until the window was minimised
and restored. Time a few sleeps before a live run.

## The 26 manual items

`bun server/.smoke/jobs-live.mjs --list` prints them. "Run" means that the
behaviour the item is about was checked on `8a6439e`, `5159d13` or `296946b`. Finer details an item asks to
record were not collected unless they are given here.

| Item                                              | Where it stands                                                                                                                                                                                                                                     |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 plugin-close-lost, 4 socket-drop-reattach       | Run (table above). For the drop, buffered replies and a job started during it were not looked at                                                                                                                                                    |
| 3 dev-rebuild-lost, 5 hand-edits-during-script    | Run (table above). Undo after a rebuild or a hand edit was not checked                                                                                                                                                                              |
| 2 reconnect-keeps-file-key                        | Run: the keys stayed the same after every relaunch, drop and relay restart                                                                                                                                                                          |
| 6 hand-page-switch                                | **Not run**                                                                                                                                                                                                                                         |
| 7 two-undos, 8 one-undo-per-script                | Run (table above)                                                                                                                                                                                                                                   |
| 9 cancel-after-relaunch                           | Run on `296946b`, both states                                                                                                                                                                                                                       |
| 10 cancel-font-preload                            | Run on an earlier build (2026-12-18): the script's body never ran, and the job read `cancelled`. Not repeated                                                                                                                                       |
| 11 await-kinds-background, 12 background-progress | **Not run**                                                                                                                                                                                                                                         |
| 13 guard-apis-editors                             | Run in design, FigJam and Slides. **Not run:** the refusal in Dev Mode, which needs a paid seat                                                                                                                                                     |
| 14 guard-overhead, 25 hashing-cost                | **Not run**: they need a second relay with its own plugin, or a very large import. Quick-call overhead was measured (above)                                                                                                                         |
| 15 change-record-cost                             | **Not run.** `change-record` itself passes in all three editors                                                                                                                                                                                     |
| 16 chip-and-dashboard                             | The user's design check. Only the font script's job line was looked at                                                                                                                                                                              |
| 17 version-mixes                                  | In part: a 0.13.0 leader with this plugin and follower, a request as a 0.13 follower sends it, and a 0.13.0 plugin with this relay, `cancel_job` included. **Not run:** a big read, a queue refusal and the leader's log noise with a 0.13.0 leader |
| 18 codex-timeout, 19 claude-code-esc              | **Not run**                                                                                                                                                                                                                                         |
| 20 follower-170s                                  | Run on `296946b`: the real 170 s limit through a follower                                                                                                                                                                                           |
| 21 blocking-no-awaits                             | **Not run**                                                                                                                                                                                                                                         |
| 22 leader-handover                                | Run on `5159d13` and `296946b` with a second session taking over                                                                                                                                                                                    |
| 23 search-over-limit                              | **Not run**                                                                                                                                                                                                                                         |
| 24 request-key-other-tools                        | Run (import above, diagram in FigJam)                                                                                                                                                                                                               |
| 26 cancel-through-follower                        | Run: the whole suite went through a follower                                                                                                                                                                                                        |

Also not run: two windows of one file with a job running. Release 2, which owns the re-keying, was
checked with two windows.
