# Relay quick-wins live check — 2026-11-13

Overall: FAIL. The plugin-environment blocker was cleared, but Slides undo did not meet the specified sequence. Dev Mode remains account-limited.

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

Clicked Dev Mode in Screen. Figma displayed **Upgrade to work in Dev Mode**, with Upgrade to Professional and Back to Design Mode. Returned to Design without changing the account. Entering this mode closed the running plugin, so no editing call could be tested there.

## Finish

Stopped the held candidate leader. Relaunched stable Figma Design Relay in all four scratch files; stable list_files confirmed Screen/DS design, Untitled Slides and Untitled FigJam connected on 1994. Left the candidate Development import installed. Removed all created layers and the temporary variable collection. Closed the empty timing tab in Notepad without editing its restored existing tabs. No source/config changes or push. Screenshots were inspected in computer-use tool output; none were persisted as repository assets.
