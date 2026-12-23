# Plugin slim-down (0.15.1) live check: 2026-12-23

**Status: passed**, in a design file, a FigJam board and a Slides deck. 0.15.1 halves the plugin's
source and tests and should change nothing a user sees, so the check runs almost every tool once
rather than testing a new feature.

## Setup

- **Candidate:** branch `chore/plugin-slim` at `8f3c548`, the last commit that changes code.
  `plugin/dist/code.js` SHA-256 `6442f3f043997529…`, `index.html` `d54b6c1f56bac860…`.
- **Earlier build:** the rows marked † ran on `e843415` only. The commits from there to `8f3c548`
  change the deep layout check's colour matching, page loading in a prototype trace, how a Dev
  build stores its theme, the panel's cap on open requests and the ranking of free spots, and tidy the code for a turned
  layer's corners and the diagram answer.
- **Relay:** the candidate's own leader on 127.0.0.1:1995 (`server/.smoke/hold-leader.mjs`),
  restarted once in the middle with `FIGMA_DESIGN_RELAY_WAIT_MS=20000` for the job scenarios. The
  Dev plugin (**Dev: plugin-slim, port 1995**) was started in each file after each build.
- **Calls:** through a follower, so each one crossed the follower hop.
- **Figma:** the desktop app on a Starter plan, with scratch files only: **DS** (design), an
  untitled FigJam board and an untitled Slides deck.
- **Cleanup:** the pages, sections and layers the runs made were removed, two test diagrams in
  FigJam by hand.

## Tools

| Editor | Calls checked | Passed | What was run                                                                                                                                                                                                                                                                                                      |
| ------ | ------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Design | 91            | 91     | Creating, styling, text, layout, sections, grouping, reparenting, duplicating, batches, free space, layout check and tree, design context, screenshots (tiled too), prototypes, motion reads, search, Code Connect context, a read in parts, HTML import, libraries, helpers, scripts and a repeated `requestKey` |
| FigJam | 34            | 33     | Section, sticky, shape, connectors (labelled, free ends, self loop), a diagram, board context, refusals of design tools, reads, helpers and scripts                                                                                                                                                               |
| Slides | 24            | 24     | Fills and sizes on a slide layer, refusals, reads, libraries, helpers and scripts                                                                                                                                                                                                                                 |

The FigJam miss is `get_libraries`, which answers `TypeError: cannot read property
'getAvailableLibraryVariableCollectionsAsync' of undefined`: Figma gave the plugin no
`figma.teamLibrary` on that board. 0.15.0 reads it the same way, so this is not new, and it is left
for a later fix.

The three runs gave the same results on `e843415`, and the design run on `4f0cd24` too. The pictures
of the design file's test page and of the imported HTML are identical in all of its runs.

## Panel

| Case                           | Result | What was seen                                                                                |
| ------------------------------ | ------ | -------------------------------------------------------------------------------------------- |
| Connected, light and dark      | PASS   | "Live on port 1995", the Dev pill; light in FigJam, dark in the design file, following Figma |
| Relay stopped †                | PASS   | "Relay lost · retry in 3 s", "(no answer)" and **Retry now**                                 |
| Relay started again †          | PASS   | All three files came back by themselves with the same file keys                              |
| A call and a script running    | PASS   | "… is working" for a call and "Script · …" for a job, with the agent's name                  |
| Collapse and expand †          | PASS   | The small bar shows the running script; it opens again to the full size                      |
| Theme switch (Dev builds only) | PASS   | One click gives "Light · override", the next goes back to "Dark · Figma"                     |

## Jobs

`server/.smoke/jobs-live.mjs` through a follower, in DS: 19 passed, none failed and one was skipped
(quick-call overhead, which needs a baseline build), the same as for 0.15.0.

Six of the scenarios also ran in FigJam and in Slides †: the three script-guard ones, the change
record, cancelling a script and two scripts in a queue. All six pass in both. With the two tabs in
the background, the cancel and queue scenarios first failed with Figma's own "Unable to establish
connection to Figma after 10 seconds"; with the tab in front they pass.

| Case                  | Result | What was seen                                                         |
| --------------------- | ------ | --------------------------------------------------------------------- |
| One undo per script † | PASS   | A script made five frames with pauses between; one Ctrl+Z removed all |

## Not run

- **Dev Mode:** it needs a paid seat, as in earlier releases. Unit tests cover its refusals.
- **By hand:** the manual steps `jobs-live.mjs` lists, such as closing the plugin during a job or two
  windows on one file.
