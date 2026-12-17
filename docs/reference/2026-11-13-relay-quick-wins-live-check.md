# Relay quick-wins live check — 2026-11-13

Overall: Every case passed, except Case 9, which has a user exception.

## Candidate and setup

- Branch: `feat/relay-quick-wins`; actual candidate `13eed11650318d55d7a548bc90446b017f839a93` (the brief named an older head).
- Both candidate builds succeeded: server `bun run build`, plugin `bun run build`.
- SHA-256 code.js: `694e00bd4c2b080d995f34fcc45ea4eb9ec0c461d68e1dc6682d1627cc426f65`.
- SHA-256 index.html: `a6045444bf921cebf5ed57e12f68c04ac25becd68eed41636861d251244f14cb`.
- Stable relay: port 1994. Candidate: port 1996, held by `hold-leader.mjs`, final leader PID 34208. MCP clients spawned `server/dist/index.js` and joined as followers; the initialize leader test ran with the holder stopped.
- Files confirmed via live list_files and UI: Screen and DS are design (`figma`); first Untitled is Slides; second Untitled is FigJam. All started with the stable plugin. Dev was launched in all four during testing.
- Candidate reports version 0.11.1, prior to the release bump; build is `dev:quick-wins:1996`.

## Blocker recovery

Figma initially was minimised. Restored it and selected Screen. No environment-error message remained: the stable plugin was connected. Candidate manifest was absent from localFileExtensions. Used Ctrl+/ and clicked Import plugin from manifest. The file picker focus metadata was stale (Search Box despite a visible filename caret); initial set_value failed with `element 1669 is not available in cached app state for Figma.exe`. Dismissed the picker and retried. Clicked filename, confirmed its visible caret, entered the exact candidate plugin/dist/manifest.json, verified the path, and pressed Enter. Clicked the new quick-wins Development entry. It connected immediately, so error retry, DS fallback and tab reload were unnecessary. Nothing was typed onto the canvas.

## Case 0 — PASS: stable undo baseline

Three separate stable run_script calls created frames named LIVE012-before-1/2/3, IDs 37:6, 37:7, 37:8, in Screen. Each used `const n=figma.createFrame(); n.name=...; return n.id`. After clicking empty canvas and one Ctrl+Z, a probe filtering currentPage.children by the LIVE012 prefix returned `[]`: **3 frames removed**. No cleanup remained.

## Case 1 — PASS: instructions on connect

A temporary Node SDK client performed MCP initialize against the built candidate server. Compared Client.getInstructions() with the RELAY_INSTRUCTIONS template literal in server/src/instructions.ts (normalising source CRLF). Both leader and follower returned exact equality, **1456 characters**. Holder was stopped for leader, then restarted. Early comparison attempts extracted the comment's backtick text; corrected the extraction before recording results.

## Case 2 — PASS: 300-text restyle

One script loaded Inter Regular and Bold once via Promise.all and created 300 text nodes alternating the fonts. Creation: **1187 ms**. Second script collected the nodes, loaded the two fonts once via Promise.all, then synchronously changed font to Inter Bold, size to 18 and solid fill to RGB 0.2/0.4/0.8. Restyle: **898 ms**, count 300, IDs 37:9 through 37:308. Both calls returned IDs. Removed every text node afterward.

## Case 3 — PASS: five error hints

Each triggered error returned isError true, its original Figma message, and exactly one Next step line:

- `const n=figma.createText();try{n.paddingTop=1}finally{n.remove()}`: `TypeError: object is not extensible`; hint says check node.type, text has no padding.
- A fresh text with `fontName={family:'Roboto',style:'Black'}`: `Cannot use unloaded font "Roboto Black"`; hint names Roboto Black and batching fonts with Promise.all. Setting characters with default Inter after case 2 did not trigger an error because the font was already loaded; switched to the unloaded font.
- Node-generated 4097×8 PNG, supplied to create_image as a data URI: `in createImage: Image is too large`; hint says 4096 px per side. Local TEMP paths first hit the expected workspace path boundary, so the same PNG bytes were sent as data URI.
- Temporary variable collection, loop adding modes: `Error: in addMode: Limited to 1 modes only`; hint correctly echoes **1 modes per collection**. Collection removed in finally.
- `figma.getNodeById('0:1')`: `Cannot call with documentAccess: dynamic-page. Use figma.getNodeByIdAsync instead.`; hint says use Async.

All temporary text nodes and collections were removed even on error.

## Case 4 — FAIL: undo across editors

Three separate scripts each created a frame named LIVE012-after-1/2/3. After each UI undo, a run_script enumerated matching nodes; every remaining test node was removed at the end.

- Design: IDs 37:312–314. First Ctrl+Z left 1 and 2; second left only 1. A separate script created LIVE012-throw and threw `Error: LIVE012 intentional`; one Ctrl+Z removed that frame, confirmed by a probe returning no matching nodes. PASS.
- FigJam: IDs 45:2–4. First Ctrl+Z left 1 and 2; second left only 1. PASS.
- Slides: IDs 47:2–4. Clicked blank slide area, then Ctrl+Z; probe still returned all three. Second Ctrl+Z left 1 and 2. Expected 2 then 1 remaining. FAIL, with a possible UI focus/selection contribution; this observation does not establish a code root cause. Cleaned all matching nodes.

## Case 5 — PASS: follower file lookup

With only Screen on candidate port, get_selection with `fileKey: made-up-live012` succeeded with notice naming Screen and its unsaved key. `fileKey: sCrEeN` did likewise. get_node with that made-up file key and nodeId `999999:999999` returned `Node not found: 999999:999999` plus the same notice. After launching Dev in DS, the same unknown-key get_selection returned isError true and listed both Screen and DS keys with `Call list_files and pass one of these fileKeys.` No file was guessed.

## Case 6 — PASS: versions

Candidate list_files returned Screen (and subsequently DS, Slides) with `pluginVersion: 0.11.1`, `build: dev:quick-wins:1996`, plus separate text `Relay server v0.11.1`. Stable relay on 1994 returned the stable FigJam file with only fileKey, fileName and editorType; no version/build fields or server-version text. Stable files did not leak into the candidate relay.

## Case 7 — PASS: normal image upload

Node-generated 8×8 PNG, create_image via data URI: nodeId `37:317`, name LIVE012-image-8, width/height 8, imageHash `355b4f6c27cbd3d5a46409982be856f69c4637db`. Result had **no retries field**. Removed the image node. No transient Unable to establish connection blip occurred; retry recovery could not be forced.

## Case 8 — PASS: background timing measured

The same 60-second wall-clock loop created and immediately removed a frame, then awaited 100 ms. Focused: **60079 ms**, 570 iterations. Minimized: **92540 ms**, 59 iterations, ratio **1.5403**. An initial 60063 ms/567-iteration trial was discarded because Notepad was launched briefly during it. Behind empty Notepad: **60028 ms**, 567 iterations. Created an empty Notepad tab for the trial and closed only that tab afterward. The >25% slowdown triggers the brief's requested follow-up advice in RELAY_INSTRUCTIONS and connected-state panel help; no code or guide changes made by this tester.

## Case 9 — BLOCKED: paid Dev Mode seat unavailable

Exception granted by the user on 2026-11-13: untested live (no Dev Mode seat); the refusal is covered by unit tests (`plugin/src/main/capabilities.guard.test.ts`, `plugin/src/main/dispatcher.test.ts` capability tests).

Clicked Dev Mode in Screen. Figma displayed **Upgrade to work in Dev Mode**, with Upgrade to Professional and Back to Design Mode. Returned to Design without changing the account. Entering this mode closed the running plugin, so no editing call could be tested there.

## Finish

Stopped the held candidate leader. Relaunched stable Figma Design Relay in all four scratch files; stable list_files confirmed Screen/DS design, Untitled Slides and Untitled FigJam connected on 1994. Left the candidate Development import installed. Removed all created layers and the temporary variable collection. Closed the empty timing tab in Notepad without editing its restored existing tabs. No source/config changes or push. Screenshots were inspected in computer-use tool output; none were persisted as repository assets.

## Case 4 follow-up: Slides undo investigation

Investigated 2026-11-13 on candidate `4d6f24382233b95326af444941675a5b534f355b`, branch `feat/relay-quick-wins`. Only the first Untitled (Slides) tab was used; current slide `1:42`. Stable v0.11.1 on port 1994 was running initially and was restored at the end. Dev quick-wins used port 1996 with held leader PID 30840; leader stopped at completion. No source code changed. Existing plugin build was used without rebuilding it, to avoid disrupting plugins in other tabs. Server build was invoked.

Each creation was a separate run_script: `const f=figma.createFrame(); f.name='UNDO-<trial>-<n>'; (await figma.getNodeByIdAsync('1:42')).appendChild(f); return f.id;`. After each shortcut, a separate run_script listed names matching that trial. Screenshots were captured in the computer-use tool transcript before clicks and after keystroke bursts, including immediately after C's grey-area click. No screenshot assets were added to the repository.

| Trial                            | After first Ctrl+Z | After second Ctrl+Z | Observation                                                                                                                               |
| -------------------------------- | ------------------ | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| A: title bar, no canvas click    | 3                  | 3                   | A-1, A-2, A-3 remained both times.                                                                                                        |
| B: Escape twice                  | 3                  | 3                   | B-1, B-2, B-3 remained both times.                                                                                                        |
| C: blank grey area outside slide | 3                  | 2                   | First retained C-1 through C-3; second retained C-1 and C-2. Screenshot showed no visible selection change; plugin still reported 1 node. |
| D: stable, title bar             | 3                  | 3                   | D-1, D-2, D-3 remained both times.                                                                                                        |
| E: one frame, wait 2 seconds     | 0                  | Not performed       | E-1 disappeared on the first undo. Run before switching to stable for D.                                                                  |

Creation IDs: A `48:5` through `48:7`; B `48:8` through `48:10`; C `48:11` through `48:13`; E `48:14`; D `48:15` through `48:17`. All successful creation and listing calls returned isError false. Cleanup ran after every trial. Final stable probe found no remaining UNDO-* nodes.

Focus limitation: the accessibility focus reported Figma's outer shell document (`file:///.../shell.html`, RootWebArea), including after title-bar clicks, Escape, and the grey-area click. Thus title-bar foregrounding did not establish verified canvas keyboard focus. Quick actions initially also failed to open from that focus, then opened after a workspace click. This is evidence for a focus/test artifact, but does not prove where each ignored shortcut was consumed. No accidental document content was inserted.

D harness deviation: stable probe.mjs refused all three initial calls because four files were connected; none created content. Its interface cannot supply fileKey. Used the stable checkout's generic `.smoke/call.mjs run_script` harness instead, via a temporary Node wrapper passing `fileKey: unsaved-mwesc3cg-zclbafyg`. list_files identified that exact key as Slides, avoiding other tabs. All D calls used port 1994.

**Conclusion: INCONCLUSIVE, with evidence favoring a focus/test artifact.** C reproduced the original 3 then 2 pattern, while A and B ignored both shortcuts and stable D did the same. E removed its single frame immediately after the wait. These observations do not establish a universal extra undo step in Slides, nor demonstrate that two editing scripts merge. The click-created-undo-entry hypothesis is unproven. A follow-up with independently verified canvas keyboard focus is needed before declaring a real Slides grouping difference.

## Recheck after aa7b2a9 and menu-driven undo

Candidate HEAD: a68eb126830cf9b7a5725216c9483f97e64dd8c5, branch feat/relay-quick-wins (includes aa7b2a9). Server and plugin bun run build both succeeded.

- SHA-256 plugin/dist/code.js: 694e00bd4c2b080d995f34fcc45ea4eb9ec0c461d68e1dc6682d1627cc426f65.
- SHA-256 plugin/dist/index.html: c6936542ee469bc46894ccfe98f8f9789c1574a1c8384aa18aa3a3a50de48a47.
- Held leader: node server/.smoke/hold-leader.mjs, PID 9324, 127.0.0.1:1996. Dev plugin relaunched through Quick actions separately in Slides and Screen after rebuilding. Stable initially ran in both. Only these two scratch tabs were touched.

### 1. Case 1 recheck ? PASS

TEMP/relay-live.mjs used the MCP SDK Client over stdio against the built worktree server. getInstructions() compared with the RELAY_INSTRUCTIONS template literal, normalizing source CRLF. Before holding the leader: equal true, length 1628 (leader). With holder running: equal true, length 1628 (follower). Includes the line advising keeping Figma restored, not minimised. Holder subsequently stopped at finish.

### 2. Panel advice ? FAIL (visual expectation)

Resolved by removing the panel tip; the advice now goes to agents only (user decision 2026-11-13).

Screen Dev plugin connected on 1996. Positioned the pointer on the connected status chip by clicking the non-action chip and leaving the pointer there. Screenshots captured before the click and afterward in the tool transcript. No visible tooltip appeared in the captures. Accessibility reported the chip description: ?ws://localhost:1996/ws Keep Figma open (not minimised) during long scripts. They run about 1.5? slower minimised.? This matches current LONG_SCRIPT_ADVICE source, but the literal ?keep Figma restored? wording is absent from the panel. Advice metadata is present; visible hover presentation was not established. No screenshot files were persisted; screenshots remain in the test tool transcript.

### 3. Case 4 menu-driven undo ? PASS

Every undo used mouse clicks on main menu ? Edit ? Undo, never Ctrl+Z. Screenshots were taken before each click; the expanded menu path was captured in the transcript for both editors. Separate run_script calls created each frame and returned its id. Separate read-only scripts listed matching frame names after each undo.

| Trial                      | Created IDs               | Remaining after each menu Undo                     | Result |
| -------------------------- | ------------------------- | -------------------------------------------------- | ------ |
| F, first Untitled / Slides | 48:18, 48:19, 48:20       | UNDO-F-1 and UNDO-F-2 (2); UNDO-F-1 (1); empty (0) | PASS   |
| G, Slides, one call        | 48:21                     | empty (0)                                          | PASS   |
| H, Screen design control   | 39:2081, 39:2082, 39:2083 | UNDO-H-1 and UNDO-H-2 (2); UNDO-H-1 (1); empty (0) | PASS   |

Slides creations explicitly appended each new frame to current slide 1:42. Screen creations used the current page. All creation and listing calls succeeded without MCP errors. F was empty before G began; G ended with a page-wide UNDO-* listing returning empty; H ended empty. No cleanup deletions were required.

Conclusion: Slides provides one undo step per tested run_script call when Undo is invoked through the menu. The earlier ignored/delayed keyboard shortcuts do not reproduce through this route; these results support the prior focus/test-artifact explanation without proving where the shortcuts were consumed.

Finish: restored stable Figma Design Relay via Quick actions in Slides and Screen. Stable list_files on 1994 confirmed all four scratch files connected (Screen and DS: figma, first Untitled: slides, second Untitled: figjam). Stopped held leader PID 9324. No source/config edits, no Figma restart or close, no other tabs touched, no accidental document content, and no detected user-input interference. Only this record is committed; no push.

## Ship recheck at 2bcd058 (0.12.0), 2026-11-20

- **Candidate:** `feat/relay-quick-wins` at `2bcd058` (version bump, docs, and `ec2972e`'s panel
  change since the last recheck). Plugin build `code.js` SHA-256 `694e00bd…` (identical to the
  checked `13eed11` build), `index.html` `62f782a3…` (the panel without the long-script tip).
- **Setup:** leader on 127.0.0.1:1996 held by `hold-leader.mjs`; "Figma Design Relay (Dev:
  quick-wins, port 1996)" launched in the scratch file Screen by a GPT-6.2-Sol computer-use agent;
  calls through `call.mjs` / `probe.mjs` as followers.
- **Panel:** opened first time, no environment error. It reads File `Screen`, Selection `Nothing
selected`, Relay `ws://localhost:1996`, Theme `Dark · Figma`, chip `Live on port 1996`, badge
  `Dev: quick-wins`, and no long-script tip. PASS.
- **`list_files`:** `pluginVersion: "0.12.0"`, `build: "dev:quick-wins:1996"`, and a second block
  `Relay server v0.12.0` with no warnings. PASS.
- **Error hint through a follower:** `text.paddingTop = 1` answered `object is not extensible` plus
  "Next step: That property does not exist on this layer type; check node.type (text has no
  padding)." The probe's layer was removed. PASS.
- Dev Mode stays under the user's exception (no Dev Mode seat).

## Recheck after the review fixes at f6b463f, 2026-11-20

- **Candidate:** `feat/relay-quick-wins` at `f6b463f` (review round 1 fixes). Plugin build
  `code.js` SHA-256 `e9464dd5…`, `index.html` `62f782a3…`. Leader on 127.0.0.1:1996 held by
  `hold-leader.mjs`; calls through `call.mjs` as followers. "Figma Design Relay (Dev: quick-wins,
  port 1996)" launched and relaunched in the scratch Slides file "Untitled" by a GPT-6.2-Sol
  computer-use agent.
- **A disconnected file's key is refused, not rerouted:** the plugin connected as
  `unsaved-mwo6hvd1-4dyiu3id` (`run_script` read `Untitled / slides`), then closed itself from a
  script. `get_selection` with that key answered `isError: true`: "\"Untitled\" (fileKey:
  unsaved-mwo6hvd1-4dyiu3id) disconnected, so this call was not sent to another file. Relaunch the
  relay plugin in \"Untitled\", then retry. No files are currently connected." PASS.
- **The relaunched file is found under its old key:** after the relaunch the plugin connected as
  `unsaved-mwo6jx8f-567us3sv`. `get_selection` with the old key returned the slide's selection with
  the notice "\"Untitled\" (fileKey: unsaved-mwo6hvd1-4dyiu3id) disconnected and reconnected as
  fileKey unsaved-mwo6jx8f-567us3sv, so this call used it. Pass fileKey
  \"unsaved-mwo6jx8f-567us3sv\" next time." `list_files` showed `pluginVersion: "0.12.0"`. PASS.
- **Versions across builds:** the stable plugin (0.11.1) dials only 1994, which belongs to the
  user's own running relay, so the mixed-version case is shown with this 0.12.0 plugin against
  the 0.13.0 relay (release 0.13.0's live check, case 20).

## An older plugin against this relay (0.11.1-style connection), 2026-11-20

- **Why a probe:** the 0.11.1 stable plugin dials only port 1994, which belongs to the user's own
  running relay with their working files, so it can't be pointed at this candidate without
  disturbing that work. `server/.smoke/old-plugin-probe.mjs` opens the plugin's WebSocket exactly
  as the 0.11.1 panel does (`fileKey`, `fileName`, `editorType`, `relayStatus`, no
  `pluginVersion` or `build`) and holds it open.
- **Run:** against this relay on 127.0.0.1:1996 (at `f6b463f`), beside the real 0.12.0 Dev plugin
  in Slides. `list_files` returned both files — the probe with no `pluginVersion` — and the
  second block read "Relay server v0.12.0" and "\"Old plugin probe\"
  (\"unsaved-oldplugin-probe\"): the plugin is older than 0.12.0 and does not report its version.
  Update the plugin: re-import it from the current build in Figma, then reopen it." PASS.

## Recheck after review round 2 at 0f44d4e, 2026-11-20

- **Candidate:** `feat/relay-quick-wins` at `f493699` (code as of `0f44d4e`: exact routing after a
  tool's first answer, Code Connect keys from the answering file, settled image retries, blank
  search key refused). Plugin `code.js` SHA-256 `01716c33…`. Leader on 127.0.0.1:1996
  (`hold-leader.mjs`); "Figma Design Relay (Dev: quick-wins, port 1996)" launched in the scratch
  file DS by a GPT-6.2-Sol computer-use agent (key `unsaved-mwojipk7-s1b8yxic`); every call
  through `call.mjs` as a follower.
- **`save_screenshots`** of two nodes (`1:10` Button, `1:11`): `succeeded: 2`, both PNGs written
  (3,789 and 3,370 bytes) in a temporary folder. PASS.
- **`search_design_system`** with DS's key, query "button": the component set `1:10` labelled
  with DS's key and name. PASS.
- **`get_design_context`** on `1:10` (CSS): `isError: false`, 2,468 characters. PASS.
- A file closing between a tool's first and later requests can't be timed by hand; the exact
  refusal is covered by the bridge and `/rpc` tests.

## Final recheck at 7260ce3 (review rounds 3–15), 2026-12-02

- **Candidate:** `feat/relay-quick-wins` at `7260ce3`, the head GPT-6.2-Sol's round 15 review
  approved. Server and plugin built at `3335e7c`; the commits after it change only the docs
  generator and its tests. Plugin `code.js` SHA-256 `7b4a3566…`, `index.html` `62f782a3…`.
- **Setup:** leader on 127.0.0.1:1996 held by `hold-leader.mjs`. A GPT-6.2-Sol computer-use agent
  launched "Figma Design Relay (Dev: quick-wins, port 1996)" in the scratch design file DS
  (Main menu → Plugins → Development). Panel: File `DS`, Relay `ws://localhost:1996`, chip
  `Live on port 1996`, badge `Dev: quick-wins`, no error. Every call went through `call.mjs` or
  `probe.mjs` as a follower.
- **`list_files`:** DS as `unsaved-mx51c2kt-0dxmgiqi`, `pluginVersion: "0.12.0"`,
  `build: "dev:quick-wins:1996"`, second block `Relay server v0.12.0`, no warnings. PASS.
- **Wrong key, read:** `get_selection` with `fileKey: "wrongkey123"` answered from DS with the
  note "\"wrongkey123\" is not a connected fileKey, so this call used \"DS\" … because it is the
  only connected file." PASS.
- **Wrong key, edit:** `create_frame` with the same key answered `isError: true`: "…create_frame
  changes the file or the editor, so the relay will not guess which file you meant (a stale key,
  a file's name or the only open file are forgiven for reads only)…". Nothing was created. PASS.
- **Blank key:** `get_selection` with `fileKey: ""` was refused at validation: "fileKey is empty.
  To use the only connected file, omit fileKey; otherwise pass a fileKey from list_files." PASS.
- **Error hint:** `text.paddingTop = 1` answered "object is not extensible" plus the next step
  about text having no padding. PASS.
- **HTML import with an image:** a layer tree with a 16×16 PNG `intArr` fill and a solid box
  imported 3 of 3 layers; the `photo` rectangle holds an `IMAGE` fill with a hash, and the page
  has no stray `photo` rectangle. `save_screenshots` wrote the 200×120 PNG. PASS.
- **Code Connect with `nodeIds`:** `get_code_connect_map` with an unknown key and with DS's
  session key both answered JSON `mappings: []`, `unmapped: []`,
  `filter: { status: "needs-url-key", file: DS, requested }`, plus a separate guidance block
  asking for the URL key. PASS.
- **`get_design_context`** (CSS, `assetDir`) on the import: reference code, the exported asset
  and a screenshot image block. PASS.
- **Departed key while closed:** the plugin closed itself from a script; `list_files` was empty
  and `get_selection` with the old key answered `isError: true`: "\"DS\" (fileKey:
  unsaved-mx51c2kt-0dxmgiqi) disconnected, so this call was not sent to another file. Relaunch the
  relay plugin in \"DS\", then retry." PASS.
- **Relaunch:** the computer-use agent relaunched the plugin in DS (new key
  `unsaved-mx51e9u0-nthbeoi0`). Reads with the old key — `get_selection` and the node-addressed
  `get_node` on the import — answered from the relaunched DS with the note "\"DS\" … disconnected.
  \"DS\" (fileKey: unsaved-mx51e9u0-nthbeoi0) connected since, in the same editor, and is assumed
  to be the same file relaunched, so this read used it." `create_frame` with the old key was
  refused with the reads-only explanation and the connected key. PASS.
- **Cleanup:** the import frame was removed; no `r1-live` layer remains on DS's page.
- Dev Mode stays under the user's exception (no Dev Mode seat).

## Recheck after the PR #34 review fixes, 2026-12-02

The changed paths after CodeRabbit's review of PR #34 and GPT-6.2-Sol round 16 were rechecked live. The setup was the same as the final recheck: leader on 127.0.0.1:1996 (`hold-leader.mjs`), scratch file DS, the Dev plugin relaunched by a GPT-6.2-Sol computer-use agent after each rebuild, and every call through `call.mjs` or `probe.mjs` as a follower.

- **At `7fc81de`** (plugin `code.js` SHA-256 `c001cc8a…`), with DS as `unsaved-mx52ljxj-q8cscm7w`:
  - `list_files` showed 0.12.0. PASS.
  - **Name match with spaces:** `get_selection` with `fileKey: "  ds  "` answered from DS with the note "… used \"DS\" … because its name matches." PASS.
  - **Wrong key, read:** answered with the only-file note. PASS.
  - **Wrong key, edit:** `create_frame` was refused with the reads-only explanation. PASS.
  - **Omitted key, edit:** `create_frame` without a key created its frame in DS, the only connected file. PASS.
  - **`save_screenshots`:**
    - With DS's key, it wrote the PNG. PASS.
    - With a wrong key, it wrote the PNG and carried the only-file note. PASS.
- **At `dfdf4f0`** (plugin `code.js` SHA-256 `7d68a2b2…`, the HTML import deadline starting when the request arrives), with DS as `unsaved-mx5aumov-ploxhx8o`:
  - `list_files` showed 0.12.0. PASS.
  - **HTML import on the page:** the tree with a PNG `intArr` fill imported 3 of 3 layers on the page. Its `photo` holds an `IMAGE` fill with a hash. PASS.
  - **HTML import into a parent:** the same tree, with `parentId` set to the frame from the omitted-key case, imported 3 of 3 layers inside that frame, with an `IMAGE` fill. PASS.
  - **Stray layers:** no stray `photo` rectangle on the page. PASS.
  - **Not tested live:** a deadline expiry needs 150 s of failing uploads. It is covered by the simulated-clock tests.
- **Cleanup:** every `r1-live` layer was removed from DS.

## Recheck of the import deadline audit at c669c78, 2026-12-02

- **Candidate:** `feat/relay-quick-wins` at `c669c78` (`1e1e6c2` races every Figma wait in an HTML
  import against its deadline; text resolves its font before the node exists). Plugin `code.js`
  SHA-256 `5e181460…`. Same setup; the Dev plugin was relaunched in DS by a GPT-6.2-Sol
  computer-use agent (key `unsaved-mx5b5om9-amsfv770`).
- **`list_files`:** 0.12.0, `dev:quick-wins:1996`. PASS.
- **HTML import with an image and a text layer:** 4 of 4 layers imported. The `photo` holds an
  `IMAGE` fill with a hash; the text layer reads "Relay quick wins" at 18 px in Inter (the
  fixture's string `fontWeight: "600"` maps to Regular, as on `origin/dev`: the weight mapping
  expects a number). No stray layer on the page; `save_screenshots` wrote the frame. PASS.
- **Cleanup:** every `r1-live` layer was removed from DS.

## Recheck after review round 18 at 7395d66, 2026-12-02

- **Candidate:** `feat/relay-quick-wins` at `7395d66`. It adds `a201d0d` (an import's parent page is never loaded after its deadline) and `f555f48` (Code Connect calls a session key departed only when the relay saw it go). Plugin `code.js` SHA-256 `61ff4613…`.
- **Setup:** same as before. The leader restarted. The Dev plugin was relaunched in DS twice by a GPT-6.2-Sol computer-use agent, first as `unsaved-mx5bhpqk-lqj0n17m`, then as `unsaved-mx5bjbip-frgl2c1r`.
- **`list_files`:** 0.12.0, `dev:quick-wins:1996`, the same two blocks as before; no `departedKeys` in the tool result. PASS.
- **HTML import into a parent:** the image and text tree with `parentId` set to a new frame imported 4 of 4 layers inside it. The `photo` holds an `IMAGE` fill with a hash, and the text reads "Relay quick wins". PASS.
- **Code Connect, session-shaped key never seen:** `unsaved-mx000000-abcdefgh` with `nodeIds` answered with JSON `filter.status: "unknown-session"` and `unmapped: []`. The guidance says the key "may be a session that has closed, or a file that is not open" and lists DS. PASS.
- **Code Connect, file name:** `fileKey: "DS"` reached DS and answered `needs-url-key`, as for a session-keyed file. PASS.
- **Code Connect, departed session key:** the plugin closed itself from a script, and the import's layers were removed first. The old key was then tried twice. PASS both times:
  - While no file was connected: the answer was "…is a session key of a file that is no longer connected…".
  - After the relaunch: the same answer, now listing the relaunched DS.
- **Read with the departed key after the relaunch:** `get_selection` answered from the relaunched DS with the relaunch notice. PASS.
- **Cleanup:** no `r1-live` layer remains in DS.

## Recheck after review round 19 at 8f6df13, 2026-12-02

- **Candidate:** `feat/relay-quick-wins` at `8f6df13`. It adds `7a9d255` (a recorded session departure wins over a same-named open file) and `973037a` (an expired import starts no parent lookup). Plugin `code.js` SHA-256 `8ad8e254…`.
- **Setup:** same as before. The leader restarted, and the Dev plugin was relaunched in DS by a GPT-6.2-Sol computer-use agent, as `unsaved-mx5bpxqy-k1xcrwfn`.
- **`list_files`:** 0.12.0, `dev:quick-wins:1996`. PASS.
- **HTML import into a parent:** the image and text tree, imported into a new frame, rendered 4 of 4 layers inside it. The `photo` holds an `IMAGE` fill with a hash, and the text reads "Relay quick wins". PASS.
- **Code Connect, session-shaped key never seen:** `filter.status: "unknown-session"`, with `unmapped: []`. PASS.
- **Wrong key, edit:** `create_frame` was refused with the reads-only explanation. PASS.
- **Cleanup:** no `r1-live` layer remains in DS.

## Recheck after review round 20 at 10f14bd, 2026-12-02

- **Candidate:** `feat/relay-quick-wins` at `10f14bd`. It adds `2680fe9` (every recorded departed key wins over a same-named open file) and `620fa5e` (a comment-only change in the plugin).
- **Build:** the plugin build is byte-identical to the one checked at `8f6df13` (`code.js` SHA-256 `8ad8e254…`). The server was rebuilt.
- **Setup:** the rebuild closed the Dev plugin in DS. A GPT-6.2-Sol computer-use agent relaunched it, as `unsaved-mx5bx0sh-nafr4es8`. The leader on 1996 kept running and had recorded the previous session `unsaved-mx5bpxqy-k1xcrwfn` departing.
- **Code Connect, session-shaped key never seen:** `unknown-session`. PASS.
- **Code Connect, file name "DS":** `needs-url-key`, reaching the connected DS. PASS.
- **Code Connect, departed session key:** `needs-url-key`, with "…is a session key of a file that is no longer connected…". PASS.
- **Not reproducible live:** the departed real-key case, where an open file is displayed under a closed file's Figma key, can't be set up live. This plugin never learns a real file key, because `figma.fileKey` is private-plugin only. The unit and tool tests cover it.

## Recheck after review round 21 at f6c9224, 2026-12-02

- **Candidate:** `feat/relay-quick-wins` at `f6c9224`. It adds `1347e71`: a retry wait that wakes past the deadline starts and counts no retry. Plugin `code.js` SHA-256 `fdb6d2c2…`.
- **Setup:** the rebuild closed the Dev plugin. A GPT-6.2-Sol computer-use agent relaunched it in DS, as `unsaved-mx5c3pc1-rmf9t537`. The leader on 1996 was unchanged; no server code changed since `10f14bd`.
- **`list_files`:** 0.12.0, and the second block reads "Relay server v0.12.0". PASS.
- **HTML import with an image and a text layer:** 4 of 4 layers imported. The `photo` holds an `IMAGE` fill with a hash, and the text reads "Relay quick wins". PASS.
- **Cleanup:** no `r1-live` layer remains in DS.

## Recheck of save_screenshots routing at 5a10486, 2026-12-02

- **Candidate:** `feat/relay-quick-wins` at `5a10486`. It is `save_screenshots` with a `fileKey`, now exact from its first export. Server rebuilt; plugin build unchanged (`code.js` `fdb6d2c2…`). Leader on 1996 restarted. A GPT-6.2-Sol computer-use agent relaunched the Dev plugin in DS, as `unsaved-mx5gforx-34g49ymq`.
- **Right key:** `save_screenshots` with DS's key wrote the 40×40 PNG. PASS.
- **Wrong key:** `fileKey: "wrongkey123"` exported nothing. The item failed with "…was not sent to another file… Connected files: \"DS\" …", and no file was written at the requested path. PASS.
- **No key:** `save_screenshots` without a `fileKey` used DS, the only connected file, and wrote the PNG. PASS.
- **Cleanup:** the probe frame was removed; no `r1-live` layer remains in DS.

## Recheck of the save_screenshots RPC at 0cb8efd, 2026-12-02

- **Candidate:** `feat/relay-quick-wins` at `0cb8efd`. It adds `ec140c6`: a `save_screenshots` RPC with a `fileKey` is exact from its first export. Server rebuilt and leader on 1996 restarted; the Dev plugin in DS reconnected to it on its own (`unsaved-mx5gforx-34g49ymq`). The plugin build is unchanged.
- **Direct `/rpc` call:** `{ tool: "save_screenshots", fileKey: "wrongkey123" }` with no `exact` answered `failed: 1`, "…was not sent to another file… Connected files: \"DS\" …". No file was written at the requested path. PASS.
- **Cleanup:** the probe frame was removed; no `r1-live` layer remains in DS.
