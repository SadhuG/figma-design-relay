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
  the same. If your client timed out first, call `get_job` without a jobId, or re-send with the
  same `requestKey`. A `requestKey` is forgotten 30 minutes after its job finished, when the job
  is evicted (past 100 per file) or when the leader relay session changes; then a re-send runs
  again. Use a fresh one for each distinct script.
- **Ceilings.** Without progress a job fails at 15 minutes (a cancel is sent); progress extends
  it, up to 60 minutes. `stalled` means no progress for 2 minutes.
- **`relay.progress(done, total?, note?)`** reports progress (at most 5 a second).
  `relay.cancelled()` is true once a cancel is pending. `stalled` means "not reporting", also for
  a job that never reports; it is not "stuck".
- **To be cancellable,** pause about 20 ms between batches (not per node) and then call `figma`:
  `await new Promise((r) => setTimeout(r, 20))`. Awaiting Figma's async calls or
  `Promise.resolve()` lets no cancel in; a 0 ms timer receives it but starves the sandbox, so the
  script does not stop. A script without pauses runs to the end; wait with `get_job`. A script
  that declares its own `figma` runs but cannot be cancelled. The guard is cooperative, not a
  security boundary.
- **Queueing.** Editing calls to one file run one at a time. A call can answer `queued` (with
  `queuePosition` and the job it waits behind). A quick editing call stuck behind a job is
  refused after about 170 s with "Not run ... Nothing was changed". A cancelled hung script
  releases the queue 10 s after the plugin receives the cancel (a synchronous loop never does;
  an unguarded script is never released), and it can still write to layers it holds.
- **`lost` can be final.** Read the reason: after a disconnect it can return to `running` or
  settle late (within 5 minutes, for a job the relay still knows); after a relay restart or
  session change, or with the reason "The plugin restarted...", it is final.
- **Timers are throttled** in a background tab or a Figma window hidden behind another app (about
  0.9 s per 100 ms sleep), so long scripts and their progress run slower there.
- **`changes`.** The result lists `created` and `removed` ids with `counts`. `changed` is always
  empty (`counts.changed` is `null`). `changes.truncated` is an id list cut at 2,000, not the
  result's own `truncated`; `changes.note` says what was skipped, and the result-level `note`
  says the script is unguarded. The start page and pages made current during the job are
  compared, by the script, by hand or by "show nodes"; other people's edits may appear as created
  or removed layers, and property changes are never listed. An error ends with a `Changes:` line
  only when something was created or removed; the full list is in `get_job`.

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
  _current_ fonts are loaded first:
  ```js
  const segments = node.getStyledTextSegments(["fontName"]);
  await Promise.all(segments.map((s) => figma.loadFontAsync(s.fontName)));
  node.characters = "Hello";
  return { mutatedNodeIds: [node.id] };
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

## Scripts are not atomic

Unlike Figma's own `use_figma`, a failed `run_script` does **not** roll back.
The Plugin API has no transaction or rollback primitive, so a script that
creates three nodes and then throws leaves those three nodes in the file. On an
error: read the message, run a read-only script to inspect the current state,
clean up what was half-created, and only then retry. Do not blindly re-run — that
is how you end up with duplicates.
