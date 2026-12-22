# Release 0.15.0 live check: 2026-12-22 to 2026-12-23

**Status: passed**, in a design file, a FigJam board and a Slides deck, for every case that was run.
The main run was on `b8e6015`. Review then changed the page script of the HTML import, and nothing
else that runs, up to the final build, `da6a41f`; the import and a few cases still open were run on
that. The rows marked † ran a few hours earlier on `8aad272`. The commits from there to `b8e6015`
change only the page script (layers inside boxless wrappers are kept, and CSS masks are counted in
`skipped`), one word in the plan-limit hint, tool wording and docs, and each of those was run again
on `b8e6015`. "Not run" lists the cases of the plan's list that were left out.

## Setup

- **Candidate:** branch `feat/relay-polish` at `b8e6015`, then `da6a41f`. Both give the same
  plugin build: `code.js` SHA-256 `30473c8525f76e06…`.
- **Relay:** the candidate's own leader on 127.0.0.1:1999 (`server/.smoke/hold-leader.mjs`,
  `FIGMA_DESIGN_RELAY_WAIT_MS=20000`), restarted after the build. The Dev plugin (**Dev: polish,
  port 1999**) was relaunched in each file.
- **Calls:** through a follower, so each one crossed the follower hop.
- **Figma:** the desktop app on a Starter plan, with scratch files only: **DS** (design), an
  untitled FigJam board and an untitled Slides deck.
- **Cleanup:** the run's test page was removed. DS was left with the two pages it had before.

## Scripts and images (phase 4a)

| Case                        | Result | What was seen                                                                                                                                                                                                                                |
| --------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Saved helpers               | PASS   | Saved once and used by later scripts; three 50,000-character helpers in one script; an error inside a helper names the helper                                                                                                                |
| Helper too big for Figma    | PASS   | 49,940 Chinese characters pass our limit but not Figma's 100 kB: refused with what to do                                                                                                                                                     |
| Cancel inside a helper      | PASS   | Stopped 26 ms after `cancel_job`; `list` answered in 33 ms while the script ran                                                                                                                                                              |
| Upload once                 | PASS   | 20 placements of one photo, 1 upload: the 19 repeats answered `reused: true`. A burst of 5 shared 1 upload                                                                                                                                   |
| Shrinking                   | PASS   | 6000 px PNG, JPEG and WebP became 4096×2731 in 3.5 to 4.0 s; four at once took 10 s; an 8064×6048 photo and a 5000 px GIF were refused                                                                                                       |
| `downscale: false`          | PASS   | Refused for an oversized image, also when a shrunk copy was already cached                                                                                                                                                                   |
| Rotated phone photo (EXIF)  | PASS   | Upright after shrinking. Figma turns an unshrunk one upright by itself                                                                                                                                                                       |
| `targetNodeId`              | PASS   | With an image already uploaded, through a follower: a rectangle, a frame and a layer inside an instance filled; text with mixed fills refused without `replaceFills` and filled with it; a group and a page refused with advice              |
| One undo †                  | PASS   | Ctrl+Z removed the image fill and nothing else                                                                                                                                                                                               |
| Image used across files     | PASS   | Figma answers "unknown" in the FigJam and Slides files for an image uploaded in DS, so an image id is only good in its own file                                                                                                              |
| Close and reopen the file † | PASS   | With the plugin started again and a fresh session: same file key and `hasNotes`; the earlier note was read; a script used the saved helper; `whoami` still gave the plan limit; the uploaded image was still there and could be placed again |
| FigJam and Slides           | PASS   | Save, use, list and delete work; the image tools are refused there with a clear message                                                                                                                                                      |

## Reads and canvas (phase 4b)

| Case                      | Result | What was seen                                                                                                                                                                                                                                          |
| ------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Paged read                | PASS   | 3 parts joined to all 1,083 layers, none twice; the same page with `fields` came whole in 825 ms                                                                                                                                                       |
| Edit between two parts    | PASS   | After `set_solid_fill` through the relay the next part is refused and says to start again; after a `file_notes` append it is not. With a script running, no cursor is given and the answer says why                                                    |
| Hand edit between parts † | PASS   | A rectangle drawn by hand on the page made the cursor stale                                                                                                                                                                                            |
| Hand edit on another page | PASS   | A rectangle drawn by hand on another page left the cursor good, and so did switching pages                                                                                                                                                             |
| Design context in parts   | PASS   | 3 parts; the screenshot came with the first only                                                                                                                                                                                                       |
| `find_free_space`         | PASS   | Three placements, one plain, one with `nearNodeId` and one with `prefer: "below"`, no overlap; a frame created at a section's `relativeX` and `relativeY` landed inside and clear; 240 ms on a page with 3,000 extra layers; also in FigJam and Slides |
| `file_notes`              | PASS   | Read, append and replace in all three editors; a second session read the first one's note; `hasNotes` changed in `list_files` without a reconnect; the agent's name arrives through leader and follower; over 20,000 characters is refused with advice |
| Undo of a note †          | PASS   | Ctrl+Z after an append removes the note                                                                                                                                                                                                                |
| Plan limits               | PASS   | Figma's real refusal of a second mode gives the hint "1 mode per collection"; `whoami` then reports it                                                                                                                                                 |

## HTML import (phase 4c)

| Case                      | Result | What was seen                                                                                                                                                                                                                           |
| ------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fidelity page             | PASS   | 38 layers, 3 images, Arial Regular and Bold; compared side by side with the browser; `skipped` lists a gradient, a pseudo-element and a transform                                                                                       |
| Repeat with a requestKey  | PASS   | Answered as a duplicate, nothing drawn twice                                                                                                                                                                                            |
| Images                    | PASS   | Data URL, workspace file, `file:` and web address placed, with a WebP `<img>` and a 6000 px JPEG that was shrunk; a private address, an SVG file and an AVIF file each refused with a note                                              |
| About 40 MB of images     | PASS   | 38.1 MB in 19 images through a follower: 14.6 s                                                                                                                                                                                         |
| Chinese text              | PASS   | 33,000 characters arrived whole through a follower                                                                                                                                                                                      |
| Depth                     | PASS   | About 490 nested levels import; 502 are refused                                                                                                                                                                                         |
| `github.com/about`        | PASS   | 666 layers. The first try lost content inside boxless wrappers (657 layers); fixed in `b8e6015` and run again                                                                                                                           |
| Wikipedia, "Typography"   | PASS   | 3,872 layers (3,841 before the fix); 11 masks are now reported as skipped                                                                                                                                                               |
| Loading the page script † | PASS   | By script tag and by address on a localhost page. On a public site the browser blocks the address, so the guide now says to load the file from disk; a site with a strict security policy also needs `bypassCSP`. The page is unchanged |
| Time to read a page †     | —      | GitHub 0.7 to 0.8 s, Wikipedia 1.6 to 2.8 s                                                                                                                                                                                             |

## Status page and history (phase 4d)

| Case                     | Result | What was seen                                                                                                                                                                                                                                |
| ------------------------ | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Counts                   | PASS   | A scripted run gave exactly the calls and the plugin, not-connected and validation errors it made; a cancelled job was counted as cancelled                                                                                                  |
| Times, repeats and rate  | PASS   | The figures of the whole check, recounted from the history file: calls, errors by kind, median, slowest, answered running and duplicates agree for all 17 tools, and so does the summary line (755 calls, 8% errors, 9 duplicates prevented) |
| Relay restart †          | PASS   | The session view empties and the 7-day view keeps its rows                                                                                                                                                                                   |
| Leader handover †        | PASS   | The next leader adds to the same file                                                                                                                                                                                                        |
| What the file holds †    | PASS   | `history-dev-2015.jsonl`: tool names, times, outcomes and the version. No parameters, ids or error text                                                                                                                                      |
| Blocked history folder † | PASS   | Tool calls work, the page shows a warning, and it clears once the folder can be written                                                                                                                                                      |
| In the browser †         | PASS   | Session / Last 7 days holds over several refreshes by mouse and by keyboard; light and dark; the table scrolls by itself at phone width; no security-policy errors (one missing tab icon)                                                    |

The history cases ran on a spare dev port, 2015, with a temporary home folder.

## Jobs

`server/.smoke/jobs-live.mjs` through a follower, in DS: 19 passed, none failed and one was skipped (quick-call overhead, which needs a
baseline build) on the candidate.
The six scenarios for other editors passed in FigJam and in Slides †.

| Case                               | Result | What was seen                                                                                                                                                                                   |
| ---------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A job silent for two minutes       | PASS   | Reads `stalled` after 120 s, with the message that this is not a failure                                                                                                                        |
| Plugin relaunched during a job     | PASS   | The status page shows it running, then lost                                                                                                                                                     |
| Same requestKey, plugin now closed | PASS   | A script using a helper and an HTML import each get their stored answer; a failed script gets its own error and list of changes; a reused key is a conflict; a new key is refused, nothing sent |

## The final build, `da6a41f`

In DS, through a follower, on 2026-12-23 at 01:33 IST. The pages were exported in Chrome with this
build's page script.

| Case                                     | Result | What was seen                                                                                                                                                                                                                                             |
| ---------------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The review's findings on one page        | PASS   | A selected wrapper with no box brings both its rows; an icon clipped by a zero-width box stays out; a positioned badge the browser shows stays in; `<picture>` brings the version the browser shows, and WebP where that is AVIF. All three images placed |
| `github.com/about` and the fidelity page | PASS   | 669 and 38 layers, all placed                                                                                                                                                                                                                             |
| Layers from another exporter             | PASS   | Import, with a note that the relay's own page script reports more                                                                                                                                                                                         |
| Design context in parts, with icons      | PASS   | The icon is exported with the part that holds it; `depth` is kept; a selection of two large frames answers in parts, ending with the "More:" line                                                                                                         |
| Plan limit in a long script              | PASS   | The script answers `running`, and `get_job` then gives the refusal with the hint                                                                                                                                                                          |
| Error inside a helper's function         | —      | Figma gives the message but no line number                                                                                                                                                                                                                |

GitHub's page changes between visits: 666 or 669 layers with the same script. Old and new script,
run on one visit, gave the same layers.

## Older versions beside this one †

| Mix                                           | Result | What was seen                                                                                                                                                                                                                |
| --------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0.14.0 leader, this plugin and a new follower | PASS   | The new features are refused with "Nothing was sent"; everything else works, and `create_image` sent twice placed the image twice, uploading each time. The old leader logs one "Invalid response from plugin" for each file |
| 0.14.0 plugin, this relay                     | PASS   | The new features are refused with advice to relaunch the plugin; everything else works, and `create_image` sent twice fell back to sending the image and placed it twice                                                     |

## Known limits

- A wrapped paragraph that mixes styles can overlap itself after an HTML import (in the guide).
  The fidelity page has one, and it did.
- Figma doesn't tell a plugin about Ctrl+Z of the plugin's own edit, so that undo doesn't make a
  cursor stale: tried †, and the next part still arrived (in the reference). A layer edit made
  through the relay retires every cursor in the file; a `file_notes` append doesn't.
- At phone width the status page's Tool calls list is wider than the screen. 0.14.0 does the same.

## Not run

- **Dev Mode:** it needs a paid seat, as in release 3. Unit tests cover its refusals.
- **A second person:** a collaborator's edit during a paged read, and an image fill seen by a second
  viewer.
- **The brand file's biggest page and `whoami` on it:** those are real files, and the check keeps to
  scratch files. A test page with 1,083 layers and DS's own plan limit stood in for them.
- **An 80 MB layers file:** 38.1 MB was the largest run.
- **Stable and Dev plugins keeping separate helpers and notes:** the stable plugin is 0.14.0, which
  has neither.
- **Comparisons with the older build** (`9eb31fe`): a paged read against its whole read, and read
  times, also on a library-heavy file.
- **Paged reads:** one finishing in a background tab; a `fields` read while a person drags a
  layer; and a cursor for a page that isn't the current one, with an edit on that page.
- **Design context in parts:** whether cut blocks are named, and the note about the first frame
  when several are selected. Unit tests cover both.
- **Status page:** a call without a `fileKey` while several files are open, in the counts; and a
  stalled job in "Jobs now" (`get_job` did read `stalled`).
- **The stable relay's history file:** port 1994 belongs to the installed relay, so only a dev
  port's file was checked. A unit test covers the stable name, `history.jsonl`.
- **HTML import:** a repeat with the same `requestKey` while an image fails now and then; the
  `skipped` list read through `get_job`; the 38 MB import straight through the leader (it ran through a
  follower); and memory use during it.
- **Small ones:** the size of the PNG made from a WebP, `hasNotes` after a file gets a new key, and
  that another file doesn't show DS's plan limit.
