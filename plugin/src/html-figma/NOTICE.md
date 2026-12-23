# Vendored: html-figma (figma-side renderer)

The files in this directory are vendored from
[sergcen/html-to-figma](https://github.com/sergcen/html-to-figma)
(npm package `html-figma`, version 0.3.1), licensed under the MIT License.

Copyright (c) Sergei Savelev

Vendored because the upstream package is unmaintained (last release ~5 years
ago) and the plugin only needs the small figma-side renderer
(now `addLayerToFrame` in `figma/index.ts`). The browser-side serializer is vendored and patched
separately in `server/html-to-figma/` (with its own NOTICE), and the relay serves
it at `/html-to-figma.js`.

## Local changes

The renderer has been rewritten; keep these behaviours when re-vendoring:

- `figma/images.ts`: `processImages` runs for any layer type (an `<img>` arrives as a
  FRAME), takes html-figma's `intArr`, a `bytesBase64` string, or a `relayImageRef`
  into the relay's image table (each ref uploaded once per import, its bytes freed
  after), retries Figma's transient upload errors, and drops every IMAGE fill still
  without a hash so the layer's other fills survive. Dropped fills, retries and
  Figma's first upload error are tallied for the result.
- `figma/index.ts`: maps a CSS weight to the family's style names (Medium, SemiBold,
  Bold, …), falling back to Regular; loads images and fonts before creating a
  layer's node; skips keys starting with `relay` (never node properties).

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
