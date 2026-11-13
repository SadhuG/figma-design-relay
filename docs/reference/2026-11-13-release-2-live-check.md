# Release 0.13.0 live check — 2026-11-13

Overall: **IN PROGRESS.**

- **Passing:** 14 of 21 cases pass or pass with notes.
- **Bugs found and fixed:** the check found four bugs. All were fixed (25d9060, f910cd8, c5f781c, 09f744b, 7203c1d), and B1–B4 were re-verified live at 09f744b.
- **Still to run:** six cases need computer use in Figma (cases 5, 8, 9, 10, 11, 20). They are deferred to the release's shipping pass, at the user's direction: build every phase first, then ship.
- **Not yet live-checked:** 7203c1d (check_layout no longer pauses).

## Candidate and setup

- **Branch:** `feat/relay-daily-friction`.
- **Cases 1–4, 6, 7, 12–19, 21:** run at `056fe70` (code as of `999a4aa`).
- **Fix verification:** `09f744b`.
- **Current head:** `7203c1d`, with plugin build `code.js` SHA-256 `ebdc18a1…a762` and `index.html` `6d2456ed…7b08`.
- **Relay:** the leader on 127.0.0.1:1997 was held by `server/.smoke/hold-leader.mjs` from this worktree. Every call went through `server/.smoke/call.mjs`, which runs as a follower over `/rpc`, so the follower path was exercised for every case.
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

Every call in this record went through `call.mjs` as a follower of the held leader, including:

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
