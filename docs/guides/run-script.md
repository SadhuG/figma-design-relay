# `run_script`

`run_script` executes JavaScript against the [Figma Plugin API](https://developers.figma.com/docs/plugins/api/api-reference/)
inside whichever file has the relay plugin open. It is the relay's escape
hatch: the other tools cover common operations with validated inputs, and
`run_script` covers everything else — components and variants, instances and
overrides, variables and modes, styles, boolean operations, vector editing,
prototyping reactions, per-segment text styling, and any read the serializer
does not expose.

Prefer a dedicated tool when one exists. Reach for `run_script` when none does.

## Contract

Your source is wrapped in an async function and called, so you get top-level
`await` and top-level `return`:

```js
const page = figma.currentPage;
const frames = page.findAll((n) => n.type === "FRAME");
return { count: frames.length, ids: frames.map((f) => f.id) };
```

`return` is the only output channel — `console.log` is discarded.

**Always return the ids of nodes you create or mutate.** Returned Figma nodes
collapse to `{ id, name, type }`, so a whole node object tells you almost
nothing; ids let the next call address the same nodes.

## Result shape

| Field                                         | Meaning                                                                    |
| --------------------------------------------- | -------------------------------------------------------------------------- |
| `{ ok: true, value }`                         | Success. `value` is your return value, sanitised.                          |
| `{ ok: true, truncated: true, valuePreview }` | The serialised value exceeded 200000 characters; you get the first 200000. |
| MCP error result                              | The script threw. The text is `ErrorName: message`.                        |

Sanitisation rules: Figma nodes → `{ id, name, type }`; `figma.mixed` and any
other symbol → `"mixed"`; circular references → `"[circular]"`; functions →
`"[function]"`; nesting deeper than 12 → `"[max depth]"`; arrays longer than
500 items are cut with a `"[+N more]"` marker.

## See the result

Pass `screenshot` to get pictures of up to three layers after the result, with no second call. Name
each one by its node id, or by the key it has in the object you return:

```js
const card = figma.createFrame();
card.name = "Card";
return { card }; // call with screenshot: ["card"]
```

The pictures are sized, tiled or saved as files just as `get_screenshot` does it. The script has
already run by then, so a picture never turns the call into an error: a layer that can't be shown, or
a picture that isn't ready in the time one call may take (script included: 170 s, or what
`FIGMA_DESIGN_RELAY_WAIT_MS` lowers it to), is a line of text instead. Don't run the script again for
it; call `get_screenshot`, which gives the reason if it fails too. A script that answers `running` or
`queued` has no picture yet, and `get_job` doesn't add one.

## Limits

- Source: 100000 characters.
- Result: 200000 characters, depth 12, 500 array items per array.
- After about 170 s the relay answers `running` with a jobId and the script still runs in Figma.
  See [Jobs](#jobs).
- Runs in design files, FigJam boards and Slides decks. Their APIs differ — `figma.createPage()`
  exists only in design files, `figma.createSticky()` and `figma.createConnector()` only in FigJam —
  so a script meant for more than one editor should branch on `figma.editorType`.

## Jobs

- **`running` is not a failure.** Call `get_job` (with `waitMs`); do not re-run. `queued` means
  the same. If your client timed out first, look the call up before re-sending it: `get_job` with
  its `requestKey` and `fileKey`, or without a jobId. A `requestKey` is forgotten 30 minutes after
  its job ended, when the leader relay session changes, or sooner in a file with more than 1,000
  finished jobs (jobs without a `requestKey` are removed first, then the oldest keyed ones). A
  forgotten key runs again, so make sure the first run has ended, then inspect the file. If the
  relay never heard the first run end, it refuses a re-send past the 30 minutes too, but only
  while it keeps the record. Use a fresh key for each distinct script. Keys are per file, so pass
  `fileKey` with one: without it, a key another file's job holds is refused, not run here.
- **Results are kept for less than records.** A file keeps 100 finished results, plus up to 20
  more while some are unread. Past that, results already read go first, oldest first, then the
  oldest unread. The job's record stays: `get_job` and a re-send say its result is no longer
  kept, and the script does not run again.
- **A failed or cancelled script keeps the edits it made.** A cancelled one can run on until
  it stops (see Queueing), so make sure it has ended first. Then inspect the file, and remove or
  finish that work before running it again with a new `requestKey`.
- **Ceilings.** Without progress a job fails 15 minutes after it starts running (the relay tries to cancel it). Past that it
  goes on while its last report is under 2 minutes old, up to 60 minutes, so keep reporting. A job ended this way may still be editing: make sure it has ended (closing
  or relaunching the plugin in its window ends it, and any other job there) and that the open file is
  the one it ran in, not a copy, then inspect the file before running it again. `stalled` means no progress for
  2 minutes.
- **`relay.progress(done, total?, note?)`** reports progress (at most 5 a second).
  `relay.cancelled()` is true once a cancel is pending; the job shows `cancelRequested: true` only
  once the plugin confirmed it. `stalled` means "not reporting", also for
  a job that never reports; it is not "stuck".
- **To be cancellable,** pause about 20 ms between batches (not per node) and then call `figma`:
  `await new Promise((r) => setTimeout(r, 20))`. Awaiting Figma's async calls or
  `Promise.resolve()` lets no cancel in; a 0 ms timer receives it but starves the sandbox, so the
  script does not stop. A script without pauses runs to the end; wait with `get_job`. A script
  that declares its own `figma` runs but cannot be cancelled. The guard is cooperative, not a
  security boundary.
- **Queueing.** One plugin window runs its editing calls one at a time. The same file open in two
  windows has two fileKeys and two queues, so edits sent to both can interleave. A call can answer `queued` (with
  `queuePosition` and the job it waits behind). A quick editing call stuck behind a job is
  refused after about 170 s with "Not run ... Nothing was changed". A cancelled hung script
  releases the queue 10 s after the plugin receives the cancel (a synchronous loop never does;
  an unguarded script is never released), and it can still write to layers it holds. Until it
  ends, the jobs after it report `changes` with `unreliable: true`: some of the listed layers may
  be its, and one undo may take its edits too. If it never ends, relaunch the plugin.
- **`lost` can be final.** Read the reason: after a disconnect it can return to `running` or
  settle late (within 5 minutes, for a job the relay still knows); after a relay restart
  it is final for the relay. "Another run of the plugin took this file's key..." means the plugin
  restarted (then it is final) or the file was opened in another window (its run may still finish
  it within 5 minutes). The script itself may still run on. Before re-running,
  make sure it has ended (close or relaunch the plugin in its window) and that the open file is
  the one it ran in, not a copy of it (ask the user if unsure), then inspect the file.
- **Timers are throttled** in a background tab or a Figma window hidden behind another app (about
  0.9 s per 100 ms sleep, and a whole minute once a full-screen app has covered Figma for a few
  minutes), so long scripts and their progress run slower there and can read `stalled`. If Figma
  stays slow once it is back in front, minimise its window and restore it.
- **`changes`.** The result lists `created` and `removed` ids with `counts`. `changed` is always
  empty (`counts.changed` is `null`). `changes.truncated` is an id list cut at 2,000, not the
  result's own `truncated`; `changes.note` says what was skipped, and the result-level `note`
  says the script is unguarded. The start page and pages made current during the job are
  compared, by the script, by hand or by "show nodes"; other people's edits may appear as created
  or removed layers, and property changes are never listed. An error ends with a `Changes:` line
  only when something was created or removed, or may have been missed; the full list is in
  `get_job`. `mayBeIncomplete: true` means not every page was compared from the start (usual in a
  file with several pages), so layers may be missing even from empty lists: inspect any other page
  the script touched. With
  `mayIncludeMoved: true` some page was not compared from the start: a created id may be an existing layer moved
  in from it, and a removed one moved away, so check with `get_node` before deleting.

## Gotchas

- **The synchronous lookups throw.** The plugin declares
  `documentAccess: "dynamic-page"` in its manifest, so `figma.getNodeById`,
  `instance.mainComponent`, `figma.getStyleById` and
  `figma.variables.getVariableById` all raise rather than returning a value.
  Reach for the async form of each — `getNodeByIdAsync`,
  `getMainComponentAsync()`, `getStyleByIdAsync`, `getVariableByIdAsync` — and
  call `await page.loadAsync()` before walking a page that is not current.
- **Colors are 0-1**, not 0-255. `{ r: 1, g: 0, b: 0 }` is red.
- **`fills` and `strokes` are read-only arrays.** Clone, modify, reassign:
  ```js
  const fills = JSON.parse(JSON.stringify(node.fills));
  fills[0].color = { r: 0.2, g: 0.4, b: 1 };
  node.fills = fills;
  ```
- **Load fonts before touching text.** Any write to a text node — including
  `appendChild` and `setBoundVariable` — throws
  `Cannot write to node with unloaded font "<family> <style>"` unless the node's
  _current_ fonts are loaded first. Collect every font the script will touch, dedupe by family
  and style, and load them in one `Promise.all` before the first edit. Loading per segment
  repeats the same font many times over and is much slower on large text:
  ```js
  const fonts = new Map();
  for (const text of textNodes) {
    for (const { fontName } of text.getStyledTextSegments(["fontName"])) {
      fonts.set(`${fontName.family}|${fontName.style}`, fontName);
    }
  }
  await Promise.all([...fonts.values()].map((font) => figma.loadFontAsync(font)));
  for (const text of textNodes) text.characters = "Hello";
  return { mutatedNodeIds: textNodes.map((text) => text.id) };
  ```
- **Switch pages with `await figma.setCurrentPageAsync(page)`.** The synchronous
  `figma.currentPage = page` setter throws. The switch **persists**: the plugin
  is a single long-lived session, so the page you leave current stays current for
  every later call — `get_document`, `get_selection` and `get_screenshot`
  included — and the user's viewport moves with it. Switch back when you are
  done, or avoid the problem entirely by reading another page with
  `await page.loadAsync()` instead of making it current.
- **`await` every promise.** An unawaited `loadFontAsync` or
  `setCurrentPageAsync` fails silently and leaves half-applied changes.
- **Position new top-level nodes away from (0, 0).** Nodes appended straight to
  the page default there and stack on top of each other.
- **Work incrementally.** Several small scripts you validate between are far
  more reliable than one large one.

## Saved helpers

`script_helpers` keeps reusable code in the Figma file itself (plugin data on the document, key `relayHelper:<name>`), so it travels with the file and every agent that opens it sees the same helpers.

- `action: "save"` with `name` and `code` stores a helper (replacing one of that name); `"list"` returns each helper's name, size and first line; `"delete"` removes one. Save and delete edit the file, so they are refused in Dev Mode; list works everywhere.
- A helper is an async function body with `figma` and `relay` in scope that returns an object: `return { slugify: (s) => s.toLowerCase().replace(/\s+/g, "-") }`. It is the same guarded `figma` the script gets, so a cancel stops helpers too.
- `run_script` with `use: ["name", ...]` runs those helpers first and hands each returned key to the script as a variable: `return slugify("Hello World")`.
- Limits: names are `[a-z][a-z0-9-]*`, 40 characters at most; helper code 50,000 characters at most; `use` takes 5 helpers at most; two helpers may not export the same name (the error names both).
- Helpers are stored per plugin, so the stable plugin and a Dev plugin don't share them.
- A script that uses helpers can't declare its own `figma` (it would lose the guard). It may still declare its own `relay`, and then runs without it.
- A helper that throws fails the call with `helper "<name>" line <n>: ...` (the line is omitted when Figma's engine gives none). An unknown name fails with `No helper named "<name>" in this file. Call script_helpers with action list.`

## When Figma loses its connection

Figma sometimes can't reach its own servers for a moment and a lookup throws "Unable to establish
connection to Figma after 10 seconds". The relay tries these again, after 2 s and then after 5 s, for
up to a minute from the script's first such failure:

- on `figma`: `getNodeByIdAsync`, `getStyleByIdAsync`, `getLocalPaintStylesAsync`,
  `getLocalTextStylesAsync`, `getLocalEffectStylesAsync`, `getLocalGridStylesAsync`,
  `loadAllPagesAsync`, `loadFontAsync` and `listAvailableFontsAsync`;
- on `figma.variables`: `getVariableByIdAsync`, `getVariableCollectionByIdAsync`,
  `getLocalVariablesAsync` and `getLocalVariableCollectionsAsync`.

So a script that meets a connection loss can take up to a minute longer. If the script ends while
a lookup is being tried again, that lookup is dropped: code waiting for it does not run. A cancel
takes effect when the wait or the try under way ends: the lookup then ends as cancelled, whatever
Figma answered. Methods on a layer or page
(`page.loadAsync()`, `instance.getMainComponentAsync()`), calls that change something, the `fonts`
option's own loading and a script that declares its own `figma` are not retried. If the error still
reaches you, the script's code is not the cause: ask the user to bring Figma to the front (or to
minimise and restore it) and to check their connection, look at what the script already changed,
then run it again.

## Scripts are not atomic

Unlike Figma's own `use_figma`, a failed `run_script` does **not** roll back.
The Plugin API has no transaction or rollback primitive, so a script that
creates three nodes and then throws leaves those three nodes in the file. On an
error: read the message, run a read-only script to inspect the current state,
clean up what was half-created, and only then retry. Do not blindly re-run — that
is how you end up with duplicates.
