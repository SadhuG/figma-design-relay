# Phase 4c: HTML import

[← Overview](00-overview.md) · Previous: [← 4b Reads and canvas](04b-reads-canvas.md) · Next:
[4d Reliability dashboard and ship →](04d-dashboard.md)

## What changes for you

- The list of HTML-import workarounds gets checked against today's build. Fixed ones are crossed
  off in the agent guide; the rest stay, marked as still needed.
- Grey image fills and wrong stacking order are fixed where the importer can fix them.
- After an import, the agent is told what it couldn't bring across ("3 gradients, 2 ::before
  elements skipped"), so missing pieces are no surprise.

## Goal and scope

Re-test each HTML-import problem from the memories on the current build, fix what the importer
can, and report skipped CSS. Same branch as 4a.

- **In:** R-CAP-02.
- **Out:** a new importer; CSS features the vendored importer has no model for.

## Requirements

From the [spec](../../specs/2026-11-02-relay-reliability-requirements.md):

- **R-CAP-02** Re-test image fills, stacking order, font weights, polygon fills, gradients,
  pseudo-elements, transforms and text width, and record each in the agent guide; fix image
  formats beyond `intArr` and stacking order if still open; `import_html_layers` returns the
  skipped CSS features with counts.

## Dependencies

4a on the branch (`retryTransient` already wraps the importer's image uploads from release 1).

## Implementation notes

- **Plugin:** `plugin/src/html-figma/` (the vendored importer),
  `plugin/src/html-figma/fixtures/fidelity.html` and its exported JSON (new),
  `plugin/src/main/code.ts`.
- **Server:** `server/src/tools.ts` (the `import_html_layers` description).
- **Docs:** `docs/guides/agent-guide.md`.
- Fixes run against the fixture's exported JSON, so they are tested without a browser.

## Tasks

### Task 1: Fixture and re-test [R-CAP-02]

**Files:**

- Create: `plugin/src/html-figma/fixtures/fidelity.html`,
  `plugin/src/html-figma/fixtures/fidelity.json`
- Modify: `docs/guides/agent-guide.md`

- [ ] **Step 1: Build the fixture page.** One page with: image fills (data URL and file), stacking
      with `z-index`, font weights 400, 500, 600 and 700, SVG polygon fills, a linear gradient,
      `::before`, a rotated square, and wrapped mixed inline text. Export its layer JSON next to
      it.
- [ ] **Step 2: Import it live** through the Dev plugin and screenshot the result.
  - Expected: each feature recorded in the agent guide as `fixed in v0.15.0` or `still needed`.
- [ ] **Step 3: Commit** `test(html-import): fidelity fixture and re-test results`.

### Task 2: Fix what the importer owns [R-CAP-02]

**Files:**

- Modify: `plugin/src/html-figma/` (image formats beyond `intArr`, stacking order), with tests
  beside the files changed

- [ ] **Step 1: Write a failing test** on the fixture JSON for one open item (for example
      `JPEG data URL becomes an image fill`, `z-index 2 sits above z-index 1`).
- [ ] **Step 2: Run it and see it fail.**
  - Run: `cd plugin && bun test src/html-figma`
  - Expected: FAIL on the new case.
- [ ] **Step 3: Fix the importer** for that item.
- [ ] **Step 4: Run it and see it pass.**
  - Run: `cd plugin && bun test && bun run typecheck`
  - Expected: PASS; zero type errors.
- [ ] **Step 5: Commit** `fix(html-import): <item>`. Repeat Steps 1–5 for each open item the
      importer can fix.

### Task 3: Report skipped CSS [R-CAP-02]

**Files:**

- Modify: `plugin/src/main/code.ts` (the `import_html_layers` result gains
  `skipped: Array<{ feature: string; count: number }>`), `server/src/tools.ts` (description)
- Test: `plugin/src/html-figma/` (the importer's test beside the counting code)

- [ ] **Step 1: Write the failing test:** the fixture import reports `gradient`,
      `pseudo-element` and `transform` with their counts.
- [ ] **Step 2: Run it and see it fail.**
  - Run: `cd plugin && bun test src/html-figma`
  - Expected: FAIL, `skipped` is missing.
- [ ] **Step 3: Implement** the counting and the result field.
- [ ] **Step 4: Run it and see it pass.**
  - Run: `cd plugin && bun test && bun run build`
  - Expected: PASS; the build succeeds.
- [ ] **Step 5: Commit** `feat: import_html_layers reports skipped CSS`.

## Acceptance checks

- The fixture imports with every listed problem fixed or reported in `skipped`.
- The agent guide marks each problem fixed or still needed.
- Plugin tests green; typecheck zero errors.
