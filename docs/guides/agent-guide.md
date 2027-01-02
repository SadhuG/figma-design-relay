# Working through the relay: an agent guide

Tips that cost time the first time round, grouped by the job you are doing. The relay tells you
the essentials when you connect (`RELAY_INSTRUCTIONS`); this page holds the detail and the
workarounds. Per-tool contracts live in the other guides, linked where they apply.

Every tip carries a mark:

- **fixed in vX.Y.Z**: the relay now does the right thing or says what to do, from that version on.
  The tip explains the behaviour so you can rely on it.
- **still needed**: the relay does not cover this yet. The tip gives today's workaround. Each
  release that changes a tip updates its mark.

## Start of every session

- **Call `list_files` first.** It lists each file whose relay plugin is connected, its editor type (design, FigJam, Slides)
  and the relay's version and each file's plugin version, with a warning when they differ.
  _fixed in v0.12.0_
- **File keys last across restarts, with limits.** The plugin saves a `relay-…` id inside the
  document, so the key survives a plugin or Figma restart, and a key copied from a figma.com link
  does not match it. A file that cannot store an id (view-only, with no id already stored under its name) gets a session-only `relay-…` key. A plugin that connects with a key another connected plugin run already holds (a second window, or a copy that still has the name stored with the id) gets a session-only window key (that key plus `-w…`); a copy under another name gets its own key instead (durable, unless it cannot store an id, as above). `list_files` marks both and says which. The second window never writes the document, and a key that is session-only stops
  working when its plugin closes. The plugin also stores the file's name beside the id: Figma
  copies that data into a duplicate, so a file whose name no longer matches the stored one is
  treated as a possible copy and gets a new key, even when the original is closed. The trade-off:
  **renaming a file gives it a new key once**, at the next plugin launch, and a key saved before
  the rename stops reaching it (a copy that still has the old name can take that key). **One case cannot be caught:** Figma gives plugins no file id that
  survives a copy (`figma.fileKey` is only for private plugins), so a copy whose name is still the one stored with the copied id can take that key if it connects while no
  connected plugin holds that key (say, the original is closed, or open with its plugin not running), unless the relay remembers giving that
  run of the plugin its own key. No check can tell such a copy from its original: a duplicate
  keeps the original's name, node ids and stored data, and plugins get no file id to compare, so
  matching the name in `list_files` or finding a node you expect proves nothing. So when editing the
  wrong file would matter, ask the user to confirm which file is open, and that no copy of it is,
  before editing, by a file key (even one `list_files` just returned) or without one: an edit
  with no `fileKey` goes to the only connected plugin, which may be the copy. _still needed_ (a platform limit). The plugin's first save
  of a file's id is its own undo step, so pressing Ctrl+Z right after the very first launch in a file erases it: the file gets a new key
  at the next launch, and the old key is then refused with the connected files listed. Nothing
  else is affected. Call `list_files` again whenever a key stops working. _fixed in v0.13.0_
  for keys surviving a restart.
- **A wrong key is routed only when that is safe.** _fixed in v0.12.0_ for the common slip,
  **for reads only**: an unknown `fileKey`, a file name, or a figma.com key goes to the only open
  file, or to the one whose name matches, and the reply carries a notice saying so. Anything that
  changes the file or the editor (an edit, `run_script`, `set_selection`,
  `scroll_and_zoom_into_view`, `add_code_connect_map`) is never sent on a guess, not even to the
  only open file: pass a `fileKey` that `list_files` shows right now, or leave `fileKey` out when
  one file is connected (see the copy limit above before an edit that matters). An empty `fileKey` (`""` or spaces) is refused, never read as left out. A
  wrong key is refused with the connected files listed. Two kinds of key are
  never guessed at, even for a read. A `relay-…` key the relay has never seen, or a second
  window's `-w…` key it has never seen (say after a relay restart), names a document or window
  that is not open, so the call is refused and lists the connected files. The key of a file that
  disconnected in the last
  hour is answered only by that same key coming back: a document's own `relay-…` key, or a
  second window's `-w…` key, never stands in for the other, because a `-w…` key may belong to a
  copy of the file rather than another window of it; such a key is never rerouted, not even for
  a read. Any other key (a view-only file's session key, or an older plugin's `unsaved-…` key) is
  treated more loosely: a read may go to the one file with the same name and editor that opened
  since, assumed to be the same file relaunched, and the notice says so. A document's own `relay-…` key comes back unchanged when you relaunch the plugin, so it just
  works again. Otherwise the call is refused, names the file to relaunch the plugin in and lists
  the connected files. Only a call's first request is ever routed this way: a tool that asks
  several times (assets and a screenshot after a tree, a batch of screenshots, a multi-file
  search) sends the rest only to the file, and the plugin session in it, that answered first. It
  does not send them if that file closed, a copy took its key, the first request never reached
  a file, or an older relay did not say which file and session answered; the reply says why. A
  call never mixes one file's answers with another's. _fixed in v0.13.0_ for the `relay-…`
  rules.
- **Read `file_notes` when a file has them, and append at the end.** `file_notes` keeps short text
  notes inside the Figma file (20,000 characters at most) so the next session, or another agent,
  knows what was built and what is left. When `list_files` shows `hasNotes: true` for a file, read
  them first; a file without notes needs no call. When you finish, append what you built and what
  remains. Each entry carries the time and your client
  name. They are not Figma comments, and people do not see them in the file. An undo in Figma
  can leave `hasNotes` stale until the plugin next reports it, so when it matters, `file_notes`
  with `action: "read"` is the check. Notes belong to one
  plugin: the stable plugin and a Dev plugin keep separate notes, so a Dev build starts with none.
  Reading works in Dev Mode; append and replace do not. If an append would pass the limit it is
  refused with the current size: call `replace` with a shorter rewrite. _fixed in v0.15.0_
- **Use whichever Figma server is connected this session.** The upstream bridge and this relay
  expose most of the same tool names, but not all of them: the relay adds tools and options the
  upstream server lacks (for example `process_image`, which runs on the server without Figma, and
  `search_design_system` across several files), and some tools differ in detail. Check the tool
  list before you rely on one. _still needed_ (a fact about setup, not a bug)
- **Write tools do not run in Dev Mode.** See the capability notes in [`layout.md`](layout.md)
  and [`slides.md`](slides.md) for each editor. _still needed_

## Building layouts

- **Use a dedicated tool when one exists** (`create_frame`, `set_auto_layout`,
  `set_node_properties`, the placement helpers in [`layout.md`](layout.md)). Reach for
  `run_script` only for what they cannot do. _fixed in v0.12.0_ (the instructions say so)
- **Each editing call is one undo step.** A designer can undo a whole call with one Ctrl+Z, so
  prefer one batched call over many small ones. _fixed in v0.12.0_ Calls sent to one
  `fileKey` queue up, so each keeps its own undo step (the exceptions: a released script, see Queueing
  below, and a script that calls `figma.commitUndo()` itself). Two windows of the same file have separate queues: edits sent to both at once
  can share or split undo steps, so inspect the file before undoing. _fixed in v0.14.0_
- **Find a clear spot before placing a new frame.** Call `find_free_space` with the size you need, then pass its `x` and `y` (or `relativeX`/`relativeY` with a section as `parentId`) to `create_frame`. It only reads. _fixed in v0.15.0_
- **Scripts are not atomic.** If one throws or times out halfway, its earlier edits stay. Return
  the ids of everything you create, and clean up by id. See [`run-script.md`](run-script.md).
  _fixed in v0.12.0_ (documented; no rollback exists in Figma)
- **Style setters must be async.** Under dynamic-page access the sync setters throw. Use
  `setFillStyleIdAsync` and the other `…Async` variants. _fixed in v0.12.0_ (the error now ends
  with a "Next step:" hint)
- **"object is not extensible"** means that property does not exist on that node type. For
  example, text nodes have no `paddingTop`: put the text in an auto-layout frame and pad the
  frame. _fixed in v0.12.0_ (the error says so)
- **An absolutely positioned child of an auto-layout frame keeps a stale size** if the frame
  grows later. Resize it after layout has settled. _still needed_
- **Keep helpers on `globalThis`.** It persists between `run_script` calls, so define a helper
  prelude (auto-layout frame, text, image-from-node) once and call it from later scripts instead
  of pasting it each time. Storing the helpers in `figma.root` plugin data so they survive a
  plugin restart is not shipped (a named, saved helper library is planned as R-SCRIPT-04);
  until then use this `globalThis` tip, or paste the helpers again after a restart.
  _still needed_
- **Do not spend awaits.** Fetch the nodes you need in one batch, then edit them with
  synchronous code. A loop that awaits once per node can stall behind Figma's re-render and run
  into the relay's wait limit. _fixed in v0.12.0_ (in the instructions and the `run_script`
  description) A script you want to be able to cancel is the exception: pause 20 ms between
  batches of work, not per node (see _Timeouts, jobs and duplicates_).

- **Make a grid with `set_auto_layout`, not by hand.** In a script, a new grid is 2 x 2 with its layers
  in no cell, and writing `layoutMode = "GRID"` again resets its tracks. Move one layer with
  `place_in_grid`. See [`layout.md`](layout.md#grids-with-set_auto_layout). _fixed in v0.20.0_

## Components, variables and styles

These tools run in design files only, except `set_image_fill` (also FigJam) and `clear_paints`
(every editor except Dev Mode). _fixed in v0.15.2_ (before that, all of this needed `run_script`)

- **Send every effect back.** `set_effects` replaces the whole list. Read the layer with `get_node`,
  change the one entry, and send them all. `previousEffects` in the reply undoes it. _fixed in
  v0.19.0_ (before that, a read left out glass, noise and texture, so sending it back deleted them;
  an older plugin is now refused)
- **A pattern needs its source.** `set_pattern_fill` repeats a layer that must stay in the file.
- **Build in this order:** variables, then styles, then components, then instances. Each step can
  refer to the one before it.
- **Name or id both work** for local variables, collections, modes and styles. A name that matches
  several is refused with the candidate ids. Library variables and styles are not covered: bring
  those in with `import_library_asset`.
- **`create_variables` and `update_variables` check the whole list first.** A wrong type, mode,
  alias or library variable is refused before anything is written. If Figma itself refuses an item,
  such as a taken name or a scope that doesn't fit, the items already done are put back.
- **Anything that deletes needs `confirm: true`:** `delete_variables`, `delete_styles`,
  `delete_component_property`, and removing modes with `update_variable_collection`.
- **`set_reactions` replaces every reaction on the layer.** Send back the ones to keep, read
  with `get_prototype_connections`. Leave out one whose destination reads `missing`: Figma has no
  layer to link it to, so the call is refused. The reply returns what was there before.
- **An extended collection takes its modes from its parent.** Add or remove a mode in the parent;
  the call is refused, naming it, before anything changes.
- **A plan can cap the modes in a collection.** Figma's refusal says so, and `whoami` then
  remembers the limit.

## Text and fonts

- **Load each font once, up front.** Collect every family and style the script uses, dedupe, and
  load them with one `Promise.all` before any edit. Never load per segment or per node: a font
  that is already loaded can still cost a long wait on each `await`, and a text-heavy script
  times out. _fixed in v0.12.0_ (guidance). Or pass `fonts` to `run_script` and the plugin
  loads them for you before the script runs. _fixed in v0.13.0_
- **An unloaded font** produces an error that now says to load it first. _fixed in v0.12.0_
- **Match weights explicitly.** If you build text from a source that records weights, set the
  style (for example Medium or Semi Bold) per text node rather than trusting a default.
  _still needed_
- **Give single-line text about 6% extra width** when porting from a browser; Figma sets text
  wider than Chrome. _still needed_

## Images

- **Use `create_image` for any image,** including web URLs. The server downloads the file; the
  plugin cannot. `figma.createImageAsync(url)` inside `run_script` is blocked by the manifest's
  `allowedDomains`, and the error now points you to `create_image`. _fixed in v0.12.0_
- **Local files work.** Pass a local path to `create_image`. Check for 0-byte files first: they
  fail with "String must contain at least 1 character(s)". _still needed_
- **Upload each photo once.** Put uploads in an `_assets` frame, then copy the image hash onto
  other nodes by name from a script (`{ type: 'IMAGE', imageHash, scaleMode: 'FILL' }`). Keep
  imported photos in that library frame and reuse them rather than importing the same photo
  again. `create_image` now does the first part for you: the same file, URL or data is uploaded
  once per file per relay session (the result says `reused: true`), and `targetNodeId` fills an
  existing layer with the image instead of creating a rectangle. A file rewritten with the same
  timestamp and size, or a changed image at the same URL, reuses the earlier upload for the
  session; restart the relay or rename the file to force a fresh one. _fixed in v0.15.0_
- **`create_image` shrinks large photos for you.** An image over 4096 px on its long side is
  resized to 4096 px before upload (PNG stays PNG, JPEG stays JPEG, WebP becomes PNG), and the
  result reports `originalSize` and `finalSize`. Pass `downscale: false` to refuse such an image
  instead. The relay shrinks images up to 40 million pixels, checked from the file header: a
  48-megapixel phone photo (8064×6048) is refused with a message to shrink it in another app
  first. A GIF over 4096 px is refused too. _fixed in v0.15.0_ A shrink takes a few seconds and a step can use up to
  about 2.3 GB of memory. Figma itself refuses an "Image is too large" upload of over about
  4096 px on a side (_fixed in v0.12.0_ for the message). A JPEG that was shot sideways (EXIF
  orientation) is turned upright when shrunk, and `originalSize` is the upright size; colour
  profiles are dropped, so a wide-gamut (Display P3) photo can shift slightly in colour.
  To control the resize yourself, call `process_image` with `maxSidePx: 4096` and `output.path`, then pass that
  saved path to `create_image`. _fixed in v0.13.0_. It runs on the relay server, so it works with
  Figma closed or no file open, and it never touches a document. It reads PNG, JPEG and WebP; a GIF
  can only be measured (`info: true`), and AVIF, HEIC, TIFF and PSD are not read. The source is a
  working-directory path or base64 (up to 64 MB), or a URL (up to 32 MB; downloads ask for PNG,
  JPEG, WebP or GIF first, so most image hosts won't send AVIF); at most 32,767 px on a side and
  40 million pixels. Results are capped at 16,384 px on a side and 40 million pixels. An inline
  result over 5 MB once base64-encoded (or over 8,000 px on a side) is refused, so pass
  `output.path`: it writes inside the working directory and never overwrites. A URL that points
  at a private or internal address is refused, and the fix is a public image URL.
  `maxSidePx`, `width` and `height` are upper bounds: the image fits inside every size given,
  keeps its proportions and is never enlarged; `crop` runs first, in source pixels. A 40 MP
  resize takes roughly 15 to 25 s and a step can use up to about 2.3 GB of memory, and each agent
  session runs its own helpers, so avoid several huge resizes at once.
- **"Unable to establish connection to Figma"** during an upload is transient. The relay now
  retries it. If it still fails, call once more rather than changing the input. _fixed in v0.12.0_
  In a script, `figma.*` and `figma.variables.*` lookups such as `getNodeByIdAsync` are retried too;
  a script that still fails with it had nothing wrong with its code: inspect what it changed, then
  run it again. _fixed in v0.16.0_ ([details](run-script.md#when-figma-loses-its-connection))
- **Keep image fills on rectangles,** not on frames, so the artwork can be swapped without
  touching layout. _still needed_ (habit, not a relay rule)
- **No gradient scrims over photos** unless the design asks for them: they wash the photo out.
  Get legibility from layout (text beside or under the image, solid chips). Design preference,
  not a relay fact, kept here because it shapes how images are placed. _still needed_

## Reading large files

- **Look things up with `find_layers`, not a script.** "Every text that says Get started" is
  `{ text: "get started", allPages: true }`; "what is in this section" is `{ nodeId }`. Filters are
  `name`, `text` and `types`, and all must match. A search goes to every level (or to `maxDepth`) and
  into instances. An outline, with no filter, goes three levels deep and doesn't enter instances:
  `childCount` says what is left inside. `details: true` adds the font, fill, auto layout and main
  component. At most 200 layers come back unless `limit` says more, and `truncated` says some are missing.
  `total` counts them all, unless `stoppedAt` is there: then the search ended at 50,000 layers and there
  may be more, so look in one page or layer.
  Use `get_node` for everything else about one layer. _new in v0.18.0_
- **Ask only for the keys you need.** `get_document`, `get_node`, `get_selection`,
  `get_layout_tree`, `get_variable_defs` and `get_styles` take up to 30 key names, such as
  `fields: ["id","name","type"]`. Each object keeps only those keys, at every depth, plus
  `children`; list `type` and `color` too or fills come back `{}`. List wrapper keys:
  `nodes` (`get_layout_tree`), `collections` and `variables` (`get_variable_defs`, whose values
  are keyed by mode id: read without `fields` for them), `paints`, `text`, `effects`, `grids`
  (`get_styles`). No match adds a block listing the top-level keys. On a real design page,
  `["id","name","type"]` cut a `get_document` reply from 7,810 to 575 characters. This replaces
  piping replies through `jq`. _fixed in v0.13.0_

- **A big page comes in parts.** Past 150,000 characters, `get_document` and
  `get_design_context` answer in parts that end on whole layers, each with a `cursor`: pass it back
  unchanged for the next part, and read again from the start if it is refused because the document
  changed. A read that fits comes back exactly as before. `get_document` with `fields` is never
  paged: the page is read whole and filtered, as before, so a filtered read of a big page is one
  reply. A part read while an edit runs (a long `run_script`) has no cursor and says so: read
  again from the start once the edit finishes. Editing a style or variable in Figma does not make
  a cursor stale.

- **A long read in a background tab no longer stalls**, but its progress bar stops moving when
  Figma throttles that tab: the read finishes at full speed without further progress updates.
  `check_layout` never pauses, so it is not slowed. A long `get_document` read can still take
  about 30 s longer on its first pause. _fixed in v0.13.0_

## Screenshots

- **`get_screenshot` returns images that fit.** PNG and JPG come back as image blocks of about
  2,000 px and 1.5 MB each, with a text line giving the size and scale. Tiling applies to PNG
  only: a tall PNG frame (over three times its width) whose export is taller than about 2,000 px
  comes back as full-width tiles (a shorter one is a single image), and a very wide board as a
  grid of tiles, labelled "tile 2 of 5" in reading order and made at scale 1 at
  most. **A tall JPG comes back as one image, fitted to 2,000 px on its long side**, so ask for
  PNG when you need to read the detail. Up to 5 images or 6 MB fit in one reply; past that the
  images are saved as files with one preview. A frame that would be over 40 million pixels, or
  over 32,767 px on a side (the most Figma decodes), even at half scale is **refused before
  anything is exported or saved**: screenshot a child layer instead, or pass a scale under 0.5
  (a layer with no child layers is told only the scale). An image that still comes out over 1.5 MB or 2,000 px (the export's one
  retry overshot, or an older plugin sent it) is never inlined: it is saved as a file, and the
  reply carries a preview. The preview is the first image, shrunk to fit if needed; if the first
  cannot be shrunk, it is the first later image that already fits, at its own size (the reply
  names it); and if none fits, no preview is attached and the reply says so. _fixed in v0.13.0_
- **See a script's edit in its own reply.** `run_script` with `screenshot: ["card"]` and `return {
card }` shows that layer after the result, so no second call is needed. It takes up to three node ids
  or returned keys. A missing picture is a line of text, never a failed edit. _new in v0.17.0_
- **Confirm edits with `check_layout`, then take a screenshot.** `check_layout` reads the layout
  directly and reports clipped or overflowing text, overlaps, missing fonts and hard-coded
  colours, which is faster than judging a picture. Checking one selected frame still counts the
  clipping frames above it. A hard-coded colour comes with a style or variable to use only when
  the layer's fill is a single opaque, unblended, unbound solid paint and that style or variable
  is exactly the same colour for that layer. Any other fill (several paints, transparency, a
  blend mode) names none, at most noting that a similar one exists, so check before swapping.
  Screenshot only for how it looks. _fixed in v0.13.0_
- **Use `save_screenshots` for files.** It keeps full resolution and writes PNGs inside the
  working directory; read only the file you need. Pass `raw: true` to `get_screenshot` only for
  the old base64 JSON. _fixed in v0.12.0_
- **If you already have the JSON dump,** decode it instead of re-requesting. Parse the saved
  JSON, take `exports[0].base64`, decode to bytes and write a PNG (PowerShell:
  `ConvertFrom-Json`, then `[Convert]::FromBase64String`, then `[IO.File]::WriteAllBytes`). Delete
  the file afterwards. _still needed_
- **Long frames:** no cloning needed. `get_screenshot` tiles them itself, in PNG only (a JPG
  comes back as one fitted image). A very tall frame is scaled down so its export stays within
  32,767 px. When the frame would be over 40 million pixels or 32,767 px on a side even at half
  scale, that call is refused: screenshot a child layer, or pass a scale under 0.5. _fixed in v0.13.0_
- **Resizing, cropping and converting** an image no longer needs ImageMagick: use
  `process_image` (`maxSidePx`, `crop`, `format`, or `info: true` to just measure). See the
  resize tip under Images for its limits. A PNG kept as PNG keeps its colour profile (Display
  P3, say); converting to JPEG or WebP drops it, so stay in PNG when colour accuracy matters.
  A greyscale PNG's grey profile is dropped too, since the output is always colour. Send large
  images one or two at a time: past three images in flight (screenshots count too), the relay
  answers "busy", so retry once the others finish. Measuring (`info: true`) a file is cheap: it
  reads only the header. _fixed in v0.13.0_. **Contact sheets** (combining
  images into one) are not a relay feature; use ImageMagick (`magick`) or a script. Install
  status is tracked on the machine, not in the relay. _still needed_

## Importing HTML (`import_html_layers`)

Turns a web page, or one part of it, into editable Figma layers in two steps: a script in the
browser describes the page as JSON, then `import_html_layers` builds it in Figma. Each item below
was re-tested on 2026-11-14 with the fidelity fixture
(`plugin/src/html-figma/fixtures/fidelity.html`, exported in Chromium to `fidelity.json`), and imported
into real Figma on 2026-12-23, beside github.com/about and a long Wikipedia article.

**How to import.** _fixed in v0.15.0_

1. Load the relay's own serializer into the page: `http://127.0.0.1:<port>/html-to-figma.js`
   (the leader's port, shown on the dashboard; 1994 for the stable relay). Use a `<script>` tag
   or Playwright's `page.addScriptTag({ url })`. Don't `fetch` it: the relay refuses requests
   from other origins. On a public website Chrome refuses to load a script from your own
   computer (seen 2026-12-23 on example.com and github.com), so pass the file instead:
   `page.addScriptTag({ path })` with the relay's `server/dist/html-to-figma.js`, and create the
   context with `bypassCSP: true` when the site's Content Security Policy blocks scripts.
2. Run `await htmlFigma.htmlToFigmaAsync('body')`, or a narrower selector such as `'#main'`. It
   embeds the page's images when the page may fetch them (same origin, or allowed by CORS);
   the rest keep their address, and the relay loads them during the import. The export
   rewrites the page's SVG `<use>` elements in place, so export from a tab you will reload.
   On a page whose Content Security Policy blocks inline styles, `::before`/`::after` boxes
   land in the wrong place; create the Playwright context with `bypassCSP: true` for such
   pages.
3. Save the result as a JSON file inside the working directory (the folder the agent session
   started in). `source` is read relative to it. The file may be up to 80 MB, of which at most
   16 MB may be layers rather than embedded images; the serializer stops embedding once the
   images reach 48 MB, and the rest keep their address for the relay to load.
4. Call `import_html_layers` with `source`. Read `skipped` (what didn't come across, with counts)
   and `notes` (why an image didn't load). A `layerCount` below `expectedLayerCount` means some
   layers failed.

**Saving the JSON from a headless browser.** Playwright's run-code step has no `require`, `fs`
or `import()` (seen 2026-11-14). Have the page offer the JSON as a download (a `Blob` link it
clicks) and save it with Playwright's `waitForEvent('download')` and `download.saveAs(path)`; or
POST it to a small local server that writes the file. _still needed_

**The earlier list, re-tested:**

- **Bundling html-figma yourself.** Dropped because the relay now serves its own serializer.
  _fixed in v0.15.0_
- **Images arrived as grey boxes.** The relay loads every image itself: data URLs, files inside
  the working directory (by path or `file:` address) and web addresses, shrinking any over
  4096 px and uploading each one once. An image it can't load is left out and counted as
  `image-not-loaded`, never grey. On a `file://` page the serializer can't embed the page's own
  files (the fixture's `fidelity.png` kept its address), so keep such a page inside the
  working directory, or serve it over `http://localhost`, where they are embedded. At most 100
  images and 48 MB per import, loaded four at a time with 60 seconds for all of them; images
  still loading then are left out and counted. WebP images are converted to PNG. SVG and AVIF
  image files are left out with a note (in a `<picture>`, the page's PNG, JPEG or WebP alternative
  is used instead): inline the `<svg>` in the page (or use `create_svg`),
  and convert AVIF to PNG or JPEG. If Figma refuses an image, its reason is in `notes`. The `img:<path>` workaround is no longer needed.
  _fixed in v0.15.0_
- **Stacking order inverted.** Layers now follow z-index, then page order: in the fixture,
  z-index 2 sits above z-index 1, and of two overlapping boxes with the same z-index the later
  one is on top. Not modelled: a positioned `z-index: auto` box painting above later
  unpositioned siblings, text painting above earlier block backgrounds, order across separate
  stacking contexts, and a child with a negative z-index, which lands under its parent's
  border instead of above it. Check
  those by eye after the import. _fixed in v0.15.0_
- **Font weights collapsed to Regular.** Each text layer carries its weight (400, 500, 600 and
  700 in the fixture), and the import picks Regular, Medium, SemiBold or Bold from the installed
  family, falling back to the nearest style it has (Roboto Regular when the family isn't
  installed).
  _fixed in v0.15.0_
- **SVG `<polygon fill="rgb(...)">` imported with no fill.** `rgb()`/`rgba()` fills and strokes
  and `currentColor` are now converted to hex before Figma reads the SVG (the fixture's
  polygon arrives as `fill="#ff8000"`, its stroke icon as `#c82878`). Not converted: `oklch()`,
  `color()` and colours set in an inline `style`; `currentColor` takes the `<svg>` element's
  colour, not each shape's. _fixed in v0.15.0_
- **Gradients, transforms, clip-path, masks, filters, blend modes and text shadows aren't imported.**
  They are now listed in `skipped`. An icon drawn as a colour behind a CSS mask arrives as a solid
  square (`mask`). In the fixture the gradient block arrives as an empty frame,
  and the square rotated 45° arrives unrotated at the size of its rotated outline (45 px for a
  32 px square). Add gradients afterwards with `set_gradient_fill`, flatten photo-plus-gradient
  blocks by screenshotting the element with its text hidden, and replace rotated squares with
  SVG diamonds. _still needed_
- **`::before` and `::after` text isn't imported.** Now counted as `pseudo-element`. Its box
  does arrive where the browser draws it, at the text's size (the fixture's red "NEW" badge is
  a 45 × 17 px red box before the label, without the word); boxes whose content is a counter,
  `attr()` or an image come out narrower. Turn pseudo-elements that matter into real spans
  before exporting. _still needed_ (the box: _fixed in v0.15.0_)
- **Wrapped paragraphs that mix plain text with `<strong>` or `<span>`.** Each run becomes its
  own text layer (the fixture's paragraph became five), and a run that wraps gets one box
  covering both lines from the left edge, so in Figma it overlaps the run before it. Not listed
  in `skipped`. Flatten such paragraphs before exporting (one style per paragraph), or rebuild
  them in Figma as one text layer with mixed styles. _still needed_
- **Size limits.** The JSON may be up to 80 MB, embedded images included, and at most 16 MB of
  it may be anything else; trees nested more than 500 levels are refused. Export a narrower
  selector, or pass `{ inlineImages: false }` so images keep their address and the relay loads
  them itself (it can't load a private address such as a `localhost` dev server; those must be
  embedded). Hide scrollbars and make sticky headers static before
  exporting. _still needed_
- **Often simpler:** skip HTML and build the layout directly with `run_script` and a helper
  prelude (see _Building layouts_). It avoids every item above. _still needed_

## Variables and plans

- **Some plans allow only one variable mode per collection.** `addMode` fails with
  "Limited to 1 modes". The error says so and suggests the workaround. _fixed in v0.12.0_
- **Call `whoami` before creating modes.** Once a refusal has taught the relay the plan's limit,
  `whoami` reports it as `limits.variableModesPerCollection`, with `learnedAt` (when it was
  learned), and later refusals name the remembered number. The relay can't check the plan before
  the first refusal. _fixed in v0.15.0_
- **Workaround: a twin collection.** _still needed_ Make a second collection with the same variable names (for
  example `Roles` and `Roles dark`) aliased to the alternate palette, and bind the alternate
  design to the twin. If the plan is upgraded, fold the twin into a mode on the original.
- **Do bulk paint edits as one loop with no awaits.** Load fonts first, then loop. Awaiting
  inside the loop stalls behind Figma's re-render and runs slowly. _fixed in v0.12.0_ (the
  instructions and the `run_script` description say so)
- **Dev Mode cannot be tried by hand on a free plan.** Verify Dev Mode behaviour by unit-testing
  the editor gate with the editor type passed in. _still needed_ (applies to contributors)
- **Libraries and permissions:** see [`libraries.md`](libraries.md) for `whoami`,
  `get_libraries`, plan limits and permission refusals. _fixed in v0.12.0_ (that guide covers
  them)

## Timeouts, jobs and duplicates

A call that can outlive one MCP call (`run_script`, `import_html_layers`, `generate_diagram`,
`search_design_system`) runs as a **job**. `get_job` lists `generate_diagram` as `render_diagram`.

- **After about 170 s the relay answers `running` with a jobId.** The script still runs in
  Figma. Call `get_job` (with `waitMs` to wait); do not re-run. `queued` means the same: call
  `get_job`. A job ends as `done`, `failed`, `cancelled` or `lost`; `expired` is only the
  30-minute tombstone of a job that finished or was given up, not an ending. `search_design_system` answers a normal
  result instead: each file still searching is listed under `jobs` with its jobId (even when it
  is the only file), and `get_job` with that jobId has its hits. While the relay keeps
  the job, a search re-sent with the same `requestKey` and a `fileKey` answers from the stored result even if that file has
  disconnected; re-sent across several files, a file that disconnected since has its result in
  `get_job` with the `requestKey` and that `fileKey`.
- **Ceilings.** A job that never reports progress fails at 15 minutes and the relay tries to
  cancel it. Past that it goes on while its last report is under 2 minutes old, up to 60 minutes:
  keep reporting, one early report is not enough. A job ended this way may still be editing the
  file: make sure it has ended (closing or relaunching the plugin in its window ends it, and any
  other job there) and that the open file is the one it ran in, not a copy, then inspect the file
  before running it again. `stalled` means no progress for 2 minutes.
  The 15 minutes count from when the job starts running, so time in the queue is free.
  The 60 minutes count from when the call was sent, queue time included: a job still queued
  then is refused by the plugin ("Not run ... Nothing was changed"); if that answer never came,
  the job fails saying its outcome is unknown. It may be running: end it the same way, then
  inspect the file before re-running.
- **If your client timed out before the relay answered,** look the call up before re-sending
  it: `get_job` with its `requestKey` and `fileKey`, or with only the `fileKey` to list that file's
  recent jobs (without it, every file's). A `requestKey` is forgotten
  when the job expires (30 minutes after it ended), when the leader relay session changes, or,
  in a file with more than 1,000 finished jobs, when its record is removed (jobs without a
  `requestKey` go first, then the oldest keyed ones, the 20 newest unread last). A forgotten key
  runs again, so make sure the first run has ended, then inspect the file. If the relay never
  heard the first run end, it refuses a re-send past the 30 minutes too, but only while it keeps
  the record. Use a fresh
  key for each distinct script. Keys are per file, so pass `fileKey` with one: a
  keyed edit sent without `fileKey` goes to the only connected file, and is refused when
  another file's job holds that key (most likely its retry after that file closed).
- **Progress.** `relay.progress(done, total?, note?)` inside a script reports progress and
  extends its deadline; it is throttled to 5 a second. The other job tools report their own:
  `search_design_system` per batch of instances, `import_html_layers` per layer and
  `generate_diagram` per shape or connector. Figma delivers progress only when the plugin
  pauses: a search pauses on every batch, but a diagram may report only when it is drawn (it
  is capped at 200 nodes and 400 connectors, so it should finish well inside the wait limit). `stalled` also appears for a job that never
  reports progress. It means "not reporting", not "stuck" or failed: do not re-run.
- **Cancelling a job the relay gave up on.** `cancel_job` on a `lost` job, or one that failed at a
  time limit, says whether a cancel could be sent and that the script may still be editing. Only a
  job the plugin has answered has "nothing to cancel".
- **Cancelling.** `cancel_job` reaches a script only at its next call into `figma`, and
  `relay.cancelled()` tells the script a cancel is pending. The job shows `cancelRequested: true`
  only once the plugin has confirmed the cancel; an answer that says it is not confirmed means it
  may still take effect, so check with `get_job`. To be cancellable, a script must pause
  about 20 ms between batches of work (not per node, which would clash with the "no awaits in a
  loop" rule above) and then call `figma`: `await new Promise((r) => setTimeout(r, 20))`. That
  loop stopped 0.3-1.3 s after a cancel in the live check; the pause is throttled in a
  background tab. Awaiting Figma's own async calls (`getNodeByIdAsync`, `loadFontAsync`) or
  `Promise.resolve()` lets no cancel in. A 0 ms timer receives the cancel but starves the
  sandbox, so the script does not stop. A script without pauses runs to the end: wait with
  `get_job`. A script that declares its own `figma` runs but cannot be cancelled. The guard is
  cooperative, not a security boundary. Changes made before a cancel stay. One undo removes
  them only if the script made any edits (one stopped before its first edit leaves nothing to undo,
  and an undo would take back earlier work), nothing else (another window of the file included)
  edited the file while it ran or since, the script never called
  `figma.commitUndo()`, and `get_job` does not report the job's changes as unreliable (the queue
  released it, or an earlier job, while it ran). Otherwise inspect the file before undoing. Record: [`2026-11-14-release-3-live-check.md`](../reference/2026-11-14-release-3-live-check.md).
- **Queueing.** One plugin window runs its editing calls one at a time. The same file open in two
  windows has two fileKeys and two queues, so edits sent to both can interleave. A call can answer `queued` with a
  `queuePosition` (1 is next) and the job it waits behind. A quick editing call stuck behind a
  job is refused about 170 s after the relay sent it with "Not run ... Nothing was changed";
  retry once that job finishes (`get_job`; if it reads `lost` or `failed` there, its script may still be
  running, and only Figma shows when it ends). A call that reaches Figma only after the relay stopped waiting
  (Figma was busy) is refused the same way and never runs. A relay older than 0.14 doesn't say
  when it sent a call, so with one the count starts when the plugin's panel received it: a call
  delayed before reaching the panel has no such guarantee. Cancelling a queued job removes it ("Nothing was changed"). A cancelled hung script
  releases the queue 10 s after the plugin receives the cancel; a synchronous loop never
  receives it, and an unguarded script is never released. A released script can still write to
  layers it already holds. Until it ends, every later job's `changes` keeps its ids but says
  `unreliable: true`: some may be the released script's, and its edits can land in the undo step
  of any call that runs beside it, quick ones included. Inspect the file before undoing, and
  relaunch the plugin to end a script that never finishes.
- **`lost` can be final.** Read the reason. After a disconnect, the job can come back to
  `running` or settle late, but only within 5 minutes and only for a job the relay still knows;
  `waitMs` returns at once for a `lost` job, so poll. After a relay restart, `lost` is final. If
  the reason says "Another run of the plugin took this file's key...", the plugin restarted (then
  it is final) or the file was opened in another window (its run may still finish it within 5
  minutes). The 5 minutes limit only what the relay takes back: the script itself can run on
  after them. Before re-running a lost job, make sure it has ended (close or relaunch the plugin in
  its window) and that the open file is the one it ran in, not a copy of it (ask the user if
  unsure), then inspect the file (`get_node`, `get_screenshot`). A
  "Plugin disconnected" error ends with the job id: call `get_job`. For a quick edit
  (`create_frame`, say) there is no job: one still waiting in line is dropped, but one already under
  way may still finish. Before retrying, make sure it has ended: closing or relaunching the
  plugin in the window it went to ends it. Then make sure the open file is that document, not a copy
  of it (ask the user if unsure), look for the edit there, and retry only if it is missing. The same
  goes for a quick edit that timed out after 3 minutes.
- **Old results are dropped, not their jobs.** The relay keeps 100 finished results per
  file, plus up to 20 more while some are unread. Past that, results already read go first, oldest
  first, then the oldest unread. Such a job keeps its record, with
  `resultDropped: true` and no result, so `get_job` and a retry with its `requestKey` still find
  it: inspect the file for its outcome instead of re-running it. A search changes nothing, so
  one whose hits were dropped is simply run again with a new `requestKey`.
- **Change records.** `run_script`, `import_html_layers` and `generate_diagram` results gain
  `changes`: `created` and `removed` ids with `counts`. `changed` is always empty
  (`counts.changed` is `null`): Figma doesn't report which existing layers a plugin changed.
  `changes.truncated` means an id list was cut at 2,000; it is not the result's own `truncated`
  (a value over 200,000 characters). `changes.note` says what was skipped; the result-level `note`
  says the script is unguarded. The start page and pages made current during the job are
  compared, whether by the script, by hand or by "show nodes". An import's parent
  page is compared too. Other people's edits during the
  job can appear as created or removed layers; property changes are never listed. A job released
  from the queue while running reports `changes: { unreliable: true, note }` with no ids. An
  error ends with a `Changes:` line only when something was created or removed, or may have been
  missed (never for a released job or a disconnect error); the full list is in `get_job`.
- **Lists that may lack layers.** `mayBeIncomplete: true` means not every page was compared
  from the start, which is usual in a file with several pages. A script can edit a page without
  making it current, and the plugin can't tell, so layers may be missing even from empty lists. If
  the job touched another page, inspect it. A page the job makes and then makes current is listed
  in full.
- **Moved layers.** A layer keeps its id when it moves, and only the pages above are compared.
  When the file has other pages, or the script reached one only after it began, the record says `mayIncludeMoved: true` (and an error's `Changes:`
  line says it too): a created id may be an existing layer the script moved in from another page,
  and a removed one may have moved away. Check it with `get_node` before deleting or remaking it.
- **If a script did run twice,** find duplicates from the ids you returned or `changes.created`
  (mind moved layers, above) and delete them with `delete_nodes`.
- **Script length is not the cause; awaits and font loads are.** A long script with no awaits
  in a loop runs fine, and a short one that awaits per node can be slow.

## Figma in the background

Figma may throttle work when its window is not in front. The timings below are for the same
60-second script run three ways.

| Figma window          | Time for the same script |
| --------------------- | ------------------------ |
| Focused, in front     | 60.079 s                 |
| Behind another window | 60.028 s                 |
| Minimised             | 92.540 s (1.54× slower)  |

Minimised is 1.54× slower, over the 25% threshold. Behind another window is fine for a script
that does not sleep. Timers are another matter: with Figma behind another app, a 100 ms sleep took
about 0.9 s, and with Figma fully covered for some minutes (by a full-screen app) it took a whole
minute. A script that pauses between batches (to be cancellable) then advances one pause a minute
and can read `stalled`. Figma can stay this slow after it is back in front, and scripts can then fail
with "Unable to establish connection to Figma after 10 seconds": minimise its window and restore it.
Keep batches few, and ask the user to keep Figma restored and in front for long
scripts (`RELAY_INSTRUCTIONS` says so on connect). Measured 2026-11-13 and 2026-11-14; see
`docs/reference/2026-11-13-relay-quick-wins-live-check.md`, Case 8, and
`docs/reference/2026-11-14-release-3-live-check.md`; the covered window 2026-12-19, see
`docs/reference/2026-12-19-release-3-live-check.md`.

## Dropped notes

Each source note was checked. These parts were left out:

- A note about keeping two Figma servers configured and choosing one per session: a personal
  setup preference, not a relay tip. Only the portable part (check which tools are connected) is
  kept under _Start of every session_.
- A note about a free plan lacking Dev Mode: kept only as the contributor line above; the
  account detail is dropped as personal.
- Notes recording a client's logo choice, palette, type pairings and sitemap decisions: project
  content and design choices, not relay tips.
- Notes recording rounds of homepage wireframe concepts and which were liked or rejected: project
  content and taste, not relay tips. The generic lessons (look for duplicates after a timeout,
  image reuse, helper prelude on `globalThis`) are in the sections above.
- A note about a hiring-app assignment's scope, stack and visual direction: project context, not
  a relay tip.
