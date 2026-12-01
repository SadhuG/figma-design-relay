---
paths:
  - "server/**"
---

# Server rules

## Landmarks

- `server/src/schema.ts:927` — `toolInputSchemas`, the advertised MCP input shapes.
- `server/src/schema.ts:1477` — `rpcToArgs`, typed `Record<ToolName, …>`. **Adding a key to
  `toolInputSchemas` without its mapper here is a compile error.** That is deliberate; do not work
  around it.
- `server/src/schema.ts:1578` — `validateRpc`, the follower → leader guard.
- `server/src/tools.ts:288` — `registerTools`; `:1410` — `renderResponse`, the shared handler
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
- **Handlers that rewrite their payload validate a wire schema.** `create_image`, `import_html_layers`
  and `create_svg` resolve `source` on the server and send `imageBase64` / `layers` / `svgText`;
  `rpcInputSchemas` checks that shape. `create_svg` goes through `src/svg.ts`: workspace-contained,
  one descriptor, at most `MAX_SVG_BYTES` (2 MiB) read, never a URL.
- **The relay's `fileKey` is usually not a Figma file key.** `figma.fileKey` is exposed only to
  private plugins, so this plugin connects under a document key starting `relay-` (a second window adds a session-only `-w…` suffix). Anything needing
  the real key (a Code Connect URL, matching a mapping) treats `relay-…` as unknown
  (`pickFigmaFileKey`) and lets the caller pass the key from the file's URL, as
  `add_code_connect_map`'s `figmaFileKey` does.
- The bridge times out a request after **180 seconds** (`src/bridge.ts`).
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
  the user may) is noticed by the next call or dashboard poll (`noticeDeletion`, one
  `existsSync`), and the in-memory history starts over with it. A tracked call answered `running` writes a
  `running: true` line, then one more when its job ends (`CallFinish.jobEnded`), timed from the
  call's start; a job that ends lost carries `lost: true`, even if its late answer arrives. A
  relay that stops while a job runs leaves its `running` line with no closing line. Cancelled
  calls count as calls but are left out of the median and slowest.
  - **What is and isn't recorded.** `list_files` and `get_job` never reach `sendWithParams` and
    aren't recorded. A user's `cancel_job` is recorded under `cancel_job` (it is a real call to
    the plugin); the relay's own `cancel_job` when a job hits its ceiling is not (`record: false`).
    `save_screenshots` appears as one `get_screenshot` call per item, not under its own name. `windows()` caches its answer until a call is recorded or the minute turns.
  - **One outcome per user call, failures before dispatch included** (`src/call-record.ts`).
    The SDK's own schema refusal (`create_image {}`) happens before any handler, so
    `recordSchemaRefusals` wraps the SDK server's `validateToolInput` and records it as
    `validation`; `call-record.test.ts` drives a real SDK server and fails if that method moves.
    `registerTools` wraps every handler: a call that ends in an error with no recorded send
    (bad arguments, a missing image source, a version refusal, a failed `save_screenshots`
    before its first item) is recorded once under the tool's name, with `localErrorKind`
    (`classifyError`, but never `plugin`: nothing reached the plugin). `list_files`, `get_job`,
    `process_image` and `get_code_connect_map` stay unrecorded (`UNRECORDED_TOOLS`).
    create_image's hash try is sent with `record: false` and records its own outcome once
    (`recordOutcome`); an `image-missing` resend is the one recorded send. **Only the leader
    process records these**: `Node.startCall` returns nothing on a follower, so a follower's
    local failures are not counted, and a follower's hash try plus its resend reach the leader
    as two recorded `/rpc` calls.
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
  on `/rpc/v15` (`GUARDED_RPC_PATH`), which a current leader serves exactly like `/rpc` and a
  0.14 or older leader answers 404 before dispatch, so a leader swap between the lookup and the
  send can't strip the parameter; the follower turns the 404 into a `validation` refusal.
  (Release 3's `/rpc/jobs` stays for 0.14 keyed calls when its branch merges.) A checked call goes to the checked file's own key (`boundKey`), and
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
  same-origin. A refusal says to use a script tag, not fetch (`serializerRefusal`).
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
