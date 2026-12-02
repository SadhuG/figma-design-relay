---
paths:
  - "docs/**"
---

# Docs rules

`docs/README.md` maps the folders: `guides/` and `reference/` are user-facing, `superpowers/` is the
design history (specs + plans, each markdown with a rendered HTML twin). `docs/superpowers/README.md`
holds the plan-set table, what is not implemented (open live checks included) and how to execute a
plan.

## The HTML pages

- **The markdown is the source of truth.** It is what executor agents read.
- Pages for **phases 2–6 are generated**: `node docs/superpowers/_src/build-plans.mjs`. Never
  hand-edit them — edit the markdown and rebuild. A new generated plan needs an entry in the
  script's `PLANS` array and a card in `docs/superpowers/index.html`.
- The **phase 1 page, the spec page and `index.html` are hand-authored** and not in the generator's
  list. Edit them directly.
- The generator expects a strict shape: `### Task N: Name [R1, R2]`, `**Files:**`,
  `**Interfaces:**`, `- [ ] **Step N: …**`, `Run:` / `Expected:` lines. Run Prettier on the markdown
  **before** regenerating — Prettier reflows lists and the parser reads the reflowed shape — then
  format the HTML.
- **Checkbox state carries through.** `- [x]` renders pre-checked; `doc.js` derives the per-task
  progress. Mark progress in the markdown and rebuild, never in the HTML. Confirm the reported step
  count matches the markdown — a suspiciously low count means steps were dropped.

## Folder plans

Plans written since 2026-10-18 are folders (`plans/YYYY-MM-DD-<slug>/00-overview.md` plus one file
per phase), following the user's rule for small plan files. The generator reads only single-file
plans, so a folder plan has **no `index.html` card**. Its entry in `docs/superpowers/README.md` is
the index. Don't add it to `build-plans.mjs`.

Folder plans from 2026-11-02 on also get one HTML page per markdown file, linked to each other
and to the spec, built by `node docs/superpowers/_src/build-folder-plan.mjs <plan folder>`. It
reads phase ids, releases and status from the overview's `## Phases` table (columns `#`, linked
phase, summary, `Release`, status), requirement priorities from the `…requirements.md` spec the
overview links, and each phase's requirement ids from bold `**R-…**` items under
`## Requirements`. Never hand-edit those pages: edit the markdown, run Prettier on it, rebuild,
then format the HTML. The script prints each page's task and step count; check it against the
markdown. Older folder plans stay markdown-only.

## Moving or renaming a doc

Links to docs live in `README.md`, `CHANGELOG.md`, the plans, the spec, the HTML pages and
`build-plans.mjs`. After a move, `git grep` the old path until nothing matches; relative links
inside moved files (`../reference/…`, `../../plugin/…`) need their depth fixed too.

## After any docs change

`bun run format`, then `bunx prettier --check --ignore-unknown "docs/**/*"` (screenshots are binary
evidence). Docs-only commits use `docs:` and do
not bump the version.
