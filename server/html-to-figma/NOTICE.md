# Derived from html-figma (browser-side serializer)

The files in this directory are a rewrite of the browser half of
[sergcen/html-to-figma](https://github.com/sergcen/html-to-figma)
(npm package `html-figma`, version 0.3.1, commit
`27dc42d04836044b1e04b3943c5e535db7f86e25`), licensed under the MIT License. The
relay first vendored upstream's files with patches; they were later condensed into
the four modules here, with the same output.

Copyright (c) Sergei Savelev

Kept here because the upstream package is unmaintained (last release ~5 years
ago) and the relay serves its own copy of the browser half at
`/html-to-figma.js`, so agents no longer bundle html-figma themselves. The
Figma-side renderer lives separately in `plugin/src/html-figma/`.

- `index.ts` — `htmlToFigma` and `htmlToFigmaAsync`: walks the page, builds the layer tree.
- `layer.ts` — one element, pseudo-element or text node → one layer, with its constraints.
- `css.ts` — computed CSS values → Figma values, and SVG colour clean-up.
- `images.ts` — which address an `<img>` gets, and embedding images in the export.
- `skipped.ts` — counts the CSS that can't be carried over.

## Where it differs from upstream

- Children are ordered top-most first, in CSS paint order, and each layer goes under its nearest
  ancestor that became a layer, so children of a parent with no box (`display: contents`,
  `<picture>`) are kept. When the exported element itself has no box and holds several layers, a
  frame goes around them.
- The root layer carries `relaySerializer: 1` and `relaySkipped`.
- A `::before`/`::after` is measured with its text, in its own place, while the real one is
  switched off by one `<style>` rule for the whole export; the page is put back afterwards.
- Text layers carry `fontWeight`; SVG colours are rewritten to hex; an `<img>` in a `<picture>`
  takes the source the browser chose.
- What a zero-width box clips is hidden too, and `overflow` on a `display: contents` element is
  not counted.
- `htmlToFigmaAsync` fetches images in the page; upstream's `processImages` is gone.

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
