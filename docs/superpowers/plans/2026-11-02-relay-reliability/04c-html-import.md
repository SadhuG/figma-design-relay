# Phase 4c: HTML import

[← Overview](00-overview.md) · Previous: [← 4b Reads and canvas](04b-reads-canvas.md) · Next:
[4d Reliability dashboard and ship →](04d-dashboard.md)

## What changes for you

- Agents no longer bundle html-figma themselves: the relay serves its own copy of the browser
  half at `http://127.0.0.1:<port>/html-to-figma.js`, with the import problems it can fix fixed.
- Images arrive as images, not grey boxes: the relay loads each one (data URL, a file in the
  project, or a web address) and shrinks it when it is too big for Figma.
- Layers keep the page's stacking order, and text keeps its weight (Medium, Semibold, Bold).
- After an import, the agent is told what couldn't come across ("3 gradients, 1 rotation
  skipped"), so missing pieces are no surprise.
- The agent guide marks each old workaround as fixed or still needed.

## Goal and scope

Fix the HTML-import problems the importer can fix, report the rest, and re-test the list. Same
branch as 4a. (R-CAP-02)

- **In:** a patched, vendored copy of html-figma's browser serializer (`htmlToFigma()`), served
  by the leader; image fills from `url`; stacking order; font weight; SVG colours; the
  `skipped` report; the fidelity fixture and re-test.
- **Out:** a new importer; importing gradients, transforms, clip-path or filters (they are
  reported, not drawn); wrapped mixed inline text (re-tested and recorded only).

## Why the browser half (ruling R1, 2026-11-14)

The plan first put every fix in the Figma half. Reading upstream `html-figma@0.3.1` showed that
the problems start in the browser half, which this repo does not ship:

- `<img>` and `background-image` become `{ type: "IMAGE", url, imageHash: null }` on a FRAME.
  The Figma half only handles `intArr`, only on RECTANGLE layers, so the fill assignment fails
  and the layer keeps Figma's default fill: the grey box.
- Children are sorted by z-index, highest first, keeping DOM order within a tie. The Figma half
  reverses the list before appending, so siblings with equal z-index paint in the wrong order.
- `textToFigma` never emits `fontWeight`, so every weight falls back to Regular.
- Gradients, transforms and clip-path are dropped without a trace, so the Figma half cannot
  count what was skipped.

Cost if wrong: about 1,300 lines of MIT browser code to maintain beside the Figma half. JSON
made with upstream's serializer still imports as before, with images now loaded and a note that
it can't report skipped CSS.

## Requirements

- **R-CAP-02** from the [spec](../../specs/2026-11-02-relay-reliability-requirements.md):
  re-test image fills, stacking order, font weights, polygon fills, gradients, pseudo-elements,
  transforms and text width, and record each in the agent guide; fix image formats beyond
  `intArr` and stacking order; `import_html_layers` returns skipped CSS features with counts.
- R-X-01: today's result fields keep their shape; `skipped` and `note` are additions.

## Dependencies

4a on the branch: `resolveImageSource`, `prepareImage` and `imageRunner` (server, `tools.ts`),
and `retryTransient` in the Figma half's image upload.

## Implementation notes

- **Serializer source:** `server/html-to-figma/` (beside `server/dashboard/`, outside `src/`),
  vendored from the upstream TypeScript source (`src/browser/` plus the helpers it imports),
  with its own `tsconfig.json` (DOM lib, `noEmit`) and a NOTICE like
  `plugin/src/html-figma/NOTICE.md`. No `file-type` or other new dependency.
- **Build:** `server/package.json` `build` also type-checks that folder and runs
  `bun build html-to-figma/index.ts --format=iife --outfile=dist/html-to-figma.js`. The entry
  sets `globalThis.htmlFigma = { htmlToFigma, htmlToFigmaAsync }`. The release packager already
  copies `server/dist`.
- **Serving:** the leader answers `GET /html-to-figma.js` from `dist/html-to-figma.js`
  (`text/javascript`, `nosniff`, `no-store`), loopback only like the rest. A missing file
  answers 404 with "rebuild the server".
- **Server images:** `import_html_layers` walks the loaded tree before sending. Each IMAGE fill
  with a `url` (or a `relayInlineRef` into the browser export's `relayInlineImages` table) and no
  bytes goes through `resolveImageSource` + `prepareImage`, once per unique image per call; a
  `file://` url becomes a workspace path. As shipped, the bytes are not written into each fill:
  the root gains one `relayImages` table (ref → base64) and each fill a `relayImageRef`, so an
  image shared by many fills is sent once. A fill that can't load is removed and counted.
  Limits: 100 unique images and 48 MB of image bytes per call, committed in document order;
  loading stops at the first image that doesn't fit, and later fills are removed and counted.
- **Figma half:** `processImages` runs for FRAME and RECTANGLE layers, accepts a `relayImageRef`
  into the root's `relayImages` (each ref uploaded once per import), `intArr` or `bytesBase64`
  (`figma.base64Decode`), and drops any IMAGE fill left without bytes or a hash,
  so the layer's other fills survive.
- **Tests:** serializer logic is split into pure functions (ordering, skipped counting, SVG
  colour rewrite, weight parsing) tested with plain objects; bun has no DOM. The browser run
  happens once, in Task 4, through a real browser.

## Tasks

### Task 1: Vendored serializer, built and served [R-CAP-02]

**Files:** create `server/html-to-figma/` (vendored source, `index.ts`, `tsconfig.json`,
`NOTICE.md`, tests); modify `server/package.json`, `server/src/leader.ts`, `server/src/leader.test.ts`
(or the dashboard-http test), `.gitignore` if needed.

- [ ] **Step 1:** Vendor upstream `src/browser/*.ts` and the shared helpers at the 0.3.1 tag,
      unchanged, in its own commit `chore(html-import): vendor html-figma's browser serializer`.
      Remove the `file-type` import and the image-fetch helper that needs it.
- [ ] **Step 2: Failing tests** for the patches, as pure functions:
  - `paintOrder puts the top-most sibling first`: equal z-index → later DOM sibling first;
    higher z-index first; borders below `::before`, below children, below `::after` within a tie.
  - `text layers carry fontWeight` (`"600"` → 600; `"bold"` → 700; `"normal"` → 400).
  - `svgColours rewrites rgb() fill and stroke attributes to hex` (alpha → `fill-opacity`),
    `currentColor` → the computed colour; markup without them is unchanged.
  - `countSkipped` counts `gradient`, `transform`, `clip-path`, `filter`, `backdrop-filter`,
    `mix-blend-mode`, `text-shadow` and `pseudo-element` (a `::before`/`::after` with text
    content, or one with no box) from computed-style-like objects; `none`/`normal` count nothing.
- [ ] **Step 3:** Implement the patches; the root layer gains `relaySerializer: 1` and
      `relaySkipped: { [feature]: count }`. `htmlToFigmaAsync(selector, { inlineImages: true })`
      fetches each image `url` in the page and swaps it for a data URL when it can (same-origin
      or CORS), leaving the url otherwise.
- [ ] **Step 4: Failing test, then route:** `GET /html-to-figma.js` serves the built file with a
      JavaScript content type; missing file → 404 naming the fix.
- [ ] **Step 5:** `cd server && bun run build && bun test` → PASS; `dist/html-to-figma.js` exists
      and defines `globalThis.htmlFigma`. Commit `feat(html-import): the relay serves its own
html-to-figma serializer`.

### Task 2: Images load on the server [R-CAP-02]

**Files:** create `server/src/html-images.ts`, `.test.ts`; modify `server/src/tools.ts`
(`import_html_layers` handler), `plugin/src/html-figma/figma/images.ts`, `processLayer.ts` and
their tests.

- [ ] **Step 1: Failing tests** (server, `mkdtemp` workspace): `data URL fill gains bytesBase64`;
      `same url loads once`; `file url inside the workspace loads`; `path outside the workspace is
removed and counted`; `unreachable url is removed and counted`; `over 100 images or 48 MB
the rest are removed and counted`; `a 6000 px image is shrunk`.
- [ ] **Step 2: Failing tests** (plugin): `FRAME image fill uploads`; `bytesBase64 decodes`;
      `fill without bytes or hash is dropped and other fills stay`.
- [ ] **Step 3:** Implement. `resolveHtmlImages(root, deps)` returns
      `{ skipped: Record<string, number>, notes: string[] }`, counting `image-not-loaded`.
- [ ] **Step 4:** `bun test` and `bun run build` in both packages → PASS; plugin typecheck zero.
      Commit `fix(html-import): image fills load from data URLs, files and web addresses`.

### Task 3: Report skipped CSS [R-CAP-02]

**Files:** modify `plugin/src/main/code.ts` (`import_html_layers` result), `server/src/tools.ts`
(merge server counts, description), README row and `import_html_layers` note; tests beside.

- [ ] **Step 1: Failing tests:** result gains `skipped: [{ feature, count }]` (sorted by count,
      then name) merging `relaySkipped`, the server's image counts and the Figma half's dropped
      fills; no `skipped` field when nothing was skipped; JSON without `relaySerializer` adds
      `note` naming `/html-to-figma.js`; the result is otherwise unchanged.
- [ ] **Step 2–4:** FAIL → implement → PASS (`bun test`, typecheck, both builds).
- [ ] **Step 5:** Commit `feat: import_html_layers reports skipped CSS`.

### Task 4: Fidelity fixture and re-test [R-CAP-02]

**Files:** create `plugin/src/html-figma/fixtures/fidelity.html`, `fidelity.png`,
`fidelity.json`, and a test that imports the JSON through the Figma half's fakes; modify
`docs/guides/agent-guide.md`, `docs/guides/` HTML-import notes.

- [ ] **Step 1:** Build the page: image fills (data URL and file), z-index stacking and equal-z
      siblings that overlap, weights 400/500/600/700, SVG polygons with `rgb()` fills, a linear
      gradient, `::before` with text, a rotated square, wrapped mixed inline text.
- [ ] **Step 2:** Controller exports `fidelity.json` in a real browser with the built serializer
      (`htmlToFigmaAsync('body', { inlineImages: true })`).
- [ ] **Step 3: Test** on the JSON: weights present, paint order as Step 2 of Task 1 expects,
      `relaySkipped` has `gradient`, `transform`, `pseudo-element`. PASS.
- [ ] **Step 4:** Rewrite the guide's HTML section: use the relay's serializer; each old item
      marked `fixed in v0.15.0` or `still needed`, pending the live import in 4d.
- [ ] **Step 5:** Commit `test(html-import): fidelity fixture and guide re-test`.

## Acceptance checks

- `dist/html-to-figma.js` builds and the leader serves it.
- The fixture JSON has weights, top-first order and `relaySkipped`; every fixed item has a test.
- `import_html_layers` reports `skipped`; images are loaded or counted, never grey.
- Server and plugin tests green; typecheck zero; both builds succeed.
- Live import of the fixture in Figma: in 4d's live check.
