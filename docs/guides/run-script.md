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

- **`running` is not a failure.** Call `get_job` (with `waitMs`); do not re-run. If your client
  timed out first, call `get_job` without a jobId, or re-send with the same `requestKey`. A
  `requestKey` is forgotten when the leader relay session changes; use a fresh one for each
  distinct script.
- **`relay.progress(done, total?, note?)`** reports progress (at most 5 a second) and extends the
  deadline. `relay.cancelled()` is true once a cancel is pending. `stalled` means "not reporting",
  also for a job that never reports; it is not "stuck".
- **To be cancellable,** pause about 20 ms between steps and keep calling `figma`:
  `await new Promise((r) => setTimeout(r, 20))`. Awaiting Figma's async calls or
  `Promise.resolve()` does not let a cancel in; a 0 ms timer starves the sandbox. A script that
  declares its own `figma` runs but cannot be cancelled. The guard is cooperative, not a security
  boundary.
- **Queueing.** Editing calls to one file run one at a time. A call can answer `queued` (with
  `queuePosition` and the job it waits behind). A quick editing call stuck behind a job is
  refused with "Not run ... Nothing was changed". A cancelled hung script releases the queue
  after 10 s but can still write to layers it holds.
- **Timers are throttled** in a background tab or a Figma window hidden behind another app, so
  long scripts and their progress run slower there.
- **`changes`.** The result lists `created` and `removed` ids with `counts`. `changed` is always
  empty (`counts.changed` is `null`); `truncated` and a `note` say what was cut or skipped. Only
  the start page and pages the script made current are compared, and hand edits or other
  people's edits during the job are included. An error ends with a `Changes:` line; the full
  list is in `get_job`.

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

## Scripts are not atomic

Unlike Figma's own `use_figma`, a failed `run_script` does **not** roll back.
The Plugin API has no transaction or rollback primitive, so a script that
creates three nodes and then throws leaves those three nodes in the file. On an
error: read the message, run a read-only script to inspect the current state,
clean up what was half-created, and only then retry. Do not blindly re-run — that
is how you end up with duplicates.
