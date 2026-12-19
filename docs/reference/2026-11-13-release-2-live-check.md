# Release 0.13.0 live check — 2026-11-13

Overall: **PASS**, with the user's three recorded exceptions: Dev Mode, a real view-only file, and two windows of one file. The last build checked live, `55abe66`, is covered in "Shipping pass, part 3".

- **First run (2026-11-13):** see the results table below. Case 5 was partial, and cases 8–11 and 20 were deferred to the shipping pass. Four bugs found then were fixed (25d9060, f910cd8, c5f781c, 09f744b, 7203c1d) and re-verified live.
- **Shipping pass (2026-11-20):** cases 5, 8, 9, 11, 18 and 20 passed. Case 10 can't be reproduced in Figma desktop.
- **Shipping pass, part 2 (2026-12-03):** these checks ran during review rounds 5–14, on three builds after the 0.12.0 merge: `655368a` (routing, keys, duplicates, undo, leader hand-off, screenshots, fonts, old plugin), `70ea4f6` (`check_layout`) and `6287d6b` (`check_layout` and a tall screenshot). Later review rounds changed the build again, so the affected checks were repeated on selected builds, recorded in the sections below, ending with `f455081` on 2026-12-11. Some builds in between were replaced before a live check. All passed.
- **Shipping pass, part 3 (2026-12-18):** the export refusals and `check_layout` changes from review rounds 36–54, at `55abe66`, the last build checked live. All passed.

## Candidate and setup

- **Branch:** `feat/relay-daily-friction`.
- **Cases 1–4, 6, 7, 12–19, 21:** run at `056fe70` (code as of `999a4aa`).
- **Fix verification:** `09f744b`.
- **Head at the end of the first run:** `7203c1d`, with plugin build `code.js` SHA-256 `ebdc18a1…a762` and `index.html` `6d2456ed…7b08`.
- **Relay:** the leader on 127.0.0.1:1997 was held by `server/.smoke/hold-leader.mjs` from this worktree. Every tool call to a Figma file went through `server/.smoke/call.mjs`, which runs as a follower over `/rpc`, so the follower path was exercised for every case.
- **Plugin:** "Figma Design Relay (Dev: daily-friction, port 1997)", launched in each tab by a Codex computer-use agent.
- **Files and keys** (all scratch, confirmed by the user):

  | File     | Editor | Key                       |
  | -------- | ------ | ------------------------- |
  | Screen   | design | `relay-mwf1ytev-b42yncbe` |
  | DS       | design | `relay-mwf1zeud-l5dtj4kq` |
  | Untitled | Slides | `relay-mwf1zzsg-upjrvynq` |
  | Untitled | FigJam | `relay-mwf20mrz-blq891l7` |

- **How this was run:** the first three full runs (Codex) ran out of budget during setup. After that, Codex only launched plugins, and the controller ran each case from the shell.

## Results

| #   | Case                                      | Result                                                 |
| --- | ----------------------------------------- | ------------------------------------------------------ |
| 1   | Agent image size                          | PASS (Claude Code); Codex not measured                 |
| 2   | 1440×9000 frame                           | PASS                                                   |
| 3   | Very tall frame / 40 MP cap               | PASS                                                   |
| 4   | Wide FigJam board                         | PASS                                                   |
| 5   | Key survives relaunch, restart, duplicate | PARTIAL: relaunch PASS; restart and duplicate deferred |
| 6   | Fonts and `list_fonts`                    | PASS                                                   |
| 7   | `check_layout` planted issues and timing  | PASS after fix B1                                      |
| 8   | Plugin-data write and undo                | DEFERRED (needs UI); Dev Mode and view-only BLOCKED    |
| 9   | Quick relaunch                            | DEFERRED                                               |
| 10  | Two windows                               | DEFERRED                                               |
| 11  | Duplicate during a long call              | DEFERRED                                               |
| 12  | Leader hand-off                           | PASS (without a duplicate connected)                   |
| 13  | Code Connect                              | PASS                                                   |
| 14  | Wrong-file guard                          | PASS                                                   |
| 15  | Text overflow                             | PASS                                                   |
| 16  | Library-heavy frame                       | PASS, one debatable finding                            |
| 17  | `deep`                                    | PASS after fix B2                                      |
| 18  | Big page                                  | PASS after fix B4 (and 7203c1d, not yet live-checked)  |
| 19  | Fonts edge cases                          | PASS after fix B3                                      |
| 20  | Older plugin against new server           | DEFERRED                                               |
| 21  | Follower calls                            | PASS (every call above went through a follower)        |

## Case 1: Agent image size

- **Method:** `save_screenshots` wrote a 1000×1000 frame at scale 2 (2,000 px) and scale 3 (3,000 px), and both were read back into Claude Code.
- **Result:** the 3,000 px image is shown downscaled to 1,932 px. A 2,000 px image therefore shows at about 97% size. `DEFAULT_BUDGET.maxSidePx` stays at 2,000.
- **Not done:** Codex's limit was not measured.

## Case 2: Tall frame

- **Setup:** a 1440×9000 frame with 18 labelled bands.
- **Call:** `get_screenshot` gave 5 inline image blocks:
  - "tile 1 of 5" to "tile 4 of 5" at 1440×2000;
  - "tile 5 of 5" at 1440×1000;
  - all at scale 1.
- **Timing:** 4.1 s wall time, through a follower.

## Case 3: Very tall frame and the 40 MP cap

**1440×25000 (36 MP at scale 1):**

- 13 tiles went to the files fallback (`server/figma-screenshots/…-tile-1..13.png`) with one preview, in 7.8 s.
- The last tile shows "Band 50 of 50 at y=24500", so the bottom is not cropped.

**2000×25000 (50 MP at scale 1, so the cap binds):**

- Scale 0.89, export 1788 px wide, 11×2000 + 339 = 22,339 px tall, which is 39.9 MP: within the cap.
- 12 tiles; the last one shows "Band 50 of 50", so nothing is cropped.

## Case 4: Wide FigJam board

- **Setup:** a 20000×2000 frame in FigJam with 40 labelled columns.
- **Result:** 5 inline grid tiles, 2000×1000 at scale 0.5, "tile i of 5", in 2.6 s.

## Case 5: Key survives relaunch, restart and duplicate

**Plugin relaunch: PASS.**

- The plugin was relaunched twice, after each plugin rebuild.
- All four keys were unchanged, and `durable: true`.

**Deferred** (they need computer use):

- Figma restart.
- Duplicate the file.

## Case 6: Fonts and `list_fonts`

**Script:** a 200-text-node script with `fonts: [Inter Regular, Inter Bold]` and no font loading in the script.

- It ran in 2,568 ms (leader-side).

**`list_fonts {family: "inter"}`, timed at the leader:**

- first call: 81 ms;
- second call: 7 ms.

## Case 7: `check_layout` planted issues and timing

**The wireframe:** `R2-planted` in DS.

**First run, at `999a4aa`:** it found:

- overlap;
- fixed-text overflow (71.2 px);
- outside-clip;
- hidden-exported.

**Bug B1** (fixed in `25d9060`, re-verified):

- **What it missed:** the Inter + Arial mixed-font text.
- **Why:** `fontNamesOf` called `getRangeAllFontName`, which does not exist in Figma's API.
- **After the fix:** `mixed-font` is reported.

**Not flagged, by design:**

- An empty frame with a white fill. The rule covers frames with no fill or stroke.
- A 0.01 px wide rectangle. The rule covers zero size only.
- A missing font was not planted, because Figma can't create text in an uninstalled font.

**Timing:**

- In the active tab: 6,060 selected nodes stopped at 5,000 (with `stoppedAt` and a note) in 1,435 ms.

## Case 12: Leader hand-off

- **Steps:** the leader was killed and a new `hold-leader.mjs` started.
- **Result:** all four files reconnected within 5 s with unchanged keys.
- **Not done:** the variant with a duplicate connected is deferred along with case 11.

## Case 13: Code Connect

- **Setup:** a component `R2-Button` and an instance in Screen. The scratch project was a `mkdtemp` folder.
- **Without a key:** `add_code_connect_map` without `figmaFileKey` refused, asking for the key, because the plugin cannot read it.
- **With a key:** with `figmaFileKey` it wrote `src/Button.figma.tsx`.
- **Read back:** `get_design_context` on the instance listed the mapping, "R2-Button → Button".

## Case 14: Wrong-file guard

Four files were connected.

- **An unknown `relay-…` key** was refused: "That file is not open in Figma. Connected files: …".
- **An unknown figma.com-shaped key** got the listing error. With four files the relay never guesses.
- **The name `DS`** was routed to DS, with the name-match notice.

## Case 15: Text overflow

**Not flagged (correct):**

- a 48 px "Ágyp Heading" at 90% line height, in `WIDTH_AND_HEIGHT` and in `HEIGHT`;
- the same at 100% in a fixed 48 px box;
- an italic auto-width text;
- a `TRUNCATE` text that fits.

**Flagged (correct):** the fixed text that really overflows.

**A `TRUNCATE` text longer than its box was not flagged.** Figma truncates it with an ellipsis, so nothing visibly spills.

## Case 16: Library-heavy frame

**Setup:**

- A component with two crossing rectangles and an empty 10×10 frame inside it.
- 30 instances of it.

**Results:**

- The instances produced no findings.
- The main component's crossing rectangles were flagged once as an overlap. This is debatable: icons cross on purpose, but the main component is editable.

## Case 17: `deep`

**Design (DS):**

- A red fill matching the new local variable `brand/red` was flagged, naming the variable.
- A green fill with no match was not flagged.
- White fills matching DS's existing `surface/default` were flagged, which is correct.

**Slides:** no findings, no error.

**FigJam: bug B2** (fixed in `f910cd8`, re-verified):

- **Before:** it crashed with "cannot read property 'getLocalVariablesAsync' of undefined".
- **After the fix:** no crash.

## Case 18: Big page

**Setup:** 200 frames × 100 rectangles (20,200 nodes) on a fresh DS page. Building it took 95 s.

**Before the fix:**

- `check_layout` with no selection, in DS, a background tab, timed out at 180 s.
- 4,040 selected nodes also timed out. So did the same check in FigJam, another background tab.

**Cause: bug B4.**

- **The symptom:** the measured `await setTimeout(0)` took 0–6 ms in the active tab. In a background tab, or with Figma behind another window, 10 such awaits took more than 180 s, because Chromium throttles timers.
- **Why it timed out:** the progress reporter paused on such timers. It also counted each pause as work time, so its batches shrank to 50 nodes.

**After fix `09f744b`:**

- A slow pause now ends pausing, and pause time no longer counts as work.
- DS (background, 5,000 nodes) finished in 32,991 ms, stopping at 5,000 with a note.

**Fix `7203c1d`:** `check_layout` no longer pauses at all. It is not live-verified yet.

## Case 19: Fonts edge cases

- **`inter` (wrong case): bug B3** (fixed in `c5f781c`, re-verified).
  - **Before:** it said "installed but failed to load".
  - **Now:** `inter / Regular: the family is spelled "Inter". Pass {"family":"Inter","style":"Regular"} …`.
- **`Inter / Nope`:** refused, listing all 18 Inter styles.
- **`fontsOptional: true`:** the script ran, and the result carried `fontWarnings`.
- **Unknown family:** "family not installed".

## Case 21: Follower calls

Every tool call to a Figma file in this run went through `call.mjs` as a follower of the held leader, including:

- `get_screenshot` tiles;
- `list_fonts`;
- `check_layout` with `nodeId`;
- `run_script` with `fonts` and `fontsOptional`;
- a refused `relay-…` key;
- Code Connect.

## Deferred cases (need computer use)

Cases 5 (restart, duplicate), 8, 9, 10, 11 and 20 are deferred to the shipping pass, and so is a live check of `7203c1d`.

Two Codex attempts at these stopped early:

- **The budget:** each run's budget ran out after a single plugin launch.
- **A Figma error:** Figma showed "An error occurred while loading the plugin environment" on relaunch, although the plugin still connected (`list_files` showed it).

## Shipping pass, 2026-11-20

Run by the controller from the shell (every tool call to a Figma file through `call.mjs` as a follower); a GPT-6.2-Sol
computer-use agent did the Figma clicks. Scratch files only.

### Setup

- **Candidates:** `e6a6e29` (0.13.0 bump; plugin `code.js` identical to `7203c1d`'s build) for the
  first cases, then `6c53334` (review round 1 fixes, merged with 0.12.0's fixes; `code.js`
  `07cd4325…`, `index.html` `bca867bb…`). `3e2bb7d` (sentence fix) is covered by its unit test.
  `3d122ee` (0.12.0's round 2 routing fixes) is rechecked below once 0.12.0's review settles.
- **Relay:** leader on 127.0.0.1:1997 (`hold-leader.mjs`); for case 20 the same build on 1996.

### Results

| #   | Case                                                                                       | Result                            |
| --- | ------------------------------------------------------------------------------------------ | --------------------------------- |
| 5   | Key survives a Figma restart                                                               | PASS                              |
| 5   | Duplicate (simulated: Starter plan blocks duplicates)                                      | PASS                              |
| 8   | First id write and Ctrl+Z                                                                  | PASS, with a documented limit     |
| 9   | Quick relaunch                                                                             | PASS                              |
| 10  | Two windows of one file                                                                    | NOT REPRODUCIBLE in Figma desktop |
| 11  | Duplicate during a long call                                                               | PASS (simulated)                  |
| 18  | `7203c1d` in a background tab                                                              | PASS                              |
| 20  | Older plugin against the new relay                                                         | PASS                              |
| —   | Review fixes: copy opened alone, nested clip, tall screenshot, `process_image` over `/rpc` | PASS                              |

- **Case 5, restart:** Screen's key `relay-mwf1ytev-b42yncbe`, first written on 2026-11-13,
  was still its key on 2026-11-20, after a Windows reboot (2026-11-17) and a Figma restart
  (2026-11-19 12:45). Figma was not restarted for the test, so the user's open files were left
  alone.
- **Case 5 and 11, duplicate:** Figma refused "Duplicate" (the Starter plan's three-file limit).
  A duplicate is a file carrying the original's stored id, so DS was given Screen's stored id by
  script and relaunched while a 120 s script ran in Screen. DS connected as
  `relay-mwf1ytev-b42yncbe-wx767` (`durable: false`, `keyReason: "duplicate"`), wrote nothing to
  its own id, and the script finished in Screen (120,092 ms; its frame landed in Screen).
- **Copy opened alone (review fix C-1, at `6c53334`):** DS given Screen's id and stored name
  "Screen", as a real copy would carry; both plugins closed; DS launched alone → a new durable key
  `relay-mwo6zw6j-hsvoq6bz`; Screen relaunched afterwards → `relay-mwf1ytev-b42yncbe`.
- **Case 8:** the Slides file's stored id and name were cleared by script and the plugin closed.
  On relaunch the plugin wrote `relay-mwojey6r-0fb51dtu`; Ctrl+Z on the empty canvas right away
  changed nothing visible, but it undid that write: the next launch minted
  `relay-mwojffay-slvg0s2y`, and the old key was refused with the connected files listed. The id
  write is its own undo step and does not touch the design. The agent guide now says this.
  Dev Mode and a view-only file stay untested (no seat, no shared file).
- **Case 9:** the panel closed with its X and was reopened with Ctrl+Alt+P 0.09 s later; it showed
  "Connecting…" at 0.31 s and "Leader · 3 followers" at 0.75 s, under the same key
  `relay-mwojffay-slvg0s2y`.
- **Case 10:** Figma desktop offers "Move to New Window", not a second window of the same file;
  opening Screen from a new window's Recents focuses the existing one. Development plugins don't
  run in the browser. The second-window path is covered by unit tests only.
- **Case 18:** DS in a background tab, its 20,200-node `R2-big` page made current by script:
  `check_layout` stopped at 5,000 nodes in 4.9 s (33 s before `7203c1d`, a 180 s timeout before
  `09f744b`).
- **Case 20:** this build on port 1996 with the 0.12.0 Dev plugin (quick-wins) in Slides:
  `list_files` warned "plugin v0.12.0 but relay server v0.13.0. Rebuild and re-import the plugin
  (or restart the relay)…"; `list_fonts` and `check_layout` answered "Unknown request type: …"
  plus "This file's relay plugin is older than the relay server. Relaunch it in Figma; list_files
  shows its version." (`3e2bb7d` then put a full stop between the two.)
- **Nested clip (review fix I-4):** a 200 px clipping frame holding a 100 px non-clipping frame
  whose rectangle spills out: one `outside-clip` finding, "30 px of the layer is cut off by
  \"SHIP-R2-clip-outer\"". Fixture removed.
- **Tall screenshot:** the 1440×9000 frame → 5 tiles of 82–159 KB, each labelled "tile n of 5".
- **`process_image` over `/rpc`:** HTTP 400, "process_image runs in the MCP server process, not in
  Figma… Call process_image over MCP stdio".

## Shipping pass, part 2: after merging 0.12.0, during review rounds 5–35, 2026-12-03 to 2026-12-11

### Setup

- **Leader:** `hold-leader.mjs` on 127.0.0.1:1997. For the old-plugin case, the same build also ran on 1996.
- **Plugin launches:** the Dev plugin "Figma Design Relay (Dev: daily-friction, port 1997)" was launched in the scratch files by a GPT-6.2-Sol computer-use agent, in DS once by the user, and later by the controller, as each section says.
- **Calls:** every tool call to a Figma file went through a follower. `process_image` runs in the server and never reaches Figma; its burst tests used one MCP client. A direct HTTP request was used where a section says so.
- **Files:** scratch files only.
- **Base:** `origin/dev` at `c9b8b7f` (0.12.0).

### At `655368a`

Plugin `code.js` SHA-256 `d39235cc…`.

| Case                                                                                                                                                                                                                                                                                                      | Result |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `list_files`: DS `relay-mwo6zw6j-hsvoq6bz`, `pluginVersion: "0.13.0"`, `durable: true`, "Relay server v0.13.0"                                                                                                                                                                                            | PASS   |
| `run_script` with `fonts: [Inter Regular]` runs; one with a missing style is refused before running ("The script did not run: 1 font(s) failed to load", listing Inter's styles)                                                                                                                          | PASS   |
| The dashboard's activity lists both as `run_script`, not `run_script_fonts`                                                                                                                                                                                                                               | PASS   |
| 1440×9000 frame → 5 tiles, each labelled "tile n of 5"                                                                                                                                                                                                                                                    | PASS   |
| 200×40000 frame → scale 0.82 (32,767 px tall), 17 tiles saved as files with one preview                                                                                                                                                                                                                   | PASS   |
| `check_layout` on a selected 40×10 spacer inside a horizontal auto-layout frame (by selection and by id): no findings                                                                                                                                                                                     | PASS   |
| `get_design_context` (CSS, `assetDir`) through a follower                                                                                                                                                                                                                                                 | PASS   |
| `save_screenshots` with DS's key wrote both PNGs; with an unknown `relay-…` key, nothing was exported                                                                                                                                                                                                     | PASS   |
| Old plugin: the 0.12.0 Dev plugin in the Slides "Untitled", on this build at 1996. `list_files` warns "plugin v0.12.0 but relay server v0.13.0"; `run_script` with `fonts` answers "Unknown request type: run_script_fonts. This file's relay plugin is older than the relay server…" and creates nothing | PASS   |
| **First id write and Ctrl+Z, design file (Screen) and FigJam (Untitled)**                                                                                                                                                                                                                                 | PASS   |
| **Renamed copy:** Screen given DS's stored id and name "DS" → minted its own durable key `relay-mx6wzysk-q1cunffn`, never DS's                                                                                                                                                                            | PASS   |
| **Same-name copy:** Screen given DS's id and its own name → `relay-mwo6zw6j-hsvoq6bz-wfrqj`, `durable: false`, `keyReason: "duplicate"`                                                                                                                                                                   | PASS   |
| **DS closed, copy still open:** a read with DS's key is refused, not routed to the copy; an edit is refused; the copy's own key reads; the name "DS" matches nothing                                                                                                                                      | PASS   |
| **DS relaunched with the copy open:** DS reconnects as `relay-mwo6zw6j-hsvoq6bz`, and reads with that key work                                                                                                                                                                                            | PASS   |
| **Leader hand-off:** stopping the 1997 leader and starting a new one                                                                                                                                                                                                                                      | PASS   |

Notes on the bold cases:

- **First id write and Ctrl+Z:**
  - **Setup:** Screen's stored id was cleared by script and the plugin relaunched, which wrote `relay-mx6ww87q-iocfks2v`. FigJam's launch had just minted `relay-mx6wt1rg-180hcj93` (its store was a legacy id-only store).
  - **Undo:** one Ctrl+Z on each canvas undid that id write. Screen's store went back to empty, and FigJam's back to its 2026-11-13 id. Nothing visible changed.
  - **After relaunch:** each file minted a new key (`relay-mx6wyelu-kbga20yt`, `relay-mx6wy2em-2z8kmx6z`). The undone keys were refused, with "disconnected, so this call was not sent to another file" and the connected files listed, even though a same-named file was open.
- **Leader hand-off:**
  - All three files reconnected under the same keys, including the `-w` copy.
  - Edits to DS and to the copy succeeded.
  - An edit with an unknown `-w` key (a made-up suffix, `-wzzzz`) was refused with the reads-only explanation, and a read with it answered "That file is not open in Figma".
- **Cleanup:** Screen's identity was restored to `relay-mwf1ytev-b42yncbe` / "Screen".

### At `70ea4f6`

Plugin `code.js` `1ef6148b…`. Plugin launched in DS by the user.

`check_layout` with `deep` on a fixture frame:

| Fixture                                                                                  | Result                                                                          |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| A solid #00FF00 fill                                                                     | Offered the paint style "green 100": "has exactly this layer's fills; apply it" |
| A 10% green fill                                                                         | Offered "green 10" ("#00FF00 at 10%")                                           |
| A Multiply fill                                                                          | "similar colour but not the same paint… none is recommended"                    |
| A 99.6% fill                                                                             | "similar colour but not the same paint… none is recommended"                    |
| The frame's white fill                                                                   | Offered the file's variable "surface/default", which resolves to the same paint |
| A child overlapping the corner of a 45°-rotated clip's bounding box, outside the diamond | "entirely outside \"rotated clip\""                                             |
| A centred child                                                                          | No finding                                                                      |

The Dark-mode variable case can't be built live: the Starter plan allows one mode per collection. Unit tests cover it. Fixtures and styles were removed.

### At `6287d6b`

Plugin `code.js` `e4211922…`, `index.html` `bca867bb…`.

- **Setup:** the plugin was launched in DS by the controller's own clicks, after the user said "take over and do the live checks". The GPT computer-use agent now asks for the user's confirmation directly.
- **`list_files`:** 0.13.0. PASS.
- **`check_layout` with `deep`:**
  - A single plain #00FF00 fill → "The paint style \"r2-live/green\" has exactly this fill; apply it." PASS.
  - A two-paint stack and a 99.9% fill → "hard-coded … none is recommended: only a single opaque, unblended, unbound fill gets a recommendation". PASS.
  - A horizontal line crossing a 100×100 clip → "100 px of the layer is cut off". PASS.
  - A diagonal line beside the clip, (-30, 90)→(10, 130) → "entirely outside". PASS.
  - A vertical line crossing a 45°-rotated clip → "120 px … cut off". PASS.
- **`get_screenshot` of a 1440×9000 frame:** five tiles, "tile n of 5". PASS.
- **Cleanup:** fixtures and the test style were removed.

### At `1f87af9` (after CodeRabbit's review of PR #36), 2026-12-03

Plugin `code.js` `82c48bde…`. Leader restarted. The controller relaunched the Dev plugin in DS (Plugins → Development). Every tool call to a Figma file went through a follower; the `process_image` burst ran in the server through one MCP client.

| Case                                                                                                                                                                                                                                      | Result |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `check_layout` with `maxFindings: 1` on three overlapping siblings (A at x 40, B at 60, C at 20) keeps the first pair in layer order (B overlaps A); `total: 3`                                                                           | PASS   |
| A 45°-rotated square whose bounding box overlaps a clip's corner but whose shape doesn't → "entirely outside \"clip\""                                                                                                                    | PASS   |
| `run_script` with a missing font, `fontsOptional: true`, and a script that throws → "Error: r2-live boom" plus "1 font(s) did not load before the script ran (fontsOptional)" and Inter's styles                                          | PASS   |
| `get_screenshot` of a 200×40000 frame → files fallback; the preview line reads "Tile 1 of 17 of 62:124 \"r2-live huge\" follows as a preview"                                                                                             | PASS   |
| Pinned `save_screenshots` of two nodes with DS's key, through a follower → `succeeded: 2`                                                                                                                                                 | PASS   |
| `process_image`: four concurrent 6000×6000 → ~1500 px resizes through one MCP client. Three ran; the fourth got "The relay is busy with 3 other images. Try again in a moment, once they finish."; a fifth call after the burst succeeded | PASS   |

Fixtures and outputs were removed.

### At `151fda0` (after review round 17), 2026-12-03

Plugin `code.js` `8a0f241a…`. The leader was restarted, and the controller relaunched the Dev plugin in DS while the old instance was still open.

| Case                                                                                                                                                                                                                                                                                                                                                      | Result |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Relaunch with the previous instance open: DS stays on its durable key `relay-mwo6zw6j-hsvoq6bz`                                                                                                                                                                                                                                                           | PASS   |
| An ordinary tool error (`get_node` 999:999) reads "Node not found: 999:999", unchanged                                                                                                                                                                                                                                                                    | PASS   |
| `check_layout` on 1,500 overlapping siblings placed opposite the x scan, with `maxFindings: 5`: the first pairs in layer order (r1/r0, r2/r0, r2/r1, …), `total: 78069`, whole call ≈1.5 s through a follower                                                                                                                                             | PASS   |
| While three 6000×6000 `process_image` resizes run through one MCP client, `get_screenshot` answers "The relay is busy with 3 other images…", and `get_design_context` returns its tree with "Screenshot left out: the relay is busy with other images." and no image. After the burst a screenshot returns its image                                      | PASS   |
| Older plugin: the 0.12.0 Dev plugin in the Slides "Untitled", on this build at 1996. `run_script` with `fonts` and `check_layout` get "Unknown request type: … This file's relay plugin is older than the relay server…". A `run_script` that throws the string "Unknown request type: run_script" gets no advice, and an ordinary error gets none either | PASS   |

Fixtures were removed, and the Slides plugin was closed.

### At `a7f3db9` (after review rounds 18–20), 2026-12-04

Plugin `code.js` `8a0f241a…`, `index.html` `8051577c…`. The plugin now sends its durable key as `relayKey`, and the panel waits for `relay-status`. The leader was restarted. Figma was reopened, and the controller launched the Dev plugins through Plugins → Development.

| Case                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Result |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Launch in DS: listed as `relay-mwo6zw6j-hsvoq6bz`, `durable: true` (filed under `relayKey`); the panel showed "Live on port 1997" within about a second                                                                                                                                                                                                                                                                                                     | PASS   |
| Relaunch in DS with the previous instance open: the same durable key; the leader log shows disconnect then connect, with no re-key                                                                                                                                                                                                                                                                                                                          | PASS   |
| Same-name copy (Screen given DS's stored id, under its own name): about 1 s after launch the panel read **"Connecting…"**; after the 2 s hold it re-keyed to `relay-mwo6zw6j-hsvoq6bz-wkicb` (`durable: false`, `keyReason: "duplicate"`) and showed Live. Leader log: "Duplicate file key, asking the newcomer to re-key". Screen's identity was then restored                                                                                             | PASS   |
| 0.12.0 Dev plugin (quick-wins) in the Slides "Untitled", on this build at 1996: listed as `unsaved-mx8ssqvu-ejfn30bd`, with the version warning. A read works. `search_design_system` with its `fileKey` searches it (`files.searched` lists it; without a key the deck is skipped as a Slides file, by design). A two-item `save_screenshots` batch succeeds for both, so the follow-up export reached the same file through the leader's connection token | PASS   |

### At `f44941a` (after review rounds 22–24), 2026-12-05

Server only: the duplicate-key hold now settles every path at its original 2 s deadline. The plugin build is unchanged (`code.js` `8a0f241a…`, `index.html` `8051577c…`). The leader on 1997 was restarted on this build. The user said "take over for live check", and the controller did the clicks. Every call went through a follower.

| Case                                                                                                                                                                                                                                                                                                        | Result |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| The open DS plugin reconnects to the restarted leader on its own: `relay-mwo6zw6j-hsvoq6bz`, `durable: true`, panel "Live on port 1997"                                                                                                                                                                     | PASS   |
| Relaunch in DS with the previous instance open: leader log shows disconnect then connect, same durable key, no re-key                                                                                                                                                                                       | PASS   |
| Same-name copy (Screen given DS's stored id): about 1 s after launch the panel read "Connecting…"; it then re-keyed to `relay-mwo6zw6j-hsvoq6bz-wwytv` (`durable: false`, `keyReason: "duplicate"`) and connected. Leader log: "Duplicate file key, asking the newcomer to re-key". DS kept its durable key | PASS   |
| Each key reaches its own file: `figma.root.name` is "DS" for the durable key and "Screen" for the re-keyed one                                                                                                                                                                                              | PASS   |

Screen's identity was restored to `relay-mwf1ytev-b42yncbe` / "Screen", and its plugin was closed.

### At `efb5aa1` (after review round 25), 2026-12-05

Server only: overdue holds now settle before any event that changes a key's owner. The plugin build is byte-identical (`code.js` `8a0f241a…`, `index.html` `8051577c…`), but the rebuild closed the open Dev plugin, so the controller relaunched it. The leader on 1997 was restarted on this build. The clicks were made after 5 minutes of user inactivity, and every call went through a follower.

| Case                                                                                                                                                                                                                                                                               | Result |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Launch in DS: `relay-mwo6zw6j-hsvoq6bz`, `durable: true`                                                                                                                                                                                                                           | PASS   |
| Relaunch in DS with the previous instance open: disconnect then connect, same durable key, no re-key                                                                                                                                                                               | PASS   |
| Same-name copy (Screen given DS's stored id): the panel read "Connecting…" about 1 s after launch, then re-keyed to `relay-mwo6zw6j-hsvoq6bz-w54ys` (`durable: false`, `keyReason: "duplicate"`). Leader log: "Duplicate file key, asking the newcomer to re-key". DS kept its key | PASS   |
| Each key reaches its own file ("DS" and "Screen")                                                                                                                                                                                                                                  | PASS   |

Screen's identity was restored to `relay-mwf1ytev-b42yncbe` / "Screen", and its plugin was closed.

### At `f455081` (after review round 35), 2026-12-11

The duplicate-key hold is gone: the leader now accepts, replaces or re-keys a connection the moment it arrives. Plugin `code.js` `dda865bb…`, `index.html` `f3beee61…`. The leader on 1997 was restarted on this build, the controller did the clicks while the user was away, and every call went through a follower.

| Case                                                                                                                                                                                                                                                                                                                         | Result |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| DS after a week closed: the same durable key `relay-mwo6zw6j-hsvoq6bz` (at `5b43b3e`)                                                                                                                                                                                                                                        | PASS   |
| Relaunch in DS with the previous instance open, five times at `5b43b3e` and again at `f455081`: the leader log always shows disconnect then connect, same durable key, no re-key                                                                                                                                             | PASS   |
| Same-name copy, simulated with DS already connected (Screen given DS's stored id, under its own name): re-keyed at once to `relay-mwo6zw6j-hsvoq6bz-w1zhj` (`durable: false`, `keyReason: "duplicate"`), the panel showed it connected, and DS kept its key. Leader log: "Duplicate file key, asking the newcomer to re-key" | PASS   |
| Each key reaches its own file: `figma.root.name` is "DS" for the durable key and "Screen" for the re-keyed one                                                                                                                                                                                                               | PASS   |
| DS's plugin closed while the copy stayed connected: an edit and a read with DS's key are both refused and name DS as disconnected; neither reaches the copy                                                                                                                                                                  | PASS   |
| `check_layout` on turned layers: two separated rotated bars are not reported, a crossing pair and an upright overlap are (`total: 2`)                                                                                                                                                                                        | PASS   |
| `check_layout` on 700 turned bars in one frame: answers in 5.9 s, with the note that shape checks ran out                                                                                                                                                                                                                    | PASS   |
| `get_screenshot` as SVG, PDF and PNG                                                                                                                                                                                                                                                                                         | PASS   |
| `get_screenshot` of five noise frames (85 MB together): refused with "These 5 frames export to 85 MB together, too large to send at once…", and the plugin stayed connected                                                                                                                                                  | PASS   |

The temporary layers in DS were deleted. Screen's identity was restored to `relay-mwf1ytev-b42yncbe` / "Screen", and a relaunch connected under that key.

## Shipping pass, part 3: after review round 54, 2026-12-18

### At `55abe66` (after review round 54), 2026-12-18

This build changes the plugin's export refusals and `check_layout`, after CodeRabbit's comments and review rounds 36–54. A refusal for one layer now names it by id and suits its advice to the layer: a layer with child layers is told to export a child layer, and a layer with none is told to change the scale or format. A refusal for several layers together gives their count. The reply's own size is measured against the socket's limit too. `check_layout` measures turned shapes from their first corner, so the result is the same far out on the canvas. Its note on frames with too many turned layers now says to confirm such an overlap in a screenshot. The server change since `f455081` is in tests only.

- **Build:** plugin `code.js` `998b4982…`, `index.html` `f3beee61…`.
- **Leader:** 127.0.0.1:1997, restarted on this build.
- **Plugin launch:** the user said "take over", so the controller opened DS from the starred project and launched the Dev plugin (daily-friction, port 1997). It connected under DS's durable key `relay-mwo6zw6j-hsvoq6bz`.
- **Calls:** every call below went through a follower.
- **Fixtures:** temporary layers on a new page, "R2-live-1218":
  - noise rectangles of 3000×3000 built from a hand-made noise PNG;
  - `svg-leaf`, one rectangle carrying three different noise images;
  - `svg-parent`, a frame with three children, one image each;
  - two 14000×14000 layers: a plain rectangle, and a frame with one child;
  - turned bars at (65000, 65000).

| Case                                                                                                                                                                                                                                                   | Result |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| `get_screenshot` SVG of `svg-leaf` (108 MB): "Layer 70:808 is 108 MB, too large to send. It has no child layers to export instead: export it as PNG or JPG at a smaller scale."                                                                        | PASS   |
| `get_screenshot` SVG of `svg-parent` (108 MB): "Layer 70:809 is 108 MB, too large to send. Export a child layer."                                                                                                                                      | PASS   |
| Both together: the first is named alone, "Layer 70:808 is 108 MB on its own, too large to send. It has no child layers to export instead: …"                                                                                                           | PASS   |
| Following that advice: `svg-leaf` as PNG comes back as one fitted image (631×631)                                                                                                                                                                      | PASS   |
| Four noise layers, `raw: true` at scale 2 (two plain noise layers of about 25 MB each and two half-transparent ones, just over 75 MB in all): "These 4 layers export to 75 MB together, too large to send at once. Screenshot them in separate calls." | PASS   |
| Tiled screenshot of the plain 14000×14000 rectangle at scale 2: "… Even at half size it is over 40 million pixels, too large to cut into tiles. Pass a scale under 0.5 instead."                                                                       | PASS   |
| Following that advice at scale 0.4: nine tiles of up to 2,000 px a side, saved as files                                                                                                                                                                | PASS   |
| The 14000×14000 frame with a child, at scale 2: "… too large to cut into tiles. Screenshot a child layer instead, or pass a scale under 0.5."                                                                                                          | PASS   |
| `check_layout` at (65000, 65000): two parallel turned bars whose bounding boxes overlap are not reported, a crossing pair (300×100 at ±45°) is, and a bar crossing the frame's clipped edge is reported as cut off (`total: 2` overlap + clip)         | PASS   |
| `check_layout` on 1,000 turned bars stacked at one point: answers in 7.6 s, follower start included, with the note "… so confirm it in a screenshot."                                                                                                  | PASS   |
| The plugin stayed connected through every refusal                                                                                                                                                                                                      | PASS   |

Not triggered by these fixtures, so covered by unit tests only:

- **A full-size PNG over 75 MB:** Figma resamples an image fill when it scales the export, so even a noise layer at scale 4 (12000×12000) exported only 28 MB.
- **The tiled export's 60 MB refusal:** the tile plan keeps the scale at 0.5 or less for layers this large.
- **The reply-size limit** (100 MiB less 1 MB): no export's reply came near it.

Two cases were set up again during the run, both fixture mistakes, not product faults. A thin X of two 300×20 bars shares about 7% of a bar, under the 10% threshold, so it is not an overlap. And 700 bars on a grid stayed within the shape-check budget, so no note was due.

The temporary page was deleted, which leaves DS with "Page 1" and "R2-big". The nine tile files the scale-0.4 call saved in the worktree were deleted too.

### Exceptions (unchanged)

The user's earlier exceptions stand: Dev Mode (no seat), a real view-only file (none shared), and two windows of one file (Figma desktop focuses the existing window). Unit tests cover all three.
