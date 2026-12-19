# Native image and data live check — 2026-11-13 (rerun)

## Candidate and setup

- Candidate: `dba99db31c8dd3ce571d85d23a74ab9a45ea16cb`.
- Authorized run 4 starting HEAD: `fc1eae716c9d23fa2853a6283fa131ed7f5c5cad`. Diff from candidate contains only this documentation record.
- Server and plugin builds: PASS (rebuilt in this worktree for run 4).
- SHA-256 plugin/dist/code.js: `DAA3954862649AA9A2D2F1296CEC6C9A17B2D6E77C90F946231A77C84AFA8FD2`.
- SHA-256 plugin/dist/index.html: `AAC5608554D4A9993A84552318923F0C278BA99C3E6276E7D6A25F668937683C`.
- Run 4 leader: hold-leader.mjs, PID 34872, 127.0.0.1:1997. Every case call uses candidate server/.smoke/call.mjs as a follower, cwd `%TEMP%\relay-1c-live`.
- All four scratch tabs ran **Figma Design Relay (Dev: daily-friction, port 1997)**, version 0.11.1, build dev:daily-friction:1997. Initial list_files:

```json
[
  {
    "fileKey": "unsaved-mwem3s5l-6jegv2jd",
    "fileName": "Untitled",
    "editorType": "figjam",
    "pluginVersion": "0.11.1",
    "build": "dev:daily-friction:1997"
  },
  {
    "fileKey": "unsaved-mwem5gwe-8k7s0v45",
    "fileName": "DS",
    "editorType": "figma",
    "pluginVersion": "0.11.1",
    "build": "dev:daily-friction:1997"
  },
  {
    "fileKey": "unsaved-mwem68aw-lrzvvm8o",
    "fileName": "Untitled",
    "editorType": "slides",
    "pluginVersion": "0.11.1",
    "build": "dev:daily-friction:1997"
  },
  {
    "fileKey": "unsaved-mwem6xfr-lr781b52",
    "fileName": "Screen",
    "editorType": "figma",
    "pluginVersion": "0.11.1",
    "build": "dev:daily-friction:1997"
  }
]
```

- Screen metadata: one page, Page 1 (0:1), therefore its largest page. Initial and final get_document with fields ["id","name","type"] each returned four top-level layers (1:2, 1:4, 4:14, 4:15); complete filtered trees are identical. No document content changed.

## Import attempts

- Run 2 (historical): manifest picker opened, but set_value failed twice with `element 232 is not available in cached app state for Figma.exe`.
- Run 3 (historical): Menu > Plugins > Development click failed with `point (1076, 412) is outside window bounds { originX: 0, originY: 0, width: 912, height: 610 }`; no picker opened.
- Run 4 route 0: activated Figma; dismissed the old menu; double-clicked empty title-bar space to maximize from 912×610 to 1920×1032. Refreshed screenshots after UI actions and used only current window-relative coordinates. Set-Clipboard supplied the exact candidate plugin/dist/manifest.json path.
- Run 4 route 1: initial Ctrl+/ and Ctrl+K showed no Quick actions while shell focus remained. Clicked empty FigJam canvas, retried Ctrl+/, typed `Import plugin from manifest`, waited for the matching result, pressed Enter. The manifest picker opened. No tool error.
- Run 4 route 4: Alt+N did not reliably focus the filename field (accessibility still reported Search Box). Clicked filename at (504,639) in the current 1920×1032 screenshot, Ctrl+A, Ctrl+V; screenshot confirmed the exact full manifest path; Enter imported it. No set_value used, no typing fallback needed.
- Confirmation: opened Main menu > Plugins > Development with a fresh screenshot after each step; expected daily-friction port 1997 entry was present. Launched it in FigJam; list_files returned Untitled/editorType figjam/build dev:daily-friction:1997. Then launched it in DS, Slides and Screen and obtained the four-file list above.
- Import routes 2 and 3 were unnecessary after route 1 succeeded; the main menu was used for verification and launch only. No settings/config edits, no Figma termination.

## Results

Overall: PASS (run 4 completed cases 3, 5 URL, 7, 9, 10 and 11; earlier server-only PASS results retained). All eleven cases now have live evidence. No source changes or code defect established.

### Case 1 — PASS

2000×1333 WebP from 6000×4000 PNG; output file existence checked true. Inline repeat returned image/webp, 13,880 bytes. Calls and outputs below.

### Case 2 — PASS

Crop returned 1200×800; crop plus maxSidePx 600 returned 600×400.

### Case 3 — PASS

Run 4: generated a gradient RGBA PNG with transparency using Node zlib: 7700×5190 = 39,963,000 pixels, 10,171,067 bytes. Transform returned 7000×4718 WebP, 176,932 bytes; saved file existence verified. Duration including follower startup: 19,638 ms. Get-Process node sampled every second; highest working set of any Node process was 2,425,229,312 bytes (about 2.26 GiB); this is the requested all-node peak, not independently attributed to a helper PID.

list_files launched every 2 seconds throughout: nine completed polls, all four original file keys retained in every response; durations (ms): 889, 1155, 874, 807, 844, 835, 764, 826, 779. No errors or disconnects.

```text
--- call (port 1997) ---
process_image {"source":{"path":"huge-7700x5190.png"},"maxSidePx":7000,"format":"webp","output":{"path":"out/huge.webp"}}
--- result ---
isError: false
[text 213 chars]
{"width":7000,"height":4718,"format":"webp","bytes":176932,"original":{"width":7700,"height":5190,"format":"png","bytes":10171067},"savedTo":"C:\\Users\\sadhu\\AppData\\Local\\Temp\\relay-1c-live\\out\\huge.webp"}
```

### Case 4 — PASS

Refused 9000×5000 (45 million pixels), naming 40 million limit; 728 ms including MCP startup. Exact refusal below. No decode instrumentation performed.

### Case 5 — PASS

Run 4 URL: public JPEG https://www.gstatic.com/webp/gallery/1.jpg succeeded, 550×368 jpeg, 44,891 bytes, 822 ms including startup, one text block and no image block. No second URL needed.

```text
--- call (port 1997) ---
process_image {"source":{"url":"https://www.gstatic.com/webp/gallery/1.jpg"},"info":true}
--- result ---
isError: false
[text 124 chars]
{"width":550,"height":368,"format":"jpeg","bytes":44891,"original":{"width":550,"height":368,"format":"jpeg","bytes":44891}}
```

Run 2 GIF evidence retained: GIF resize correctly refused with the convert-to-PNG instruction; info returned 1×1 gif without image block. The earlier Wikimedia URL HTTP 403 is superseded by the successful gstatic URL check.

### Case 6 — PASS

Inside output write succeeded (100×67 PNG). Repeat refused naming output.path and next step. Parent traversal refused; outside file existence checked false.

### Case 7 — PASS

Run 4: closed the candidate plugin panel in Screen, Slides, DS and FigJam using each tab. list_files then returned [] (716 ms). process_image still returned 2000×1333 WebP, 20,286 bytes, in 3,995 ms; saved file existence verified. Relaunched the same Dev plugin in Screen; list_files returned Screen/figma with new key unsaved-mwemaqav-sjjd91au.

```text
--- call (port 1997) ---
list_files {}
--- result ---
isError: false
[text 2 chars]
[]
[text 20 chars]
Relay server v0.11.1
```

```text
--- call (port 1997) ---
process_image {"source":{"path":"big-6000x4000.png"},"maxSidePx":2000,"format":"webp","output":{"path":"out/closed.webp"}}
--- result ---
isError: false
[text 213 chars]
{"width":2000,"height":1333,"format":"webp","bytes":20286,"original":{"width":6000,"height":4000,"format":"png","bytes":7918953},"savedTo":"C:\\Users\\sadhu\\AppData\\Local\\Temp\\relay-1c-live\\out\\closed.webp"}
```

### Case 8 — PASS

Temporary worktree at candidate SHA. Root/server/plugin installs and stable builds succeeded. Packaging passed WASM check. Compress-Archive and Expand-Archive succeeded. Unzipped server run under node on port 2049, cwd live scratch folder; initialize then process_image big.jpg maxSidePx 800 format png returned 800×600 PNG (340,827 bytes), original 4000×3000 JPEG. Every stdout line parsed as JSON-RPC; diagnostics on stderr. Child stopped.

Normal git worktree remove refused: `fatal: 'C:\Users\sadhu\AppData\Local\Temp\relay-1c-release' contains modified or untracked files, use --force to delete it`. Left for controller cleanup as required; no force used.

### Case 9 — PASS

Run 4: Screen's only/largest page Page 1 (0:1), nine descendant layers. Unfiltered get_document first text block: 7,810 characters (756 ms). fields ["id","name","type"]: 575 characters (743 ms), filtered/full ratio 0.073624 (7.36%; 92.64% reduction). Recursively compared id/children trees: identical nesting.

```text
--- call (port 1997) ---
get_document {"fileKey":"unsaved-mwemaqav-sjjd91au","fields":["id","name","type"]}
--- result ---
isError: false
[text 575 chars]
{"id":"0:1","name":"Page 1","type":"PAGE","children":[{"id":"1:2","name":"Promo Button","type":"COMPONENT","children":[{"id":"1:3","name":"50% off today","type":"TEXT"}]},{"id":"1:4","name":"Checkout","type":"FRAME","children":[{"id":"1:5","name":"Promo Button","type":"INSTANCE","children":[{"id":"I1:5;1:3","name":"50% off today","type":"TEXT"}]}]},{"id":"4:14","name":"Button","type":"INSTANCE","children":[{"id":"I4:14;1:7","name":"Button","type":"TEXT"}]},{"id":"4:15","name":"Card","type":"INSTANCE","children":[{"id":"I4:15;1:12","name":"Card title","type":"TEXT"}]}]}
```

```text
--- call (port 1997) ---
get_document {"fileKey":"unsaved-mwemaqav-sjjd91au","fields":["nope"]}
--- result ---
isError: false
[text 101 chars]
{"children":[{"children":[{}]},{"children":[{"children":[{}]}]},{"children":[{}]},{"children":[{}]}]}
[text 89 chars]
None of these fields exist here. Keys at the top level: id, name, type, styles, children.
```

### Case 10 — PASS

Run 4: Escape cleared selection in Screen. get_selection fields ["id"] returned [] plus the required empty-object notice (with a leading unknown-fields sentence), 729 ms.

```text
--- call (port 1997) ---
get_selection {"fileKey":"unsaved-mwemaqav-sjjd91au","fields":["id"]}
--- result ---
isError: false
[text 2 chars]
[]
[text 77 chars]
None of these fields exist here. Nothing to filter: the reply has no objects.
```

### Case 11 — PASS

Run 4: follower get_node on existing frame 1:4, fields ["id","name"], returned only id/name/children recursively, 740 ms.

```text
--- call (port 1997) ---
get_node {"fileKey":"unsaved-mwemaqav-sjjd91au","nodeId":"1:4","fields":["id","name"]}
--- result ---
isError: false
[text 132 chars]
{"id":"1:4","name":"Checkout","children":[{"id":"1:5","name":"Promo Button","children":[{"id":"I1:5;1:3","name":"50% off today"}]}]}
```

Final get_document fields ["id","name","type"]: four top-level layers, identical to baseline (575 characters; 762 ms).

## Exact server calls and outputs

```text

### 1a
Call: process_image {"source":{"path":"big-6000x4000.png"},"maxSidePx":2000,"format":"webp","output":{"path":"out/small.webp"}}
Duration: 3091 ms
--- call (port 1997) ---
process_image {"source":{"path":"big-6000x4000.png"},"maxSidePx":2000,"format":"webp","output":{"path":"out/small.webp"}}
--- result ---
isError: false
[text 212 chars]
{"width":2000,"height":1333,"format":"webp","bytes":13880,"original":{"width":6000,"height":4000,"format":"png","bytes":2820208},"savedTo":"C:\\Users\\sadhu\\AppData\\Local\\Temp\\relay-1c-live\\out\\small.webp"}


### 1b
Call: process_image {"source":{"path":"big-6000x4000.png"},"maxSidePx":2000,"format":"webp"}
Duration: 2910 ms
--- call (port 1997) ---
process_image {"source":{"path":"big-6000x4000.png"},"maxSidePx":2000,"format":"webp"}
--- result ---
isError: false
[text 129 chars]
{"width":2000,"height":1333,"format":"webp","bytes":13880,"original":{"width":6000,"height":4000,"format":"png","bytes":2820208}}
[image image/webp 13880 bytes]


### 2a
Call: process_image {"source":{"path":"big-6000x4000.png"},"crop":{"x":1000,"y":500,"width":1200,"height":800}}
Duration: 1385 ms
--- call (port 1997) ---
process_image {"source":{"path":"big-6000x4000.png"},"crop":{"x":1000,"y":500,"width":1200,"height":800}}
--- result ---
isError: false
[text 128 chars]
{"width":1200,"height":800,"format":"png","bytes":118296,"original":{"width":6000,"height":4000,"format":"png","bytes":2820208}}
[image image/png 118296 bytes]


### 2b
Call: process_image {"source":{"path":"big-6000x4000.png"},"crop":{"x":1000,"y":500,"width":1200,"height":800},"maxSidePx":600}
Duration: 1505 ms
--- call (port 1997) ---
process_image {"source":{"path":"big-6000x4000.png"},"crop":{"x":1000,"y":500,"width":1200,"height":800},"maxSidePx":600}
--- result ---
isError: false
[text 126 chars]
{"width":600,"height":400,"format":"png","bytes":55892,"original":{"width":6000,"height":4000,"format":"png","bytes":2820208}}
[image image/png 55892 bytes]


### 4
Call: process_image {"source":{"path":"over-9000x5000.png"},"maxSidePx":100}
Duration: 728 ms
--- call (port 1997) ---
process_image {"source":{"path":"over-9000x5000.png"},"maxSidePx":100}
--- result ---
isError: true
[text 180 chars]
This image is 9000×5000 px (45 million pixels). process_image handles up to 32,767 px on a side and 40 million pixels. Shrink it in an image editor first, or pass a smaller source.


### 5url
Call: process_image {"source":{"url":"https://upload.wikimedia.org/wikipedia/commons/3/3f/Fronalpstock_big.jpg"},"info":true}
Duration: 1006 ms
--- call (port 1997) ---
process_image {"source":{"url":"https://upload.wikimedia.org/wikipedia/commons/3/3f/Fronalpstock_big.jpg"},"info":true}
--- result ---
isError: true
[text 196 chars]
Failed to fetch image: 403 Too many requests. Please contact noc@wikimedia.org for further information (79af267). Download it into the working directory and pass source.path instead (up to 64 MB).


### 5gifResize
Call: process_image {"source":{"path":"anim.gif"},"maxSidePx":100}
Duration: 683 ms
--- call (port 1997) ---
process_image {"source":{"path":"anim.gif"},"maxSidePx":100}
--- result ---
isError: true
[text 82 chars]
process_image can only measure GIFs. Convert it to PNG first, then resize or crop.


### 5gifInfo
Call: process_image {"source":{"path":"anim.gif"},"info":true}
Duration: 674 ms
--- call (port 1997) ---
process_image {"source":{"path":"anim.gif"},"info":true}
--- result ---
isError: false
[text 108 chars]
{"width":1,"height":1,"format":"gif","bytes":42,"original":{"width":1,"height":1,"format":"gif","bytes":42}}


### 6a
Call: process_image {"source":{"path":"big-6000x4000.png"},"maxSidePx":100,"output":{"path":"out/again.png"}}
Duration: 2247 ms
--- call (port 1997) ---
process_image {"source":{"path":"big-6000x4000.png"},"maxSidePx":100,"output":{"path":"out/again.png"}}
--- result ---
isError: false
[text 206 chars]
{"width":100,"height":67,"format":"png","bytes":9229,"original":{"width":6000,"height":4000,"format":"png","bytes":2820208},"savedTo":"C:\\Users\\sadhu\\AppData\\Local\\Temp\\relay-1c-live\\out\\again.png"}


### 6b
Call: process_image {"source":{"path":"big-6000x4000.png"},"maxSidePx":100,"output":{"path":"out/again.png"}}
Duration: 718 ms
--- call (port 1997) ---
process_image {"source":{"path":"big-6000x4000.png"},"maxSidePx":100,"output":{"path":"out/again.png"}}
--- result ---
isError: true
[text 151 chars]
File already exists at output.path: C:\Users\sadhu\AppData\Local\Temp\relay-1c-live\out\again.png. Choose a new file name or delete the old file first.


### 6c
Call: process_image {"source":{"path":"big-6000x4000.png"},"maxSidePx":100,"output":{"path":"..\\outside.png"}}
Duration: 665 ms
--- call (port 1997) ---
process_image {"source":{"path":"big-6000x4000.png"},"maxSidePx":100,"output":{"path":"..\\outside.png"}}
--- result ---
isError: true
[text 148 chars]
output.path resolves outside the MCP server working directory (C:\Users\sadhu\AppData\Local\Temp\relay-1c-live). Choose a path inside the workspace.


### files
Call: list_files {}
Duration: 742 ms
--- call (port 1997) ---
list_files {}
--- result ---
isError: false
[text 2 chars]
[]
[text 20 chars]
Relay server v0.11.1


```

## Release output

```text
stderr Leader listening on 127.0.0.1:2049
stderr Dashboard: http://127.0.0.1:2049/
Became LEADER
stderr Starting MCP server (role: LEADER)
{"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{"listChanged":true}},"serverInfo":{"name":"figma-design-relay","version":"0.11.1"},"instructions":"Figma Design Relay rules. Follow them to avoid the usual failures.\n\nSTART\n- Call list_files first. It shows which files are open and their editor type (design, FigJam, Slides). File keys can change when a file is reopened, so call it again if a key stops working.\n\nTOOLS\n- Prefer a dedicated tool (create_frame, set_auto_layout, set_text_content, ...) over run_script. Use run_script only when no tool does the job.\n- For web images use create_image. figma.createImageAsync(url) is blocked inside run_script.\n- Large screenshots flood the conversation. Use save_screenshots to write them to files and read the files you need.\n\nSCRIPTS\n- Collect every font the script needs, dedupe by family and style, and load fonts once with Promise.all before any edit. Never load fonts per text segment or per node.\n- Do not await once per item in a loop over many nodes. Fetch the nodes in one batch first, then edit them.\n- Return the ids of every node you create or change. console.log is discarded.\n- Scripts are not atomic. If one throws halfway, its earlier changes stay in the file.\n\nTIMEOUTS\n- When the relay stops waiting (after 3 minutes) the script may still be running in Figma. Do not re-run it straight away. Inspect the file first (get_node, get_screenshot) to see what it already did, then continue from there. Re-running blindly duplicates nodes.\n\nMORE\n- Full workflow guide and gotchas: docs/guides/agent-guide.md in the figma-design-relay repository."},"jsonrpc":"2.0","id":1}
stderr MCP client: live-test 1
{"result":{"content":[{"type":"text","text":"{\"width\":800,\"height\":600,\"format\":\"png\",\"bytes\":340827,\"original\":{\"width\":4000,\"height\":3000,\"format\":\"jpeg\",\"bytes\":54965}}"},{"type":"image","data":"[omitted]","mimeType":"image/png"}]},"jsonrpc":"2.0","id":2}

```

## Finish

Run 4: returned to the original second Untitled (FigJam) tab. Screen and DS are figma, first Untitled slides, second Untitled figjam, all confirmed by list_files. No layers created, deleted or edited; Screen top-level count 4 before and after. Dev plugin remains imported; after the case 7 relaunch, its Screen panel remains open. Leader PID 34872 stopped. Only this run’s literal TEMP/relay-1c-live folder was removed. Earlier-run release worktree/folders were not touched. No source fix identified.
