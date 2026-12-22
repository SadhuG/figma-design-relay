# Vendored: html-figma (browser-side serializer)

The upstream files in this directory are vendored from
[sergcen/html-to-figma](https://github.com/sergcen/html-to-figma)
(npm package `html-figma`, version 0.3.1; source taken from commit
`27dc42d04836044b1e04b3943c5e535db7f86e25`, the "0.3.1" commit at the head of
`master` — upstream has no git tags), licensed under the MIT License.

Copyright (c) Sergei Savelev

Vendored because the upstream package is unmaintained (last release ~5 years
ago) and the relay serves its own patched copy of the browser half at
`/html-to-figma.js`, so agents no longer bundle html-figma themselves. The
Figma-side renderer lives separately in `plugin/src/html-figma/`.

## What is included

- `browser/*.ts` — all of upstream `src/browser/` (`build-tree.ts` is kept as
  upstream ships it, although nothing imports it).
- `utils.ts`, `types.ts` — upstream `src/utils.ts` and `src/types.ts`, which the
  browser files import.

Upstream's tests, dev plugin and Figma-side files are not included.

## Local changes

Every local change in an upstream file is marked with a `// relay:` comment.
Files without upstream counterparts (the entry `index.ts`, the relay's patch
modules and their tests, `tsconfig.json`) are the relay's own. In summary:

- `browser/dom-utils.ts`: removed `processImages` and its private helpers, the
  only users of the `file-type` dependency; the relay adds no dependencies.
  `inline-images.ts` fetches images in the page instead (`htmlToFigmaAsync`).
- Minimal type fixes for current TypeScript and Figma typings: the obsolete
  fourth `createTreeWalker` argument, `ShadowEffect` → `DropShadowEffect`, and an
  `unknown` catch variable.
- `browser/utils.ts`: `context` tolerates a missing `window` (tests set a fake
  one with `setContext`); `replaceSvgFill` is the fixed one from `svg-colours.ts`.
- `browser/html-to-figma.ts`: children are ordered top-most first by
  `paint-order.ts`; skipped CSS is counted with `skipped.ts`; the root layer gains
  `relaySerializer: 1` and `relaySkipped`. A layer goes under its nearest ancestor that became
  a layer, so children of a parent with no box (`display: contents`, `<picture>`) are kept; when
  the exported element itself has no box and holds several layers, a frame goes around them.
- `browser/dom-utils.ts`: `getBoundingClientRectPseudo` creates its measuring span
  through `context.document`, like the rest of the module, so `setContext` applies. The span
  holds the pseudo-element's text (`pseudo-content.ts` reads it from the computed `content`),
  and the real pseudo-element is switched off while the span is measured, so the box lands
  where the pseudo-element renders instead of as an empty span after it. `htmlToFigma` adds one
  `<style>` rule for the whole export (`withPseudoMeasuring`), and each measurement only sets
  `data-relay-measure="before"` or `"after"` on its element; the attribute, the span and the
  rule are removed in `finally` blocks.
- `browser/text-to-figma.ts`: text layers carry `fontWeight` (`font-weight.ts`).
- `browser/element-to-figma.ts`: SVG markup goes through `svgColours`; an `<img>` in a
  `<picture>` takes the source the browser chose (`image-url.ts`), not its `src`.
- `browser/dom-utils.ts`: `isHidden` also hides what a zero-width box clips, and no longer
  counts `overflow` on a `display: contents` element.
- All files are reformatted by the repository's Prettier config.

## Known limits

- **Paint order** uses z-index, then the paint sequence within one parent
  (borders, `::before`, DOM order, `::after`) only. Not modelled: a positioned
  `z-index: auto` element painting above later non-positioned siblings, inline
  text painting above block backgrounds, and order across stacking contexts.
- A child with a **negative z-index** sits under the parent's border pins
  (`::borders`), where CSS would paint it above the parent's border.
- **`currentColor`** in SVG markup resolves to the root `<svg>` element's computed
  `color`, not to each descendant's own.
- **SVG colours** in `oklch()`, `color()` and other non-`rgb()` functions, and fills
  set in an inline `style` attribute, are left unchanged.
- **`::before`/`::after` boxes** are measured with the text of their quoted strings only:
  `counter()`, `attr()`, quotes and images add no width, so such a box comes out narrower than
  the browser draws it.
- **Inlined images:** each url gets 10 s (request and body together), six urls are
  fetched at once, an image over 5 MB keeps its url, and once the inlined images would pass
  48 MB in all the rest keep their urls. A `data:` url the page wrote itself counts first; one
  over 5 MB, or past the 48 MB, is removed from the export with its fills.
- **A page whose Content Security Policy blocks inline styles** ignores the measuring
  `<style>` rule, so each `::before`/`::after` box comes out where upstream measured it: an
  empty span placed after the real pseudo-element. For such a page, export from Playwright with
  `bypassCSP: true` on the browser context.
- **`<use>` elements are rewritten in the live page:** `htmlToFigma` replaces each SVG `<use>`
  with its symbol's markup before it reads the page (upstream behaviour), and does not put
  them back. Export from a tab you will reload afterwards.

MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
