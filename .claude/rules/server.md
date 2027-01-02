---
paths:
  - "server/**"
---

# Server rules

## Landmarks

- `server/src/schema.ts:768` — `toolInputSchemas`, the advertised MCP input shapes. Its keys are
  `ToolName`: a tool without a line in `TOOL_DESCRIPTIONS` (`tool-descriptions.ts`) is a compile
  error.
- `server/src/schema.ts:1956` — `wireSchemas`, for the tools whose handlers rewrite the agent's input;
  `:2042` — `validateRpc`, the follower → leader guard.
- `server/src/tools.ts:91` — `registerTools`. A tool with no entry in its `handlers` table is
  forwarded to the plugin as it is (`forward`); `renderResponse` turns a `BridgeResponse.error` into
  an MCP error result.
- `server/src/testing/harness.ts` — the tests' fake node, fake plugin and real relay on a free port.
  Use it rather than writing sockets by hand.
  `testing/live.ts` adds a relay per test on a clock the test moves. For a call that waits on a live
  socket use the harness's `errorOf`, not `expect().rejects`, which crashes Bun 1.4.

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
  params. `src/rpc.test.ts` runs every tool's call through `validateRpc` to simulate the
  hop, but a new node-addressed tool still needs one live probe through a follower.
- **`relay-settled { jobId }` goes only to panels that dialled `settledAcks=1`.** The panel keeps
  each tracked job's answer (before sending it) until this frame says the relay settled the
  job, and resends kept answers on every reconnect. An older panel would read any unknown frame
  as a request, so never send it, or another new frame type, without the panel asking for it.
- **A call carrying `requestKey` goes to `/rpc/jobs`, not `/rpc`** (`RPC_JOBS_PATH`, same
  handler and guards). A leader from before jobs has no such route and answers 404 before
  dispatching, where its `/rpc` would strip the key and let a retry run twice; the follower
  turns that 404 into a restart instruction. Keep any new job-only param on that route. A keyed
  call that is also pinned goes there too: the bridge holds its `exact` + `session`, as on
  `/rpc/pinned`.
- **A new option an older peer would silently ignore gets its own wire request type.** A
  `run_script` with `fonts` is sent as `RUN_SCRIPT_FONTS` (`run_script_fonts`): an older plugin
  refuses it ("Unknown request type", with the older-plugin advice) before running anything,
  and an older leader forwards it untouched. `validateRpc` checks it with `run_script`'s schema
  (`publicToolName`); `reads.ts` and the plugin's capability table list it.
- **Handlers that rewrite their payload validate a wire schema.** `create_image`, `import_html_layers`
  and `create_svg` resolve `source` on the server and send `imageBase64` / `layers` / `svgText`;
  `wireSchemas` checks that shape. `create_svg` goes through `src/svg.ts`: workspace-contained,
  one descriptor, at most `MAX_SVG_BYTES` (2 MiB) read, never a URL. `process_image`'s
  `source.path` reads the same way (both use `readWorkspaceFile` in `src/workspace-path.ts`): one open, an
  identity check after it, a read bounded by the descriptor's size under the 64 MiB cap, and a
  re-check of the path after the read (dev/ino, size, mtime). Node has no openat/O_BENEATH, so a
  directory swapped and swapped back around the read is the residual, accepted race.
- **Replace files only through `replaceWorkspaceFile`** (`src/workspace-path.ts`; `save_screenshots`
  with `overwrite: true`): it opens a new temporary file beside the target, checks that the open
  file is the one inside the workspace, writes it, then renames it. Accepted residual: another
  user who can swap that folder several times during the save, or hard-link the temporary file.
  Any local program can ask for it over `/rpc`, as it can ask for `run_script`.
  The new file keeps the old mode bits, not its group or ACL. Every other write stays exclusive
  (`wx`).
- **The relay's `fileKey` is usually not a Figma file key.** `figma.fileKey` is exposed only to
  private plugins, so this plugin connects under a document key starting `relay-` (a second
  window adds a session-only `-w…` suffix). The id is stored with the file's name and replaced
  when the name differs or is missing, so a duplicate or a rename gets a new key; a copy
  with the same id and exactly the same name still takes the original's key when no open session
  holds it and the leader does not remember re-keying that run (a replacement leader forgets) —
  no public plugin API can tell them apart. Anything needing
  the real key (a Code Connect URL, matching a mapping) treats `relay-…` as unknown
  (`answeringScope` in `src/code-connect/file-key.ts`) and lets the caller pass the key from the file's URL, as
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
  `relay-…` key, which is refused. The key of a file that disconnected (`Connections` in `src/connections.ts`: last 64,
  one hour) depends on how it was made (`relaunched`). A durable key or a `<key>-w…` key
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
  an unknown relay-made key (`isRelayMadeKey` in `src/types.ts`) is `unknown-session`, never the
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
  reroute, the relaunch guess included: `sameFileSender` (save_screenshots, Code Connect
  suggestions), `get_design_context`'s assets and screenshot, and search's fan-out over the keys
  it listed. Errors name the file they reached too (`withFile`/`fileOfError`, carried on `/rpc`
  error replies), so a failed first request still pins. Answers and errors also carry the
  answering connection's plugin `session`, and a follow-up pins it (`{ exact: true, session }`; `session`
  rides beside the params on `/rpc` like `exact`): a key that passed to another session since
  (the original closed, a copy holding the same id connected) is refused. A follower sends a
  pinned request to `PINNED_RPC_PATH` (`/rpc/pinned`, exact + session only), never `/rpc`: an
  older leader elected mid-batch has no such route (404) and would ignore `session` on `/rpc`.
  Every pinned answer is also checked for its key and session before use (`pinMismatch`: in the
  follower, `sameFileSender` and search's fan-out). A `save_screenshots` on `/rpc/pinned` holds
  the request's session from its first export (`sameFileSender`). **A follow-up needs both the key and the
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
  `process_image` info reads a path or base64 header only (`loadImage`'s `headBytes`, 256 KB) and takes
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
- **Who gets a key is decided once, on arrival** (`connectionDecision`). A newcomer whose key
  another session holds on an open socket is a second copy or window: it is sent `relay-rekey`
  at once and closed, never listed, and takes a `-w…` key. A key with no open socket goes to the
  newcomer, a relaunch: Figma closes a file's old plugin run before it starts the new one, and a
  closing socket is no longer open. **Never make the newcomer wait to see whether the holder
  leaves.** An earlier build of 0.13.0 held it for 2 s; that handed a copy the original's key when the
  original closed inside the wait, and in every logged live relaunch the old socket had
  already closed before the new one connected. An old
  socket that died without a close keeps the key until the heartbeat drops it, and a relaunch
  meanwhile is re-keyed, which is safe. A run told to re-key is remembered (`rekeyedRuns`) and re-keyed
  again if it dials that key after missing the frame; the memory is the leader's own, so a
  leader that takes over in that moment falls under the accepted limit below. A panel numbers its connection attempts (`attempt`,
  going up within a run), so an older attempt that arrives after a newer one is closed
  (`obsolete`) instead of replacing it. Accepted limit, the same as for a copy opened later: a
  copy with the original's exact name that first connects while the original is not connected takes
  the original's key, since no public plugin API can tell them apart.
- **A plugin's `relay-…` key arrives as `relayKey`; its `fileKey` is a session key**
  (`unsaved-…`) meant for 0.12 leaders, which route by `fileKey` alone and cannot keep two
  copies with one stored key apart. The bridge files the plugin under `relayKey`. A follower
  sends a reserved key (`isReservedRelayKey`) with `exact: true`, so an older leader refuses it
  rather than forgiving it onto the only open file, and with `exactForKey: true`, so a current
  leader applies its own rules instead and both entry points answer alike.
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
- **The call history (`src/history.ts`) is a local file and best-effort.** The leader appends one
  JSON line per finished call — `{ at, tool, ms, errorKind?, duplicate?, running?, cancelled?,
lost?, version }`, never params, results or error text — to `~/.figma-design-relay/history.jsonl`
  on 1994 and `history-dev-<port>.jsonl` on any other port, capped at 5 MB (the newest half is
  kept). A failed write never fails a call; it stays in `lastError` until a write succeeds again,
  and a failed trim is retried at most once a minute (appends keep landing meanwhile). A failed
  read is its own warning: it stays until a read succeeds (retried at most once a minute) and no
  rewrite happens while the file is unread. A file deleted while the relay runs (README says
  the user may) is noticed by the next call or dashboard poll (one `existsSync`
  in `load`), and the in-memory history starts over with it. A tracked call answered `running` writes a
  `running: true` line, then one more when its job ends (`CallFinish.jobEnded`), timed from the
  call's start; a job that ends lost carries `lost: true`, even if its late answer arrives. A
  relay that stops while a job runs leaves its `running` line with no closing line. Cancelled
  calls count as calls but are left out of the median and slowest.
  - **What is and isn't recorded.** `list_files` and `get_job` never reach `sendWithParams` and
    aren't recorded. A user's `cancel_job` is recorded under `cancel_job` (it is a real call to
    the plugin); the relay's own `cancel_job` when a job hits its ceiling is not (`record: false`).
    A tool that sends several requests counts once: the first recorded one stands for the call,
    under the tool's name (`SendOptions.historyAs`), and the rest are only in the activity list
    (so `save_screenshots`' row carries its first item's time and outcome). The exception is
    `search_design_system`, one job and one count per file searched. A 0.14 follower sends no
    `historyAs`, so its tools still count per request until it restarts. `windows()` caches its answer until a call is recorded or the minute turns.
  - **One outcome per user call, failures before dispatch included** (`src/call-record.ts`).
    The SDK's own schema refusal (`create_image {}`) happens before any handler, so
    `hookSchemaRefusals` wraps the SDK server's `validateToolInput` and records it as
    `validation`; `outcomes.test.ts` drives a real SDK server and fails if that method moves.
    `registerTools` wraps every handler: a call that ends in an error with no recorded send
    (bad arguments, a missing image source, a version refusal, a failed `save_screenshots`
    whose every item is refused before its export, on the leader's own `/rpc` too) is recorded once under the tool's name, with `localErrorKind`
    (`classifyError`, but never `plugin`: nothing reached the plugin). `list_files`, `get_job`,
    `process_image` and `get_code_connect_map` stay unrecorded (`UNRECORDED_TOOLS`).
    create_image's hash try is sent with `record: false` and records its own outcome once
    (`recordOutcome`); an `image-missing` resend is the one recorded send. **Only the leader
    process records these**: `Node.startCall` returns nothing on a follower, so a follower's
    local failures are not counted. A follower's hash try is recorded by the leader unless the
    plugin answers `image-missing`: that one is `interim`, and the resend is the call.
- **Newer parameters are checked against the peers before sending** (`versions.ts`
  `RELAY_FEATURES`). An older plugin ignores `create_image.targetNodeId` (it makes a
  rectangle) and an older leader strips it and `run_script.use` in validation, so the handler
  reads the target file's `pluginVersion` and the leader's `serverVersion` (`list_files`) and
  refuses with what to relaunch or restart. A guarded call whose file can't be resolved (no
  file, several and no fileKey, a key matching none) or whose leader reports no version is
  refused too, never sent on hope; a plugin or leader too old for image hashes just
  gets bytes. The leader's `/rpc` answers carry `errorKind` for the errors it made itself, and
  the follower tags its thrown errors with it (`validation` for a 400, `timeout` or
  `not-connected` when the leader can't be reached), so a caller can tell an unknown outcome
  from a plugin's refusal. create_image resends bytes only after the plugin's structured
  `code: "image-missing"` (on the response, carried over `/rpc` and onto a follower's thrown
  error) or a validation refusal, never on error text (a routing notice can name a file
  "image-missing") and never after a timeout or disconnect. A routing notice keeps the
  error's kind and code. Guarded calls skip the bridge's forgiving lookup: a supplied fileKey
  must be a connected file's exact key (a name or typo is refused with the files listed, never
  rewritten), and an omitted one binds only when exactly one file is connected; a hash goes
  only to an exact key. A paged read's `cursor` is one of these parameters too: a 0.14 leader's
  schema drops it and an older plugin ignores it, so the "next part" would quietly be the first
  part; the bridge refuses it on an older socket (read again without a cursor, or relaunch).
  A follower sends every call with such a parameter (`requiredFeature`)
  on `/rpc/v15` (`GUARDED_RPC_PATH`), `/rpc/v15.2` for one added in 0.15.2, `/rpc/v20` for
  grids and even spacing, or `/rpc/v19` for effects (`GUARDED_PATHS` in `follower.ts`; replacing a list needs it whatever the list holds, since an
  older plugin's reads left effects out), which a current leader serves exactly like `/rpc` and a
  leader older than that answers 404 before dispatch, so a leader swap between the lookup and the
  send can't strip the parameter; the follower turns the 404 into a `validation` refusal.
  (Release 3's `/rpc/jobs` stays for 0.14 keyed calls when its branch merges.) A checked call goes to the checked file's own key, and
  the bridge refuses it again on the socket itself when that plugin is too old
  (`socketRefusal`, a `validation` rejection before dispatch).
  - **"Lost (last 30 min)" on the dashboard** is the number of jobs the relay still holds in the
    `lost` state, connected file or not: a job whose plugin went away with the outcome unknown.
    The relay forgets finished jobs after about 30 minutes, so older ones drop off; the per-tool
    Lost column and the history keep the count.
  - **Error kinds come from the source, not the text.** The bridge tags each error it makes
    (`relayError`: timeouts, disconnects, `Bridge closed`, ceilings, no or several files, the
    requestKey clash) and the leader tags `/rpc` validation failures. A plugin's answer is always
    `plugin`: a user script's own "Invalid fill" or "timed out" must not count as the relay's.
    `classifyError` only reads untagged relay-made text.
  - Tool names are stored as at most 64 characters; `/rpc` logs a validation failure under the
    tool's name only when it is a schema key (`rpcToolLabel`), else `unknown`.
  - Only `index.ts` passes a real path (through `Node`): a `Leader` built without `history` writes
    nothing, and tests use `mkdtemp` folders only.
- **`/html-to-figma.js` deliberately answers cross-site script loads.** A page the agent drives
  loads the serializer with `<script src>` or Playwright `addScriptTag`, which sends no `Origin`,
  so the route keeps the dashboard's Host and Origin checks but skips the `Sec-Fetch-Site` one.
  Accepted cost: any web page can tell that a relay is running by probing 127.0.0.1:1994–2019
  for the script. The file is static and reads nothing from the relay; every other route stays
  same-origin. A refusal says to use a script tag, not fetch (`dashboard-http.ts`).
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
