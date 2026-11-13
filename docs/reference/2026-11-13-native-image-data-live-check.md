# Native image and data live check — 2026-11-13 (rerun)

## Candidate and setup

- Candidate: `dba99db31c8dd3ce571d85d23a74ab9a45ea16cb`.
- Authorized starting HEAD: `65ceb84084ae61433ccd44fc30f1c2b6029e7a69` (documentation-only commits; authorized for run 3).
- Server and plugin builds: PASS.
- SHA-256 plugin/dist/code.js: `DAA3954862649AA9A2D2F1296CEC6C9A17B2D6E77C90F946231A77C84AFA8FD2`.
- SHA-256 plugin/dist/index.html: `AAC5608554D4A9993A84552318923F0C278BA99C3E6276E7D6A25F668937683C`.
- Leader PID 6828, 127.0.0.1:1997. Calls through candidate call.mjs followers with cwd `%TEMP%\relay-1c-live`.
- All four tabs authorized. Screen and DS identified as Figma Design through UI; active second Untitled identified as FigJam. First Untitled editor identification pending below. No editor types confirmed through list_files.
- Candidate Dev plugin absent from Development menu. Menu contained stable relay and Dev releases port 1996. Import manifest picker opened, but two set_value attempts returned `element 232 is not available in cached app state for Figma.exe`. Picker dismissed. No candidate plugin launched; list_files returned []. No layers created or edited. Initial/final get_document layer-count check unavailable.

Run 3: IMPORT_FAILED. Plugin build passed. Set-Clipboard supplied the requested manifest path. Opened Menu > Plugins; clicking Development (element 875) failed with `point (1076, 412) is outside window bounds { originX: 0, originY: 0, width: 912, height: 610 }`. File picker never opened, so Alt+N / Ctrl+V / Enter could not be performed. Stopped without another import method or settings changes. Menu dismissed; no document edits. No leader or temporary folders created in run 3. list_files editor types unavailable; initial/final layer counts unavailable.

## Results

Overall: BLOCKED (run 3 import attempt failed; no remaining cases executed). Server cases executed; live document checks remain unverified. No source changes or code defect established.

### Case 1 — PASS

2000×1333 WebP from 6000×4000 PNG; output file existence checked true. Inline repeat returned image/webp, 13,880 bytes. Calls and outputs below.

### Case 2 — PASS

Crop returned 1200×800; crop plus maxSidePx 600 returned 600×400.

### Case 3 — BLOCKED

Run 3: BLOCKED by import failure; no new case execution.

Image transform succeeded: 7700×5190 (39,963,000 pixels) → 7000×4718 WebP, 106,828 bytes, 13,771 ms including follower startup. Highest sampled Node working set: 2,424,909,824 bytes. Get-Process sampled every second. Plugin-connected responsiveness and file retention were not verified; no candidate plugin connected. Helper identity not independently established.

### Case 4 — PASS

Refused 9000×5000 (45 million pixels), naming 40 million limit; 728 ms including MCP startup. Exact refusal below. No decode instrumentation performed.

### Case 5 — BLOCKED

Run 3: BLOCKED by import failure; no new case execution.

Public Wikimedia JPEG request refused HTTP 403 Too many requests. GIF resize correctly refused with convert-to-PNG instruction; info returned 1×1 gif without image block. URL dimensions unverified.

### Case 6 — PASS

Inside output write succeeded (100×67 PNG). Repeat refused naming output.path and next step. Parent traversal refused; outside file existence checked false.

### Case 7 — BLOCKED

Run 3: BLOCKED by import failure; no new case execution.

No files connected during successful image calls, establishing server independence, but explicit close-all/relaunch-design sequence could not be executed because candidate plugin import failed.

### Case 8 — PASS

Temporary worktree at candidate SHA. Root/server/plugin installs and stable builds succeeded. Packaging passed WASM check. Compress-Archive and Expand-Archive succeeded. Unzipped server run under node on port 2049, cwd live scratch folder; initialize then process_image big.jpg maxSidePx 800 format png returned 800×600 PNG (340,827 bytes), original 4000×3000 JPEG. Every stdout line parsed as JSON-RPC; diagnostics on stderr. Child stopped.

Normal git worktree remove refused: `fatal: 'C:\Users\sadhu\AppData\Local\Temp\relay-1c-release' contains modified or untracked files, use --force to delete it`. Left for controller cleanup as required; no force used.

### Case 9 — BLOCKED

Run 3: BLOCKED by import failure; no new case execution.

No candidate-connected design file; reply lengths, ratio, nesting and unknown-field notice unverified.

### Case 10 — BLOCKED

Run 3: BLOCKED by import failure; no new case execution.

No candidate-connected design file; empty-selection response unverified.

### Case 11 — BLOCKED

Run 3: BLOCKED by import failure; no new case execution.

No candidate-connected node; follower fields keys unverified.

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

Tab mapping from Figma UI: Screen — Design; first Untitled — Slides; DS — Design; second Untitled — FigJam. Plugin/editor mapping via list_files remains unavailable. Returned to original second Untitled tab. No file contents edited. Leader stopped. Stage, extracted archive and live scratch folders deleted. Temporary release worktree retained after normal removal refusal. No source fix identified; rerun document cases after candidate plugin import succeeds.

Cleanup correction: automatic approval review rejected the recursive deletion command despite TEMP path validation. The live, stage and unzipped folders remain for controller cleanup; the earlier deleted statement is superseded by this correction.
