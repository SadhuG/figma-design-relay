# Changelog

All notable changes to Figma Design Relay. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/).

**How versions move.** Finishing a phase of the
[parity plan set](https://github.com/SadhuG/figma-design-relay/blob/main/docs/superpowers/specs/2026-09-01-official-figma-mcp-parity.md) bumps the minor
version. A fix, hardening or tooling change that lands between phases bumps the patch. The server
and the plugin always carry the same version, and `bun scripts/check-version.mjs` (run in CI) fails
if they drift apart or if this file has no entry for them. Work that has landed but not yet been
versioned goes under `Unreleased`.

Versions `0.2.0`–`0.5.0` were assigned retroactively on 2026-09-26. Their tags point at the commit
where each one was reached, but the `package.json` files in those commits still read `0.1.1`,
because nothing bumped them at the time. `0.5.1` is the first version whose `package.json` agrees
with its tag.

Versions `0.9.0`–`0.11.0` have no tag of their own, so their headings have no link. The link for
`0.11.1` compares with `0.8.2` and covers them. `0.15.1` was not released on its own either: it ships
with `0.15.2`, whose link compares with `0.15.0`.

## [Unreleased]

## [0.20.0] - 2027-01-02

Real grids: make them, fill them, and get them back as code.

### Added

- `set_auto_layout` makes and changes grids: `layoutMode: "GRID"` with `gridColumns`, and `gridRows`,
  `gridColumnGap` and `gridRowGap`. Layers fall into the cells, and rows are added as needed unless
  `gridRows` fixes them. It also sets `SPACE_EVENLY` and `SPACE_AROUND`.
- `place_in_grid` moves one layer to a cell, spans it over several, or aligns it in its cell. The other
  layers stay where they are.
- Reads give a grid's tracks, gaps and flow in `autoLayout.grid`, and each layer's cell and span in
  `layout.grid`.

### Changed

- A grid's `autoLayout` no longer lists `gap`, `wrap` and the axis alignments, which do nothing in a grid.
- Calls that make or change a grid, or set even spacing, are refused when the file's plugin or the
  leading relay session is older than 0.20.0, which would drop that part. Quit every AI tool after updating.

### Fixed

- In code output a grid was written as a flex row. It is now CSS grid, or its Tailwind form, with each
  layer's span, cell and alignment. Absolute layers keep their place over or under it, and a component
  mapped with Code Connect sits in a wrapper that holds its cell.
- `find_layers` gave a fixed gap for layers spaced evenly or around; it now says `auto`.

## [0.19.0] - 2027-01-02

Glass stays when an agent edits the shadow.

### Added

- `set_effects`, `create_effect_style` and `update_style` take noise, texture, glass, progressive blurs
  and shaders already in the file, and variables inside an effect.
- `set_pattern_fill` fills or strokes layers with a repeating layer.
- `set_effects` returns `previousEffects`, which it accepts back, and `previousStyleId` when it
  unlinked an effect style.

### Changed

- `set_effects`, and `update_style` with effects, are refused when the file's plugin or the leading relay
  session is older than 0.19.0: its reads leave effects out, so the new list could delete them. Read
  the effects again after updating. Only a 0.19.0 session refuses: one still running an older relay goes
  on writing, so quit every AI tool after updating.

### Fixed

- Reads left out glass, noise, texture and shader effects, hidden effects, the variables in an effect,
  and pattern, video and shader fills, and gave a progressive blur as a plain one. An agent that
  changed one effect and sent the list back deleted the others. All of them are now listed, and a kind the
  relay doesn't know comes as its type and `unsupported: true`.
- `create_image` on an existing layer and `bind_variables` failed beside a pattern fill.
- Values Figma would silently change, such as a glass depth over 100, a second texture or a variable id
  that doesn't exist, are refused with the field named.
- In code output, a pattern, video or shader fill no longer hides the colour beside it, and a colour token
  goes to the fill it is bound to. With an unbound fill beside it, it could go to the wrong one. A bound
  solid fill now says which variable it uses.

## [0.18.0] - 2027-01-02

Look things up without a script.

### Added

- `find_layers` finds layers by name, text or type, in one layer, a page or every page. Without a filter
  it outlines what is inside a layer or page. Each layer comes as one short entry: its id, type, name,
  path, position, size and text, and, with `details: true`, its font, fill, auto layout and main component. It
  only reads, so it works in every editor and doesn't wait behind a running script.

### Changed

- When `run_script` can't take a picture, its line now also says to check that the same file is open: a
  copy of it can take its key.

## [0.17.0] - 2027-01-02

See an edit in the reply that made it.

### Added

- `run_script` takes `screenshot`: up to three node ids, or keys of the object the script returns.
  Pictures of those layers follow the result, so an agent no longer needs a second call to see its
  change. If a picture can't be taken, one line says so and what to call, and the edit still reads as done.

## [0.16.0] - 2026-12-28

Scripts ride out a short connection loss.

### Added

- When Figma can't reach its servers for a moment, a script's lookups on `figma` and
  `figma.variables` (layers, styles, variables, fonts) are tried again after 2 and 5 seconds, for up
  to a minute from the first failure. Until now one such moment ended the script. Calls that change
  something, and methods on a layer or page, are not repeated.

### Changed

- "Unable to establish connection to Figma" now comes with a next step: the code is not the cause,
  what to check in Figma, and to inspect the file before running a script again.

## [0.15.3] - 2026-12-27

The relay server does the same work in half the lines, with the same 101 tools. The plugin is
unchanged.

### Changed

- The server's source went from 24,163 lines to 14,212 and its tests from 29,180 to 12,425: half
  in all (41% of the source, 58% of the tests). In a sample of 318 planted bugs in the code that
  connects to Figma, the shorter test suite catches 81%, the same as the longer one.
- The browser serializer at `/html-to-figma.js` is a third smaller (48 kB to 30 kB).
- `process_image` and `create_connector` describe every parameter in full, for clients that can't
  follow references inside a schema.
- A few error messages read differently: an image, SVG or layers file outside the project folder, a
  file that is a broken link, a Code Connect file that is a link. When a plugin answers one node of
  `get_code_connect_suggestions` badly, the other nodes still get their suggestions.
- Some rare cases behave differently, such as a cancel sent twice for a job the relay lost. The pull
  request lists them all.

### Fixed

- An SVG or layers file that changes while the relay reads it is refused, as images already were.
- Web images: more unusual spellings of private network addresses are refused.

## [0.15.2] - 2026-12-25

Brings the relay level with upstream v0.0.31 (`gethopp/figma-mcp-bridge`, 17 commits since
v0.0.24). Its design system tools now run through this relay's edit queue, undo steps, editor
checks and follower checks.

### Added

- 29 tools, taking the total from 72 to 101. All but the last two work in design files only.
  - Components: `create_component_from_node`, `combine_as_variants`, `create_variant_matrix`,
    `add_component_property`, `edit_component_property`, `delete_component_property`,
    `create_instance`, `set_instance_properties`.
  - Variables: `create_variable_collection`, `update_variable_collection`, `create_variables`,
    `update_variables`, `delete_variables`, `bind_variables`, `set_variable_mode`.
  - Styles: `create_paint_style`, `create_text_style`, `create_effect_style`, `update_style`,
    `delete_styles`, `apply_paint_style`, `apply_text_style`, `apply_effect_style`.
  - Prototypes: `set_reactions`, `set_flow_starting_points`.
  - Layout: `set_node_constraints`, `set_layout_sizing`.
  - Fills: `set_image_fill`, `clear_paints`.
- The plugin window has a **Go to layer** row: paste a node ID and Figma selects that layer and
  scrolls to it, on any page of the file. The window is 24 px taller for it.
- `set_stroke_properties` takes a weight per side (`strokeTopWeight` and the others).
- `get_screenshot` takes a single `nodeId`; `save_screenshots` takes `overwrite` per item.
- `get_design_context` and the node reads show which variable modes a layer pins, which component
  properties drive it, a component's description and its variant properties.

### Changed

- `get_styles` and `get_variable_defs` return more of each style and variable, such as scopes, code
  syntax and the variables a style is bound to.
- Errors from the relay's own checks on a tool's input name the field, not just "Required".

## [0.15.1] - 2026-12-23

The Figma plugin has the same tools, panel and answers in half the source.

### Changed

- The plugin's source went from 16,840 lines to 8,419 and its tests from 18,090 to 9,045.
  Its main script is a third smaller (333 kB to 220 kB). In a sample of 420 planted bugs, the
  shorter test suite catches 81%; the longer one caught 64%.
- A few error messages read differently: a layer that cannot be duplicated, a saved helper that is
  not a function, a script result Figma cannot send. When a call has two mistakes at once, the
  other one may be reported first.

### Fixed

- `create_frame`, `create_text`, `create_shape` and `create_image` no longer leave a stray layer
  behind when a later step of the call fails.

## [0.15.0] - 2026-12-23

Release 4 of the [relay reliability plan](https://github.com/SadhuG/figma-design-relay/blob/main/docs/superpowers/plans/2026-11-02-relay-reliability/00-overview.md):
polish.

### Added

- `script_helpers` saves, lists and deletes reusable script helpers in the file; `run_script`
  takes `use` (up to 5) to load them.
- `find_free_space` returns an empty spot on a page or in a section for a layer of a given size,
  near a layer or below it.
- `file_notes` keeps project notes inside the Figma file (read, append, replace; 20,000
  characters); `list_files` shows `hasNotes`.
- `whoami` reports plan limits the relay has learned from Figma's refusals (variable modes per
  collection).
- The relay serves its own patched copy of html-figma's browser serializer at `/html-to-figma.js`;
  agents no longer bundle it themselves.
- The status page has a Reliability table: per tool, for this session and the last 7 days, calls,
  errors by kind, median and slowest times, answered running, duplicates prevented, cancelled and
  lost jobs, and jobs now running, queued, stalled or lost. The history stays on this machine in
  `~/.figma-design-relay/history.jsonl` (a dev slot uses `history-dev-<port>.jsonl`), capped at
  5 MB; nothing is sent anywhere.

### Changed

- `create_image` uploads each image once per file and reuses it; it can fill an existing layer
  (`targetNodeId`, `replaceFills`); images over 4,096 px are shrunk (EXIF orientation kept), and
  `downscale: false` refuses instead.
- Reads over 150,000 characters (`get_document`, `get_design_context`) come in parts with a
  cursor; a cursor goes stale when the page changes or an edit is running.
- `import_html_layers` loads images (data URLs, workspace files, web addresses; WebP converted),
  keeps the page's stacking order and font weights, and reports CSS it skipped in `skipped`.
  Layer files may be up to 80 MB when most of it is embedded images. Content inside wrappers with
  no box of their own (`display: contents`, `<picture>`) is no longer lost, and a `<picture>`
  brings the version the browser shows.

### Fixed

- A follower's large `/rpc` body is decoded once, so non-ASCII text split across chunks no longer
  breaks.

## [0.14.0] - 2026-12-22

Release 3 of the [relay reliability plan](https://github.com/SadhuG/figma-design-relay/blob/main/docs/superpowers/plans/2026-11-02-relay-reliability/00-overview.md):
script jobs.

### Added

- Long calls (`run_script`, `import_html_layers`, `generate_diagram`, `search_design_system`)
  run as jobs. Past about 170 s the relay answers `running` with a `jobId` instead of timing out,
  keeps the late result, and `get_job` reads, waits for or lists jobs.
- `requestKey` on those tools: repeating a call with the same key returns the first job instead
  of running it twice. The relay forgets a key 30 minutes after its job ended, sooner in a file
  with very many jobs, and whenever the relay restarts. The same key then runs the edit again, so
  make sure the first run has ended and inspect the file before sending it.
- `cancel_job` stops a script at its next call into Figma (a script that pauses about 20 ms
  between batches); a queued job is removed before it starts.
- Scripts receive `relay.progress(done, total, note)`; progress keeps a healthy job alive past
  the wait limit and shows on the plugin panel and the status page.
- Editing calls in one plugin window run one at a time; a later one answers `queued` with its
  position. Two windows of the same file have separate queues.
- Editing jobs report `changes`: the layers they created and removed.
- `server/.smoke/jobs-live.mjs`: a live suite for the job paths, as leader or follower. What needs
  a person (closing or relaunching the plugin, switching pages by hand) is prompted for with
  `--manual`.

### Changed

- A plugin that disconnects mid-job marks its jobs `lost` at once; a reconnect re-attaches a job
  that is still running, and its late answer still lands.
- A job with no progress fails at 15 minutes (a cancel is sent). A report in the last
  2 minutes extends it, to 60 minutes at most, so a long script has to keep reporting.

## [0.13.0] - 2026-11-20

Release 2 of the [relay reliability plan](https://github.com/SadhuG/figma-design-relay/blob/main/docs/superpowers/plans/2026-11-02-relay-reliability/00-overview.md):
daily friction.

### Added

- `process_image` resizes, crops, converts (PNG, JPEG, WebP) and inspects images on the relay
  server with jSquash, so it works with Figma closed; each step runs in a short-lived helper
  process, up to 40 million pixels.
- `fields` on the JSON read tools keeps only the keys an agent asks for.
- `list_fonts` lists installed font families and styles; `run_script` takes `fonts` to preload
  them once before the script runs (`fontsOptional` to carry on without a missing one).
- `check_layout` finds text overflow, overlaps, content outside a clipping frame, missing and
  mixed fonts, empty or zero-size frames, and (with `deep`) hard-coded colours, on up to 5,000
  layers, without a screenshot.

### Changed

- **Breaking for clients that parse `get_screenshot`'s JSON:** it now returns image blocks, not
  the old base64 JSON text. A client or script that reads that JSON must pass `raw: true` to keep
  getting it unchanged.
- `get_screenshot` returns real images sized to fit an agent (2,000 px on the long side,
  1.5 MB each, 5 images or 6 MB per call); a PNG of a very tall or large node can come back as
  labelled tiles (a JPG is one fitted image per node); anything over the call budget, and any single image still over 1.5 MB
  or 2,000 px, is saved as files with one preview: the first image shrunk to fit, else a later
  image that already fits at its own size, else none (the reply says which). `get_design_context`'s
  screenshot passes the same limit: shrunk to fit, or left out with a note.
- `process_image` called through the relay's `/rpc` is refused with a pointer to MCP stdio: it
  runs in the MCP server process and never reaches Figma.
- A file keeps one key across plugin relaunches, Figma restarts and reconnects: the relay stores
  an id in the document, with the file's name beside it. A duplicated file whose name differs from the stored one gets a
  new key, even when the original is closed; a second window of the same file, while the first window's plugin holds the key, takes a session key and writes nothing. Because the name is how a copy is told apart, **renaming a file gives it a new key
  once**, at the next plugin launch. One case cannot be caught, because Figma gives plugins no
  file id that survives a copy: a copy whose name is still the one stored with the copied id can take that key if it connects while no connected plugin holds that key (say, the original is
  closed, or open with its plugin not running), unless the relay remembers giving that run of the plugin its own key. No check can
  tell such a copy apart, since it keeps the original's name, node ids and stored data, and a
  check by a separate call does not hold the key until the edit. So when editing the wrong file
  would matter, ask the user to confirm which file is open, and that no copy of it is, before an edit, by a file key (even one `list_files` just returned) or without one, since an edit with no `fileKey` goes to the only connected plugin. An unknown `relay-…` key is refused with the connected files
  listed. Apart from that copy, a file with a durable key that disconnected is never answered by another document: its own key works again when it relaunches, and while it is closed a call by its key is refused with the
  connected files listed, reads included. A `-w…` session key and the key it extends never stand
  in for each other, since the suffix may mark a copy rather than a second window. 0.12.0's
  read-only reroute to a likely relaunch now applies only to the other keys (`unsaved-…`, a
  view-only file's session key, an older plugin's). `check_layout` and `list_fonts` count as
  reads, so a stale key or a file's name is forgiven for them as for 0.12.0's other reads.
- Long reads and `check_layout` no longer slow down when Figma's tab is in the background.

### Fixed

- A font family in the wrong case is no longer reported as missing: `run_script` names its real
  spelling for the next call to pass. The script still doesn't run unless `fontsOptional: true` is passed.
- Code Connect refuses a relay-made file key and asks for the real one; a lookup scoped to a
  file known only by its `relay-…` key asks for the URL key instead of listing every mapping.
- A tool's later requests (a screenshot after a tree, a batch of screenshots, a multi-file
  search) go only to the plugin session that answered the first; behind an older relay that
  does not name it, they are not sent, and the reply says why. `add_code_connect_map` writes
  only an answer that names its file and session, from exactly the `fileKey` given.
- A second window's `…-w…` key is never rerouted to another file, even after a relay restart.
- An image over 40 million pixels, or over 32,767 px on a side, is refused from its header
  before anything decodes it; `get_design_context` then keeps its tree and notes the screenshot
  was too large to shrink. A very tall frame's tiles are planned within 32,767 px.
- `check_layout` on a selected frame reports what a clipping frame above the selection cuts,
  and no longer calls a selected spacer in an auto-layout frame empty. It measures layers in a
  rotated clipping frame's own coordinates, as polygons. A line, at any angle, is measured along
  its own segment: crossing a clipping frame reads as partly cut, passing beside one (even
  within its bounding box) as entirely outside. A colour style or variable is recommended only for a layer whose whole fill is
  one visible, fully opaque, normally blended, unbound solid paint: a style made of exactly one
  such paint of the same colour, or a variable that resolves to exactly that colour, fully
  opaque, for the layer in its own mode. Any other fill is reported as hard-coded with no
  recommendation, noting a similar style or variable when there is one.
- Screenshot tiles and `process_image` keep a PNG's colour profile (an embedded ICC profile,
  such as Display P3, or its sRGB and gamma chunks), so the colours read as exported. Only PNG
  to PNG keeps it: a JPEG or WebP output carries no profile. A greyscale PNG's grey profile is
  dropped, since the output is always colour and the PNG format allows a grey profile only in a
  greyscale image.
- Code Connect and `search_design_system`'s `files` never read a `relay-…` or `…-w…` key as
  another open file's name, even after the relay has forgotten that key closed.
- A follow-up request pinned to a plugin session is never answered by an older relay leader
  that ignores the pin, and every pinned answer is checked before use.
- Code Connect never forgives an unknown `relay-…` or `…-w…` key onto the only open file, and
  `get_design_context` maps its tree by the answering file's key even behind an older relay.
- A window re-keyed twice keeps one `-w…` suffix.
- A `run_script` that names `fonts` is refused by an older plugin before it runs, instead of
  running without its fonts; a pinned `save_screenshots` keeps its plugin session from the first
  export; Code Connect reads a padded key trimmed, as the relay routes it.
- Image work takes one of three places in line before it holds an image, so a burst cannot fill
  relay memory: `process_image` before it loads a source, `get_screenshot` before it asks the
  plugin, and `get_design_context` before its screenshot. A fourth is refused as busy, to retry
  in a moment (`get_design_context` leaves the screenshot out and still returns the tree).
  Measuring (`info: true`) a file or base64 image reads only its first 256 KB and takes no
  place. Each image helper starts only after the last one has exited, so two never hold their
  memory at once; if one has not exited after 5 seconds, the waiting image fails with a clear
  error rather than start beside it.
- A base64 source of exactly 64 MB is accepted (its `=` padding no longer counts), a PNG with a
  zero width or height is refused as unreadable, and an image helper whose codecs fail to load
  says the install may be incomplete.
- When screenshots fall back to files, a tiled screenshot's preview names its tile and layer
  ("Tile 1 of 5 of 1:9 …") instead of calling it the first image.
- A plugin that connects with a key another connected plugin run already holds (a second window,
  or a copy that still has the name stored with the id; a copy under another name has its own
  key already) takes a window key as soon as it connects, and the
  run that already held the key keeps it and its requests, even when it closes straight
  afterwards or the newcomer has to connect again. That holder is whichever connected first:
  usually the original, but a same-name copy that connected first keeps the key, and the
  original then gets the window key. The one gap: if the newcomer misses that message and the
  holder closes, the newcomer is re-keyed again when it reconnects only while the leader still
  has a record of that run. Without one (another relay took over as leader, or the leader, which
  keeps the newest 1,024 such records, dropped it), the newcomer takes the key (see the same-name copy above). A relaunched file keeps its key. The panel numbers its connection
  attempts, so an old attempt that arrives late never replaces the current connection.
- The "relaunch the plugin" advice is added when the plugin itself refuses the request type
  (the plugin now marks that refusal), not to a script's own error, and reaches calls made
  through a follower, even behind an older leader. An older leader drops the plugin's mark, so
  there the follower goes by the error's text: for a request type an older plugin lacks, an
  error that, once trimmed, starts with "Unknown request type: <that type>" and ends there or
  goes on after a full stop or whitespace gets the advice, even when a script threw it.
  `/rpc/pinned` refuses `list_files`.
- A read by the old key of a view-only file reaches its relaunch through a follower too, as it
  already did on the leader.
- Full-size exports (`save_screenshots`, `raw: true`, SVG, PDF) too large for one message are
  refused with the size, instead of dropping the plugin's connection. Two limits apply: 75 MB of
  exported bytes, and what the reply carries (the base64 and each export's details, such as the
  layer's name), kept 1 MB under the socket's 100 MiB limit. Each refusal reports the size it
  measured.
- SVG and PDF screenshots no longer wait for, or are refused by, a busy image helper.
- Behind a 0.12 relay leader, the plugin connects under a session key, as 0.12 plugins did:
  the file's stored key is sent only to a leader that keeps two open copies apart. A follower
  sends a `relay-…` or window key exactly, so a 0.12 leader refuses it instead of reading
  another open file. A leader older than 0.12 ignores the flag, but it refuses any key it does
  not hold anyway. A 0.12 plugin behind this relay gets a connection token from the leader,
  so `search_design_system`, screenshot batches and Code Connect writes reach its file again.
  Base64 images are measured as the decoder reads them (line breaks and padding are not data),
  wrapped or not, and one with a non-ASCII character is refused.
- The panel shows Live once the relay has filed the plugin, not on connect.
- `run_script` refused in the wrong editor names `run_script`, and with `fontsOptional` a script
  that fails keeps the fonts that did not load in its error.
- `check_layout` compares turned layers by their shape, so parallel rotated layers that do not
  touch are no longer reported as overlapping (a note says so when a frame has too many to
  compare them all that way); keeps the first overlaps in layer order when it
  caps findings; measures a
  rotated layer by its shape against any clipping frame, so one beside the frame reads as
  entirely outside; and a deep check no longer fails when colour variables or styles cannot be
  read, matching against what it could read and saying so.

## [0.12.0] - 2026-11-20

Release 1 of the [relay reliability plan](https://github.com/SadhuG/figma-design-relay/blob/main/docs/superpowers/plans/2026-11-02-relay-reliability/00-overview.md):
quick wins.

### Added

- Agents receive the relay's working rules when they connect (MCP `instructions`): check
  `list_files`, upload images with `create_image`, load fonts once, and treat a timeout as work
  that may still be running.
- Common Figma errors end with a plain "Next step:" (frozen layers, plan mode limits, dynamic
  pages, blocked domains, oversized images, unloaded fonts).
- `list_files` shows the relay's version and each plugin's, and warns when they differ.
- [Agent guide](https://github.com/SadhuG/figma-design-relay/blob/main/docs/guides/agent-guide.md): every tip for working through the relay, each marked
  still needed or fixed.

### Changed

- Each editing call is one undo step in Figma, so one Ctrl+Z removes one call's changes. This
  holds when calls run one after another. Two editing calls that overlap in the same file (two
  agents, or a call sent while a long script is still running) can still share one undo step or
  split one in two; release 0.14.0 makes such calls take turns. A call the editor refuses never
  touches the undo history.
- For a read, a stale `fileKey` or a file's name still finds the file when only one matches,
  and the answer says which file was used. The key of a file that just disconnected reads from
  the one file with the same name and editor that opened since, assumed to be it relaunched.
  Anything that changes the file or the editor (edits, selection, viewport, `run_script`,
  `add_code_connect_map`), or saves screenshots to disk (`save_screenshots` with a `fileKey`), is
  never sent on such a guess: it needs a `fileKey` that is connected
  right now, or no `fileKey` with one file open, and is otherwise refused with the connected
  files listed. A call that makes several requests never mixes two files.
- Image uploads retry twice on Figma's "Unable to establish connection" blips, and report the
  retries. An HTML import has a 150 s deadline, counted by the clock including the time spent
  inside Figma's own calls (parent lookup, uploads, fonts): it is the cutoff for starting any
  new Figma step, and no Figma call is waited on past it. A synchronous step already under way
  finishes, so nothing is left half-made. The 30 s margin to the relay's 3-minute timeout
  covers normal in-flight steps but cannot bound one. A stopped import says how many layers
  were made and to re-run on a smaller fragment. Within the deadline, retry waits share one
  20 s budget; a retry whose wait no longer fits is skipped.
- A timed-out call says the script may still be running in Figma and to inspect before retrying.
- `run_script`'s description carries the speed rules: preload fonts once, don't await inside
  loops, use `create_image` for pictures, keep Figma restored during long scripts.

### Fixed

- Code Connect never writes a file name into a Figma URL.
- `search_design_system` forgives a stale `fileKey`.

## [0.11.1] - 2026-10-24

### Changed

- Every version merged to `main` is published as a GitHub Release by itself: the Release workflow
  now runs on each push to `main`, tags the commit and skips versions that already have a
  release. Manual runs stay dry runs and can never publish from a branch.
- The release archive, `figma-design-relay.zip`, unpacks to one `figma-design-relay/` folder whose
  server already has its runtime dependencies, so it runs with Node alone; `SHA256SUMS.txt` sits
  beside it. The asset name never changes, so
  `releases/latest/download/figma-design-relay.zip` always downloads the newest version.
- README's Quick Start covers requirements, the download, setup for Claude Code, Claude Desktop,
  Cursor, Windsurf and Codex, updating and troubleshooting.

## [0.11.0] - 2026-10-23

### Changed

- The plugin panel wears the Rising sun brand: cream paper, the rising-sun app icon and new
  glyphs, Zen Kaku Gothic New and M PLUS 1 Code. The fonts are bundled (Latin only, about 52 KB),
  since the plugin can reach nothing but localhost; other scripts fall back to the system font.
  The open window grows from 113 to 121 px.

### Added

- The panel follows Figma's light or dark theme, switching live when Figma's changes.
- Dev builds show a Theme row under Relay whose switch overrides Figma's theme for testing
  designs, remembered between launches. The stable build shows and stores none of it, and a dev build's window
  opens at 145 px to fit the row.

## [0.10.1] - 2026-10-19

### Fixed

- Bound follower telemetry to 256 recently observed labels and expire stale labels on heartbeat
  and RPC observations, so memory stays bounded while the dashboard is unused.
- Give dashboard success and error text sufficient contrast in both themes, with a separate
  background and text color for the offline banner.
- Use the relay's IPv4 listening address in the dashboard Quick Start, and preserve the agent
  argument in the activity plan's `sendWithParams` interface and examples.

## [0.10.0] - 2026-10-19

The plugin panel's four "Later" states from Board 10, built after the decisions of 2026-10-19
([plan](https://github.com/SadhuG/figma-design-relay/blob/main/docs/superpowers/plans/2026-10-19-panel-later-states/00-overview.md)).

### Added

- **Sent to your agent** (orange): shown after a tool reads your selection (`get_selection`, or `get_design_context` / `get_screenshot` without a node id), once the agent's working state ends, for 10 s. The Selection row reads "3 nodes · sent just now" while the selection is unchanged, and **Show in canvas** zooms to the nodes that were read.
- **Reading the layer tree… 62%** (purple): real progress for long reads (`get_document`, `get_selection`, `get_node`, `get_design_context`), shown once a read has run half a second. Collapsed: "Syncing 62%".
- **Diagram drawn on this page** (red, FigJam): shown as soon as `generate_diagram` draws, for 60 s or until the agent makes another call. **Select it** selects the new diagram and zooms to it.
- **Leader · 2 followers** (blue): followers name themselves on every call and leader check, and the leader pushes the number heard from in the last minute to the panel. With none, the chip stays "Live on port …". Collapsed: "Leader +2".

### Changed

- Long layer-tree reads now pause briefly every 200 ms so Figma can deliver the progress messages and stay responsive; on a 30,000-layer page a read takes about 10% longer.
- The leader pushes the dashboard's follower count (followers heard from in the last minute) to the panel too.
- The relay only sends its `relay-status` message to plugins that ask for it (`relayStatus=1`), so older plugins are unaffected.

## [0.9.0] - 2026-10-18

### Added

- A read-only relay dashboard at `http://localhost:<port>/`: connected files, recent tool calls
  and follower processes. The status page follows the relay's dev slot, polls every two seconds,
  and ships with release archives.

### Fixed

- Malformed dashboard request targets cannot terminate the relay. Each file's last-call time
  updates as a request is dispatched and survives concurrent completions and activity-log eviction.

## [0.8.2] - 2026-10-18

Merges upstream `gethopp/figma-mcp-bridge` through v0.0.24 (`2c37e6d`), adapted to the relay's
editor gates, follower validation and file safety. Ten new tools: 64 in all.

### Added

- `get_prototype_connections`, `trace_prototype_flow` and `get_node`'s `includePrototype`: read-only prototype inspection with resolved destinations, variables and modes, bounded scans and breadth-first screen traces. Design files only ([guide](https://github.com/SadhuG/figma-design-relay/blob/main/docs/guides/prototypes.md)).
- `create_svg`: SVG markup or a workspace `.svg` file, up to 2 MiB, as editable vector layers in design files ([guide](https://github.com/SadhuG/figma-design-relay/blob/main/docs/guides/svg.md)).
- `distribute_horizontally`, `distribute_vertically`, `align_to_grid`, `place_below`, `place_right_of`, `duplicate_with_offset` and `fit_to_content` for arranging existing nodes ([guide](https://github.com/SadhuG/figma-design-relay/blob/main/docs/guides/layout.md)).
- `set_node_properties` takes `nodeIds` to patch several nodes, checking every node and property before writing any.
- FigJam: `set_text_content` and `set_text_properties` edit sticky and shape-with-text labels; `create_sticky` gains name, parent and wide width; `create_shape_with_text` gains name, parent, rotation, fill, stroke and label font and color; `create_connector` gains free endpoints, chosen sides, name, parent and stroke styling; `create_section` gains parent, background and hidden contents. `characters` is accepted as an alias for `text` on stickies and shapes.

### Changed

- `set_text_properties` now runs in FigJam as well as design files; Slides still refuses it.
- `create_sticky` and `create_shape_with_text` create an empty label when no text is given, instead of refusing.
- FigJam `get_styles` returns the style categories it can read with `notes` naming the rest, and `get_variable_defs` returns an empty list with a `note` when variables are unavailable. Design files still report these failures as errors.
- `set_auto_layout` refuses sections with a reason.
- `validateRpc` strips `nodeIds` as well as `nodeId` from forwarded params; ids still travel on the transport.
- `@figma/plugin-typings` `^1.140.0` in the plugin, and as a server dev dependency for the exhaustive FigJam shape list.

### Fixed

- Prototype descriptions and editor refusals advertise the shipped design-editor scope; latent Dev Mode read gates remain unit-tested.
- SVG source preflight handles DOCTYPE internal subsets, quoted delimiters and comments.
- `duplicate_nodes` and `duplicate_with_offset` keep a copy beside its original. Figma parents the clone of a node on another page under the current page, so copies of off-page nodes used to land on whatever page the user had open (found by the live check).
- `duplicate_nodes` checks every node before its first copy, refuses layers inside an instance (Figma cannot add a copy there) and removes every copy it made if a later one fails, instead of leaving an unreported copy behind. `duplicate_with_offset` refuses instance layers up front too (found by review).
- `create_connector` gives Figma free endpoints on the canvas. They are taken relative to the parent, but were passed through unchanged, so a free end inside a moved, nested or rotated section or frame was drawn in the wrong place (found by review).
- `create_connector` keeps a connector with one node end and one free end in its `parentId`. Figma moves a connector into the closest container its ends share and counted the free end as the page's, so the connector landed on the page; the free end is now anchored to the parent. A connector Figma still places elsewhere — two nodes one section further down, or a node outside the parent — is removed with an error naming where it went (found by the live check).
- `create_shape_with_text` makes a `SQUARE` when no `shapeType` is given, as documented. FigJam gives a new shape whatever was last picked in the toolbar (found by the live check).
- `get_prototype_connections` and `trace_prototype_flow` read each container's children once and stop at the node budget. Figma copies the children array on every read, so a wide page made even a one-node scan quadratic. A lookup that throws instead of rejecting now marks only its own reference, not the whole scan, and `trace_prototype_flow` refuses a section as its start, naming what to pass (found by review).

### Kept from the relay

- Loopback-only leader, private packages and the relay's release workflow; the stable manifest's `[figma, figjam, slides]` editors; the async, reference-resolving serializer; the central capability table in place of upstream's inline FigJam guards.

### Verification

- See [the integration record](https://github.com/SadhuG/figma-design-relay/blob/main/docs/reference/2026-10-18-upstream-relay-live-check.md) for the tested build, automated results and live Figma checks.

## [0.8.1] - 2026-10-18

### Fixed

- Pin remote image connections to their validated DNS answers, check connected peers, and
  revalidate every redirect while preserving HTTPS certificate and hostname verification.

## [0.8.0] - 2026-10-18

### Changed

- The plugin panel is redesigned (Figma "Board 10: Plugin UI, final states"): a light 320 × 113 panel
  that collapses to a 36 px bar. Its rows show the file, the selection ("Nothing selected", "1 node",
  "3 nodes") and the address it dials, with the connection type (`ws://localhost:1994`). The
  footer shows a sun icon for Stable or a plane and an orange "Dev: <slot>" pill for a Dev build,
  plus a status chip and the version.
- One toggle collapses and expands the panel. Its chevron points up while open ("Collapse") and down
  while collapsed ("Expand").
- Reconnecting waits 1, 2, 5, 10, then 30 s between attempts, with a countdown in the chip
  ("Relay lost · retry in 5 s") and a **Retry now** button. The app icon fades while disconnected.
  The chip reads "Connecting…" before the first attempt fails and while redialing after a file
  rename. A handshake that hasn't finished after 5 s counts as a failed attempt.

### Added

- The status chip names the agent calling the plugin: "Claude Code is working", or "2 agents
  working" with the names in its tooltip. The relay reads the name each MCP client sends when it
  connects (`clientInfo.name`), forwards it from followers to the leader, and sends it with every
  request to the plugin. It is used for display only.

### Removed

- The sponsor link and logo in the panel. The README keeps the Hopp credit.

## [0.7.8] - 2026-10-01

### Fixed

- Keep plugin responses scoped to the socket that received the request; ignore malformed responses.
- Release bridge resources when a leader startup loses the port election.
- Validate screenshot, local image and exported asset paths through existing links before filesystem access; allow workspace names beginning with two dots.
- Block private IPv4 addresses encoded as IPv4-mapped IPv6 URLs, and retain image download deadlines through response body consumption.
- Load noncurrent pages before `get_node` serialization, recover file status when the plugin panel mounts, and normalize imported image paints before assigning them.
- Emit closing tags for nonvoid HTML elements and escape designer names in generated attributes and JSX comments.

### Changed

- Share workspace containment checks between asset exports and file tools.
- Include both test suites and version validation in the root `bun run check` command; remove its duplicate plugin type-check.

### Verification

- Automated regression tests and 13 live checks across Design, FigJam and Slides cover the reviewed fixes. File routing, off-page reads, image import, exports and connection recovery were checked against the candidate; see the [project review](https://github.com/SadhuG/figma-design-relay/blob/main/docs/reference/2026-10-01-project-review.md) for results and limits.

## [0.7.7] - 2026-10-01

### Changed

- A Dev plugin's name now carries its port — **Figma Design Relay (Dev: _name_, port _port_)** —
  so Figma's Development menu says which relay each one dials and it can't be mistaken for the
  stable plugin on 1994. See the
  [live verification report](https://github.com/SadhuG/figma-design-relay/blob/main/docs/reference/2026-10-01-dev-name-port-live-check.md).

## [0.7.6] - 2026-09-30

### Added

- Sync upstream through `e8db933`, including `get_layout_tree` for bounded,
  absolute layout geometry. Screenshot calls remain separate and non-atomic;
  masks and painted visibility are not evaluated. The page id identifies the
  root's containing page, including roots outside the current page.

### Fixed

- Preserve the fork's asynchronous serializer, type-checking build and product
  names while merging upstream's plugin build fixes and Figma app clarification.
- Read render bounds only when a node exposes them, so FigJam nodes are supported.

### Verification

- Geometry and follower RPC behavior are covered by automated tests. Design,
  FigJam and Slides paths were also checked live after the merge; see the
  [live verification report](https://github.com/SadhuG/figma-design-relay/blob/main/docs/reference/2026-10-01-upstream-sync-live-check.md)
  for the tested build, cases, results and remaining coverage.

## [0.7.5] - 2026-09-27

`search_design_system` now covers every open design file, closing the last gap in R40.

### Added

- One search covers **every open design file** at once. With several files connected and no
  `fileKey`, it used to refuse; now it asks every design file in parallel and merges the answers.
  FigJam boards and Slides decks are skipped and listed under `files.skipped`.
- `files` narrows a search to the files it names, by name as `list_files` shows it (case ignored)
  or by fileKey. A name that is not open is reported, not an error. `fileKey` still means exactly
  one file.
- Each component appears once. The entry carries `fileKey` and `fileName` and points at the
  **original** when an open file holds it; `alsoIn` lists every other file it appears in, with
  that file's node id. Library variable collections appear once.
- `files.searched` and `files.skipped` say which files answered and why any did not. A file whose
  plugin closed or timed out no longer fails the search; only a search where no file answered does.
  Several files' instance-resolution problems are reported per file as `instanceErrors`.
- A file that timed out is told to retry with a lighter search (no `allPages`, fewer `files`), and
  one whose plugin is older than the server is told to rebuild it.
- Hits with equal scores now list originals before library copies, in a one-file search too; the
  set of hits returned is unchanged. The order `files` lists names in never changes the answer.

### Fixed

- The libraries guide said a search with library access refused falls back to the current page;
  it falls back to local components. 0.7.2's edit to say so never landed.

## [0.7.4] - 2026-09-27

Stable and in-progress builds can now run side by side in Figma.

### Added

- Dev slots. Every feature is built in its own git worktree, and `bun scripts/dev-slot.mjs` gives
  that worktree a plugin name, plugin id and relay port of its own: it shows up in Figma as
  **Figma Design Relay (Dev: _name_)** on a port from 1995–2019, while the main checkout stays
  **Figma Design Relay** on 1994. The plugin build, the server and the smoke harness all read the
  slot, so the two relays never meet.

### Changed

- The stable plugin allows only port 1994. The old "isolated port 1995" recipe, which rebuilt the
  stable plugin for another port, is replaced by dev slots.

## [0.7.3] - 2026-09-27

Phase 6's FigJam and Slides support, run against real Figma for the first time. Every live check
passed once two connector bugs were fixed.

### Fixed

- `create_connector` with `text`, and `generate_diagram` with a labelled edge, failed with
  `Cannot load font family ""`: a new connector has no font until it holds text. The label now
  loads FigJam's default, Inter Medium.
- `create_connector` and `generate_diagram` failed with "Straight connector endpoints may only use
  the CENTER or NONE magnets" whenever the FigJam toolbar was set to straight lines, because a new
  connector takes the line type last picked there. Connectors are now always elbowed.

## [0.7.2] - 2026-09-26

Closes the two places the parity plans delivered less than the spec asked for (R25, R40).

### Added

- `search_design_system` takes `allPages: true` to load and search every page of the file, not
  just the current one. It is opt-in because loading every page is slow on a large file; a
  current-page result's note now suggests it. Searching several connected files in one call is
  still not supported.
- `mainComponent.description` on a serialized instance: the variant's own description, else its
  component set's.

### Fixed

- `get_design_context` now applies all five of R25's hint tiers. React and HTML output carry the
  main component's description and each Dev Mode annotation as `component description:` and
  `annotation:` comments, between Code Connect and tokens. Before, both were dropped, even though
  annotations were already reaching the server.

## [0.7.1] - 2026-09-26

Fixes from the phase 6 code review.

### Fixed

- `generate_diagram` no longer draws a wrong flowchart without saying so. `A --o B --> C` drew
  one edge A→C labelled "o B"; `--o` is now always a circle-ended link. Link text stops at `--`,
  and a bare `--` is not a link, so `A -- a -- B --> C` is refused instead of inventing or dropping
  a node.
- `%%` inside a quoted Mermaid label no longer starts a comment.
- Flowchart node ids such as `End`, `Style` or `Class` are accepted; only Mermaid's own lowercase
  keywords are refused.
- A diagram header, shape or cap named `constructor` or `toString` is refused instead of being
  read as a built-in object property.
- `create_connector` removes the connector if attaching an end or setting the label fails,
  instead of leaving an empty one on the board.
- `create_connector` from a node to itself draws a visible loop instead of collapsing to a point.
- `render_diagram` loads each font once rather than once per shape and label.
- `list_files` no longer lists `dev` as a possible `editorType`, and `import_library_asset` says
  in its first sentence that it runs only in design files.
- A `list_files` leader test could pass or fail depending on when the previous test's socket
  closed.

## [0.7.0] - 2026-09-26

Phase 6 of the parity plan set: FigJam, Slides and diagrams (R43–R50).

### Added

- The plugin runs in FigJam boards and Slides decks as well as design files. `list_files`,
  `get_metadata` and the plugin panel report each file's `editorType`.
- FigJam boards serialize their own node types: sticky text and author, shape-with-text shape,
  code block language, table cells, and connector endpoints (`connector.from` / `connector.to`),
  so a board's topology survives the read.
- `create_sticky`, `create_shape_with_text`, `create_connector` and `create_section` write to
  FigJam boards; `create_section` works in design files too.
- `generate_diagram` draws Mermaid flowcharts, sequence, ER and state diagrams as native FigJam
  shapes and connectors, within a documented subset. Anything outside it is refused with its line
  number and nothing is drawn; a failure part-way removes whatever had been drawn.
- `docs/guides/figjam.md` and `docs/guides/slides.md` state what each editor supports and what it does not.

### Changed

- An editor capability table replaces the Dev Mode write gate. A tool used in the wrong editor is
  refused before it runs, with a message naming the editor it needs and what to do next.

### Removed

- Dev Mode support. Figma does not let one plugin declare both `dev` and `figjam`, so the
  manifest drops `dev` and the `inspect` capability. Every read Dev Mode offered works in the
  design editor. The spec's R43 is amended to record why.

## [0.6.1] - 2026-09-26

Fixes from a review of phase 5.

### Added

- `search_design_system` takes a `limit` (default 50, at most 200) and reports `total` when hits
  were cut.

### Fixed

- `search_design_system` found nothing for a query in a non-Latin script and dropped accented
  letters from names; it now strips only whitespace and ASCII punctuation.
- Search ranking scores a full path query (`button/primary`) as exact and ranks whole words (0.9)
  and word prefixes (0.7) above bare substrings.
- Instance main components are resolved 64 at a time instead of all at once; when a whole batch
  fails, the rest are skipped and `instanceError` says to relaunch the plugin.
- Library errors no longer read `Error: <message>.. The key must…`: plain errors lose the name
  prefix and the next step is joined after a single full stop.
- "You do not have permission to access this library" is no longer misreported as a missing
  manifest permission; only a message naming the manifest or the permission is.
- `get_libraries` with a bad `collectionKey` says where a valid key comes from.
- `search_design_system` and `import_library_asset` no longer claim a local component's key is
  importable; only a remote hit's key is known to be published.

## [0.6.0] - 2026-09-26

Phase 5 of the parity plan set: library reach and identity (R36–R42).

### Added

- `whoami` reports the signed-in Figma user, or `user: null` with an explanation.
- `get_libraries` lists enabled team libraries by their published variable collections, and with
  a `collectionKey` lists one collection's variables with their import keys.
- `import_library_asset` imports a published component, component set, style or variable by key
  and returns its id. It is a write, so Dev Mode rejects it.
- `search_design_system` searches components and instances on the current page and published
  variable collections. It is narrower than Figma's own tool and says so: an empty result is not
  proof a component does not exist. Library components are found through their instances.
- `docs/guides/libraries.md` documents all four, their permissions and their limits.

### Changed

- The plugin manifest requests the `currentuser` and `teamlibrary` permissions, which Figma shows
  on import.
- Permission and plan refusals from Figma come back as errors naming the permission, the plan and
  the next step, rather than Figma's raw message.

## [0.5.1] - 2026-09-26

### Fixed

- `get_code_connect_map` no longer hides every mapping when it is called with an `unsaved-…`
  session key as `fileKey`. A node id mapped in several Figma files is now listed under a new
  `ambiguous` field with its candidates, rather than reported as unmapped.

### Changed

- Versions now move with each phase and are recorded in this changelog. `release.yml` reads the
  version from `package.json` instead of taking it as an input, and uses this file's entry as the
  release notes.

## [0.5.0] - 2026-09-25

Phase 4: Code Connect (R28–R35).

### Added

- `get_code_connect_map`: maps Figma components to workspace components, read from local
  `*.figma.tsx` files.
- `get_context_for_code_connect`: a component's properties and variant axes, for writing a
  mapping.
- `get_code_connect_suggestions`: proposes mappings by matching Figma component names against
  workspace exports.
- `add_code_connect_map`: writes a mapping file into the workspace. It is a local file, not a
  Figma cloud record.
- `get_design_context` lists the Code Connect mappings for the components in the tree it returns.
- Figma node URLs are parsed into a file key and a node id.

### Fixed

- The workspace walk is bounded at 10,000 directories and shared between discovery and suggestions.
- Code Connect never matches against an `unsaved-…` session file key.
- Instances of library components that cannot be matched to a mapping are reported as unmatchable
  instead of being skipped silently.
- `figma.connect` calls the scanner loses track of are reported as errors.
- A symlink is refused as a mapping target.
- Generated mappings use prop names and import paths that parse.
- Regex escapes in the import matchers survive the build.

## [0.4.0] - 2026-09-20

Phase 3: design context v2 (R20–R27).

### Added

- `get_design_context` returns reference code, design tokens, exported assets and a screenshot for
  a node in one call.
- Reference code in React, HTML or CSS, generated from the serialized tree and chosen by a format
  dispatcher.
- Design tokens collected from the tree, emitted as `var(--token)` where a variable is bound.
- Icons and images are exported as files under `assetDir`, which must resolve inside the working
  directory.
- Tool results can carry image content blocks.

### Fixed

- The `get_design_context` node id travels on `nodeIds`, so followers forward it.
- A library lookup that fails falls back to the bare id instead of failing the whole call.
- An icon instance is exported as one asset, not one per path.
- An `assetDir` that escapes the working directory is refused before it is created.
- Reference code reads like real data, not fixture data.

### Changed

- One relay on one port, 1994, everywhere. The sources of port confusion were removed.

## [0.3.0] - 2026-09-19

Phase 2: serializer enrichment (R11–R19). The phase's live verification was recorded on
2026-09-24, after this version was reached.

### Added

- Bound variables and style ids are resolved to their names.
- Component and instance identity, including component property definitions.
- Layout intent, prototype reactions, annotations and export settings.
- `docs/reference/serialized-nodes.md` documents the serialized node shape.

### Changed

- The serializer is async and every call site awaits it.
- `FIXED` layout sizing is treated as the default and omitted.

## [0.2.1] - 2026-09-08

Hardening between phases 1 and 2.

### Security

- The leader binds `127.0.0.1` instead of `0.0.0.0`. `/rpc` rejects any request that carries an
  `Origin` header or a non-JSON content type, so neither other hosts on the network nor web pages
  in the browser can drive the relay.

### Added

- The plugin window can collapse to a title bar (merged from upstream).
- CI runs the plugin type-check, both test suites and both builds on every push.

### Fixed

- `run_script` results serialize `Variable` and other objects whose fields are prototype getters.
- The plugin's seven outstanding type errors are cleared.
- URLs and wording left behind by the rename are repaired.

### Changed

- Nothing is published to npm. The GitHub Release is the only distribution channel.
- Line endings are pinned to LF with `.gitattributes`.
- Workflows moved off the Node 20 action runtimes.

## [0.2.0] - 2026-09-07

Phase 1: `run_script`, the Plugin API escape hatch (R1–R10). The first version of this fork.

### Added

- `run_script` runs JavaScript against the Figma Plugin API, with JSON-safe results. It is not
  atomic: a script that throws part-way leaves its earlier changes in the file.
- `bun test` harnesses for the server and the plugin.
- A live smoke-test harness in `server/.smoke/`.

### Changed

- Renamed from Figma MCP Bridge to Figma Design Relay.
- The Dev Mode write gate takes the editor type as a parameter, so it can be unit-tested.

## [0.1.1]

The upstream `@gethopp/figma-mcp-bridge` code this fork started from.

[Unreleased]: https://github.com/SadhuG/figma-design-relay/compare/v0.20.0...HEAD
[0.20.0]: https://github.com/SadhuG/figma-design-relay/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/SadhuG/figma-design-relay/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/SadhuG/figma-design-relay/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/SadhuG/figma-design-relay/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/SadhuG/figma-design-relay/compare/v0.15.3...v0.16.0
[0.15.3]: https://github.com/SadhuG/figma-design-relay/compare/v0.15.2...v0.15.3
[0.15.2]: https://github.com/SadhuG/figma-design-relay/compare/v0.15.0...v0.15.2
[0.15.0]: https://github.com/SadhuG/figma-design-relay/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/SadhuG/figma-design-relay/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/SadhuG/figma-design-relay/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/SadhuG/figma-design-relay/compare/v0.11.1...v0.12.0
[0.11.1]: https://github.com/SadhuG/figma-design-relay/compare/v0.8.2...v0.11.1
[0.8.2]: https://github.com/SadhuG/figma-design-relay/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/SadhuG/figma-design-relay/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/SadhuG/figma-design-relay/compare/v0.7.8...v0.8.0
[0.7.8]: https://github.com/SadhuG/figma-design-relay/compare/v0.7.7...v0.7.8
[0.7.7]: https://github.com/SadhuG/figma-design-relay/compare/v0.7.6...v0.7.7
[0.7.6]: https://github.com/SadhuG/figma-design-relay/compare/v0.7.5...v0.7.6
[0.7.5]: https://github.com/SadhuG/figma-design-relay/compare/v0.7.4...v0.7.5
[0.7.4]: https://github.com/SadhuG/figma-design-relay/compare/v0.7.3...v0.7.4
[0.7.3]: https://github.com/SadhuG/figma-design-relay/compare/v0.7.2...v0.7.3
[0.7.2]: https://github.com/SadhuG/figma-design-relay/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/SadhuG/figma-design-relay/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/SadhuG/figma-design-relay/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/SadhuG/figma-design-relay/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/SadhuG/figma-design-relay/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/SadhuG/figma-design-relay/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/SadhuG/figma-design-relay/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/SadhuG/figma-design-relay/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/SadhuG/figma-design-relay/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/SadhuG/figma-design-relay/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/SadhuG/figma-design-relay/releases/tag/v0.2.0
