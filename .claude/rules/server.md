---
paths:
  - "server/**"
---

# Server rules

## Landmarks

- `server/src/schema.ts:930` — `toolInputSchemas`, the advertised MCP input shapes.
- `server/src/schema.ts:1480` — `rpcToArgs`, typed `Record<ToolName, …>`. **Adding a key to
  `toolInputSchemas` without its mapper here is a compile error.** That is deliberate; do not work
  around it.
- `server/src/schema.ts:1581` — `validateRpc`, the follower → leader guard.
- `server/src/tools.ts:379` — `registerTools`; `:1669` — `renderResponse`, the shared handler
  wrapper that turns a `BridgeResponse.error` into an MCP error result.

Adding a tool? Use the `add-mcp-tool` skill — it is a checklist across both packages.

## Constraints

- **Imports need the `.js` extension.** `server/` is ESM with `"module": "Node16"`, so it is
  `./schema.js` even though the file is `schema.ts`. (Plugin imports are the opposite.)
- **The build is `tsc`,** so building the server type-checks it; there is no separate step.
- **The leader binds `127.0.0.1`, never `0.0.0.0`.** `/rpc` runs every tool — `run_script`
  included — with no authentication, so it must not be reachable off this machine. It also rejects
  any request carrying an `Origin` header or a non-JSON content type, which stops a web page the
  user visits from driving the relay through the browser. `LOOPBACK_HOST` in `src/types.ts` is the
  single source; followers and the election dial the same literal, not `localhost`, which can
  resolve to `::1` first.
- **Filesystem paths must resolve inside the server's working directory,** checked with `realpath`.
  `import_html_layers`, `save_screenshots` and `get_design_context`'s `assetDir` do; every new
  file-touching tool must too. Anything that walks the working directory goes through
  `walkWorkspace` in `src/code-connect/discover.ts`, which skips `node_modules` and friends, drops
  links that resolve outside, and stops after 10,000 directories — some MCP clients start servers in
  `/`, and `get_design_context` walks on every call.
- **The follower → leader hop validates and strips.** `validateRpc` drops `nodeId` and `nodeIds`
  from params for every tool, because both are folds of the transport ids the leader forwards
  separately. A tool that needs a real node id sends it on `nodeIds` and the plugin reads
  `request.nodeIds`. Ids of other roles (`parentId`, `relativeToId`, connector endpoints) stay in
  params. `src/upstream-tools.test.ts` runs every new handler through `validateRpc` to simulate the
  hop, but a new node-addressed tool still needs one live probe through a follower.
- **A new option an older peer would silently ignore gets its own wire request type.** A
  `run_script` with `fonts` is sent as `RUN_SCRIPT_FONTS` (`run_script_fonts`): an older plugin
  refuses it ("Unknown request type", with the older-plugin advice) before running anything,
  and an older leader forwards it untouched. `validateRpc` checks it with `run_script`'s schema
  (`RPC_SCHEMA_ALIASES`); `reads.ts` and the plugin's capability table list it.
- **Handlers that rewrite their payload validate a wire schema.** `create_image`, `import_html_layers`
  and `create_svg` resolve `source` on the server and send `imageBase64` / `layers` / `svgText`;
  `rpcInputSchemas` checks that shape. `create_svg` goes through `src/svg.ts`: workspace-contained,
  one descriptor, at most `MAX_SVG_BYTES` (2 MiB) read, never a URL. `process_image`'s
  `source.path` reads the same way (`readImageFile` in `src/image-source.ts`): one open, an
  identity check after it, a read bounded by the descriptor's size under the 64 MiB cap, and a
  re-check of the path after the read (dev/ino, size, mtime). Node has no openat/O_BENEATH, so a
  directory swapped and swapped back around the read is the residual, accepted race.
- **The relay's `fileKey` is usually not a Figma file key.** `figma.fileKey` is exposed only to
  private plugins, so this plugin connects under a document key starting `relay-` (a second
  window adds a session-only `-w…` suffix). The id is stored with the file's name and replaced
  when the name differs or is missing, so a duplicate or a rename gets a new key; a copy
  renamed to exactly the original's name, opened while the original is closed, still takes the
  original's key — no public plugin API can tell them apart. Anything needing
  the real key (a Code Connect URL, matching a mapping) treats `relay-…` as unknown
  (`pickFigmaFileKey`) and lets the caller pass the key from the file's URL, as
  `add_code_connect_map`'s `figmaFileKey` does.
- The bridge times out a request after **180 seconds** (`src/bridge.ts`).
- **The bridge forgives a wrong key for reads only, and never a departed or unknown `relay-`
  one.** `src/reads.ts` is the read allowlist; `reads.test.ts` fails until every request type the
  plugin's dispatcher handles is in it or in `CHANGING_REQUESTS`, so classify each new tool
  (server-only tools such as `process_image` never reach the bridge). Anything not on the
  allowlist (edits, selection, viewport, `run_script`) needs a fileKey connected right now, or no
  fileKey with one file open; any other key — a stale or forgotten `unsaved-…` one included — is
  refused with the connected files listed. For a read, an unknown `fileKey` goes to the only
  connected file or the one whose name matches (`matchFile`), with a notice, except an unknown
  `relay-…` key, which is refused. The key of a file that disconnected (`DepartedFiles`: last 64,
  one hour) depends on how it was made (`relaunchCandidates`). A durable key or a `<key>-w…` key
  is answered only by that exact key reconnecting, never by each other and never rerouted, not
  even for a read: the `-w` suffix goes to any second session holding the same stored id, a
  second window **or a copy**, so it proves nothing about the document. Any other key
  (`unsaved-…`, view-only, an older plugin without durability) sends a read only to the one file
  with the same name and editor that connected after it left (by the bridge's event counter, not
  the clock, and each key's first connection counts across reconnects; one opened while it was
  still open never qualifies, and once cache eviction leaves that order unknown the guess is
  declined), with an "assumed to be the same file relaunched" notice. A name matches by
  `matchFileName` (exact displayed name first, then trimmed and case-insensitive; a tie matches
  nothing), shared with Code Connect's filter. Tools that write workspace files from a plugin
  answer (`add_code_connect_map`, and `save_screenshots` whenever a `fileKey` is given) send with
  `exact`, and `exact` with no `fileKey` is refused. A blank or whitespace `fileKey` is refused
  (`BLANK_FILE_KEY`) by every tool schema, the bridge and `/rpc` (the follower forwards it),
  never read as omitted. Every bridge response carries the `fileKey`/`fileName` that answered
  and `matchedBy` (`key`, `name`, `only-file`, `relaunch`), across `/rpc` too; only the bridge
  sets `matchedBy`, the notice and the session, never the plugin. Text matched as a `name` is
  never a Figma file key. `list_files` over `/rpc` carries `departedKeys` beside `data`, so Code
  Connect can tell a departed key (an `unsaved-` session key by `SESSION_KEY_PATTERN`, or a
  `relay-…`/`-w…` key, asks for the URL key; a real key scopes to itself) from an unknown one;
  an unknown relay-made key (`isRelayMadeKey` in `src/types.ts`) is `unknownSession`, never the
  only open file. A durable `relay-…` key is not a session key. **Every key lookup and
  comparison uses the trimmed key** — the bridge's connected, departed, relaunch and exact
  lookups, Code Connect's filter and answering scope, `pinMismatch` and `unconfirmedAnswer` —
  while a name match keeps the caller's own text (exact displayed name first). A reserved relay
  key (`isReservedRelayKey`: `relay-…` or `…-w…`) is never read as a name, in the bridge's
  `matchFile`, Code Connect's filter and `search_design_system`'s `files` alike, even after its
  departure record expires.
  **Only a tool's first request may be
  forgiven.** Every later one goes to the answering key with `{ exact: true }` (`SendOptions`;
  `exact` rides beside the params on `/rpc`, never to the plugin), which refuses before any
  reroute, `relaunchCandidates` included: `sameFileSender` (save_screenshots, Code Connect
  suggestions), `get_design_context`'s assets and screenshot, and search's fan-out over the keys
  it listed. Errors name the file they reached too (`withFile`/`fileOfError`, carried on `/rpc`
  error replies), so a failed first request still pins. Answers and errors also carry the
  answering connection's plugin `session`, and a follow-up pins it (`exactTo(session)`; `session`
  rides beside the params on `/rpc` like `exact`): a key that passed to another session since
  (the original closed, a copy holding the same id connected) is refused. A follower sends a
  pinned request to `PINNED_RPC_PATH` (`/rpc/pinned`, exact + session only), never `/rpc`: an
  older leader elected mid-batch has no such route (404) and would ignore `session` on `/rpc`.
  Every pinned answer is also checked for its key and session before use (`pinMismatch`: in the
  follower, `sameFileSender` and search's fan-out). A `save_screenshots` on `/rpc/pinned` holds
  the request's session from its first export (`sameFileSender`'s `firstSession`). **A follow-up needs both the key and the
  session** (`followUpBlocker`): if the first answer lacks either (a 0.11 leader names no file,
  a 0.12 one no session), the rest are not sent ("Not sent: …"), and `get_design_context`
  returns the tree without its screenshot or assets (its Code Connect mapping still uses the
  answer's key). Search's fan-out
  dispatches against the internal listing (`listConnectedFiles(true)`, `list_files` with
  `sessions: true` on `/rpc`; `list_files` the tool never shows sessions), each file exact to its
  listed session; one listed without a session is skipped. `add_code_connect_map` writes only an
  answer that names its key and session and, for a given `fileKey`, `matchedBy: "key"` on that
  same key (`unconfirmedAnswer`). A second window's generated key (`isWindowKey`,
  `WINDOW_KEY_PATTERN` in `src/types.ts`: a relay id or Figma key, then one or more `-w` plus
  four base36 characters, since an older plugin piled them on repeated re-keys) is exact-only
  even with no departure record, and a departed one is exact-only by its shape even when its
  connection reported no durability. Never
  re-resolve a key client-side with `matchFile` before sending: only the bridge knows which keys
  departed.
- **An image is checked against the decode limit from its header before any decode**
  (`isOverSourceLimit` in `src/image-math.ts`: 32,767 px on a side, 40 million pixels): by the
  image runner's transform and tiles, `fitImage` before it shrinks, `screenshotResult` for every
  format, and `process_image`'s loader.
- **Every image-helper call takes an `ImageRunner.reserve()` place before it loads or receives
  its input**, and releases it in a `finally`: `process_image` before loading the source,
  `get_screenshot` before asking the plugin, `get_design_context` before its screenshot. Each
  queued call holds its whole image in the relay, so the places (`MAX_IMAGE_JOBS`) bound that
  memory; past them the call is refused as busy. A new runner path must do the same.
  `process_image` info reads a path or base64 header only (`loadImageHeader`, 256 KB) and takes
  no place. Base64 is always decoded from `compactBase64` (its data characters only): Node sizes
  a decode's buffer from the string it gets, whitespace included. A step forks its helper only after the previous helper's process exits; only a
  helper with no pid (it never started) ends that wait early. Past `HELPER_EXIT_GRACE_MS` the
  waiting step fails, and the barrier stays until that process exits: never fork beside it.
- **The "relaunch the plugin" advice follows the plugin's error `code`** (`src/older-plugin.ts`,
  used by the bridge and by followers). A plugin from 0.13.0 on marks its dispatcher's refusal
  `unknown-request-type` and every other error `tool-error`; the leader passes the code on
  `/rpc` replies. A reply with no code is from an older plugin or leader, and its refusal text
  counts only for a type in `TYPES_OLDER_PLUGINS_LACK`; add a new request type there when an
  older plugin cannot know it.
- **A duplicate-key newcomer is held for `REKEY_HOLD_MS` (2 s) from its arrival**, unlisted:
  it takes the key at once if the incumbent leaves OPEN in that time, and is re-keyed if the
  incumbent was still alive at the end. **Facts, recorded synchronously in event handlers on
  the monotonic clock (`performance.now()`), never in timers or promise continuations:** when
  the incumbent first left OPEN (`leftOpenAt`, stamped by `watchLeavingOpen`) and when it
  first answered the hold's ping (`answeredAt`, a pong or any message: the frame's arrival,
  stamped by `watchHeard`, which is installed before the parser and heartbeat handler, so a
  parsing stall cannot make an on-time answer late). **One pure decision, `decideHold`:** "file" if the incumbent left OPEN by the
  deadline, or, on a first hold, had not answered by it; otherwise "rekey". `holdDecisionAt`
  is that decision once it can no longer change (due, or the incumbent already left).
  **One exit, `flushHolds(key)`:** a hold ends nowhere else (`close()` only cancels). It runs
  on every event that can change the key's owner (`handleConnection`, `dropConnection` for
  every close, error and heartbeat drop) and on each hold's own deadline timer as the
  fallback. `handleConnection` first takes the arrival time (`cutoff`) and the key's holder,
  before settling anything. A newcomer's retry (same key, same session as a held newcomer)
  joins its hold first (`joinHold`); a session whose hold already ended in a re-key is
  re-keyed again (`rekeyedSessions`, bounded by `MAX_REKEYED_SESSIONS`), never filed. Then
  only holds with deadline ≤ the cutoff are settled, by `decideHold`; the cutoff stays fixed
  however long settling takes (a stalled send). Then a verified reconnect of the captured
  holder's session takes the key, unless a copy was filed in that settlement, even if
  settling dropped the old socket (it may be CLOSING), and the remaining holds move to it;
  only then does the full flush run. A hold keeps every same-session socket as a candidate:
  without a client attempt number the relay cannot order a panel's attempts (a delayed older
  upgrade can arrive last), so it keeps every live attempt. The newest candidate still OPEN
  represents the newcomer at settlement (`representative`); the others are closed silently.
  Every registered hold has a live timer, set only by `armHoldTimer`, which re-arms it for
  the time left (at least 1 ms) when it fires early. The flush decides every decidable hold
  on the key while all are still registered, then
  ends them and applies the decisions in deadline order (`applyHold`), under a per-key
  `flushing` guard so the filings and drops it causes never start another flush; then it
  looks again. `applyHold`: "file" drops the incumbent if it still holds the key, then files
  the newcomer, but a key already given to someone else (an earlier copy) is never taken, so
  that newcomer is re-keyed. A socket that takes the key over from a hold's incumbent (its
  plugin reconnecting) gets the hold moved to it as a re-hold (`moveHoldsTo`, same deadline,
  no answer needed) before the old socket is closed; not an older plugin's session-less socket
  or the newcomer's own session. The incumbent is stamped at registration: Node's ws 8.19.0
  calls the socket's own `close()` when a peer's close frame arrives (`receiverOnConclude`,
  lib/websocket.js lines 1166-1167), so wrapping `close()` and `terminate()` stamps both
  sides; Bun's server socket goes from OPEN straight to CLOSED with 'close', which the
  'close'/'error' fallback stamps. Re-check that line on a ws upgrade. The TCP fallback (a
  FIN/RST without a close frame) stamps only when Node delivers 'close'/'error', which
  event-loop work can stretch: a stamp delayed past the deadline can only re-key a
  legitimate relaunch, conservatively, and never give a copy the durable key. `Bridge.close()` ends
  every hold first (timer and answer listeners go at once), so the closes that follow never
  file a newcomer. A hold leaves `held` only in the flush, never on the newcomer's close.
  The newcomer is sent `relay-pending` when each hold starts or moves, so its panel shows
  Live only on `relay-status`. A replacing connection is filed before the old socket is
  closed, which must find the holds already moved to it. Accepted limit: two newcomers with
  different sessions but the same stored identity cannot be told apart, so deadline order
  decides which is filed. The hand-driven tests ("hold decisions, driven by hand" in
  `bridge.test.ts`) check callback orders against the hold model stated in the seeded,
  randomised run (5000 runs), including that every hold always has a live timer and that no
  newcomer session is sent relay-status after relay-rekey.
- **A plugin's `relay-…` key arrives as `relayKey`; its `fileKey` is a session key**
  (`unsaved-…`) meant for 0.12 leaders, which route by `fileKey` alone and cannot keep two
  copies with one stored key apart. The bridge files the plugin under `relayKey`. A follower
  sends a reserved key (`isReservedRelayKey`) with `exact: true`, so an older leader refuses it
  rather than forgiving it onto the only open file.
- **Every connection has a session.** A plugin before 0.13.0 sends none, so the bridge makes a
  `conn-<uuid>` token for that connection (`legacySession`), which pins follow-ups like any
  session. Such a connection keeps the old behaviour of being replaced by the next socket with
  its key, and the replacement gets a new token.
- **Every PNG the image runner encodes keeps the source PNG's colour chunks**
  (`withColourChunks(out, readColourChunks(source))` from `src/png-colour.ts`): the codecs write
  none, so dropping them reads a Display P3 export as sRGB. A new encode path must do the same.
  JPEG and WebP outputs carry no profile, so screenshot tiles stay PNG. `withColourChunks`
  copies an iCCP only when its ICC data colour space fits the output's colour type (GRAY into
  greyscale, RGB into colour): the encoder writes RGBA, so a grey source's profile is dropped.
- **The dashboard is read-only and same-origin.** `GET /` and `/api/status` (`src/dashboard-http.ts`)
  refuse any `Host` but `127.0.0.1:<port>`/`localhost:<port>` (DNS rebinding), the API refuses
  foreign `Origin` and cross-site `Sec-Fetch-Site`, and every reply carries a strict CSP. Never add
  a route that calls a tool, and never log a call's params or results in `ActivityLog`. The page's
  files live in `server/dashboard/` and are copied into the release by `release.yml`.
- **Follower telemetry is bounded to 256 labels.** Every heartbeat or RPC observation expires
  labels silent for over 60 seconds, then refreshes the current label. At capacity, the least
  recently observed label is evicted (observation order breaks clock ties). The registry prunes on
  observations and reads; the leader also rechecks its panel follower count every five seconds,
  expiring stale entries during idle traffic. Labels are display-only, and telemetry eviction
  never changes follower routing or authentication.
- **A leader keeps running the `dist` it started from.** After touching `schema.ts`, `leader.ts`,
  `bridge.ts` or `election.ts`, restart the client's relay before trusting a live probe.

## Tool descriptions

This server ships no skills, so a tool's description is where an agent learns its rules. Where the
relay is narrower than Figma's own server, **say so in the first sentence** — an overstated
description is a defect. Errors say what to do next ("Open the plugin in the target file and
retry"), not just what went wrong.
