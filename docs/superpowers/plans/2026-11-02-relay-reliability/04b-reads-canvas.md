# Phase 4b: Reads and canvas

[← Overview](00-overview.md) · Previous: [← 4a Scripts and images](04a-scripts-images.md) · Next:
[4c HTML import →](04c-html-import.md)

## What changes for you

- An agent can read your largest page in parts instead of getting a cut-off copy.
- Asked to "add the new screen next to the others", an agent finds an empty spot that overlaps
  nothing.
- Agents keep short project notes inside the Figma file: what they built, where, and what's left.
  The next session picks up from them.
- If your Figma plan allows one variable mode per collection, the relay remembers that and says
  so up front, before a script fails half-way.

## Goal and scope

Big reads come in pages; agents find free canvas space and keep notes in the file; plan limits
are known before editing. Same branch as 4a.

- **In:** R-VIS-02, R-CANVAS-01, R-CANVAS-02, R-CAP-01.
- **Out:** HTML import (4c), the dashboard (4d).

## Requirements

From the [spec](../../specs/2026-11-02-relay-reliability-requirements.md):

- **R-VIS-02** `get_design_context`, `get_document` and `get_metadata` stop at 150,000 characters
  on a whole node and return a `cursor`; a stale cursor says the document changed. As shipped
  (ruling R1), `get_metadata` has no cursor: it returns a page list, which stays small.
- **R-CANVAS-01** `find_free_space` returns a non-overlapping position with a 200 px gap, near a
  node if asked; changes nothing.
- **R-CANVAS-02** Notes in document plugin data, at most 20,000 characters, each entry with time
  and agent; `list_files` says when a file has notes.
- **R-CAP-01** `whoami` reports learned limits, variable modes per collection first; R-GUIDE-03's
  hint names the remembered number.

## Dependencies

4a on the branch. Release 1's `withHint`.

## Implementation notes

- **Plugin:** `plugin/src/main/serializer.ts`, `plugin/src/main/free-space.ts`,
  `plugin/src/main/file-notes.ts`, `plugin/src/main/plan-limits.ts` (new),
  `plugin/src/main/error-hints.ts`, `plugin/src/main/code.ts`.
- **Server:** `server/src/schema.ts`, `server/src/tools.ts` (the 200,000-character truncation
  becomes paging).
- **Docs:** `README.md` tool rows, `.claude/CLAUDE.md` tool count (71, then 72).
- A cursor carries a `version` the plugin bumps on each `nodechange` of the current page, so a
  page read after an edit is refused rather than stitched from two states.

## Tasks

### Task 1: Paged reads [R-VIS-02]

**Files:**

- Modify: `plugin/src/main/serializer.ts` (stop at a character budget on a whole node and return
  a cursor), `server/src/schema.ts` (`cursor?: string` on `get_design_context`, `get_document`,
  `get_metadata`), `server/src/tools.ts`
- Test: `plugin/src/main/serializer.test.ts`

**Interfaces:**

- Produces: `export const READ_PAGE_CHARS = 150_000`. A cursor is the base64 of
  `{ rootId: string, path: number[], version: number }`. A cursor whose `version` no longer
  matches answers `the document changed since this cursor; read again from the start`.

- [ ] **Step 1: Write the failing tests** on a synthetic 5,000-node tree:
  - `pages end on whole nodes`; `pages concatenate to the full read`;
    `stale cursor says the document changed`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd plugin && bun test src/main/serializer.test.ts`
  - Expected: FAIL on the new cases.
- [ ] **Step 3: Implement** the budgeted walk and the cursor.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `(cd plugin && bun test && bun run typecheck)`, then `(cd server && bun test)`
  - Expected: PASS everywhere.
- [ ] **Step 5: Commit** `feat: paged reads`.

### Task 2: `find_free_space` [R-CANVAS-01]

**Files:**

- Create: `plugin/src/main/free-space.ts`, `plugin/src/main/free-space.test.ts`
- Modify: `server/src/schema.ts`, `server/src/tools.ts`, `plugin/src/main/code.ts`, `README.md`,
  `.claude/CLAUDE.md` (tool count 71)

**Interfaces:**

- Produces: `export function findFreeSpace(occupied: Rect[], size: { width: number; height: number }, opts?: { gap?: number; near?: Rect; prefer?: "right" | "below"; bounds?: Rect }): Rect`
  (default gap 200). It scans candidate positions right of and below each occupied rect, nearest
  to `near` first.
- Tool input: `{ pageId?: string; sectionId?: string; width: number; height: number; nearNodeId?: string; prefer?: "right" | "below"; gap?: number; fileKey?: string }`.
  Read-only in `CAPABILITIES`.

- [ ] **Step 1: Write the failing tests:**
  - `empty page returns origin`; `never overlaps with the gap`;
    `prefers right of the near node`; `section bounds respected`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd plugin && bun test src/main/free-space.test.ts`
  - Expected: FAIL, module not found.
- [ ] **Step 3: Implement** the search and the tool (`add-mcp-tool`).
- [ ] **Step 4: Run them and see them pass.**
  - Run: `(cd plugin && bun test && bun run typecheck)`, then `(cd server && bun test)`
  - Expected: PASS everywhere.
- [ ] **Step 5: Commit** `feat: find_free_space`.

### Task 3: `file_notes` [R-CANVAS-02]

**Files:**

- Create: `plugin/src/main/file-notes.ts`, `plugin/src/main/file-notes.test.ts`
- Modify: `server/src/schema.ts`, `server/src/tools.ts`, `plugin/src/main/code.ts` (`list_files`
  status gains `hasNotes`), `README.md`, `.claude/CLAUDE.md` (tool count 72)

**Interfaces:**

- `file_notes` input `{ action: "read" | "append" | "replace"; text?: string; fileKey?: string }`.
  Entries are `{ at: string (ISO time), agent: string, text: string }` in `figma.root` plugin
  data `relayNotes`, at most 20,000 characters in total. An append past the cap is refused with
  the current size and a suggestion to `replace`.

- [ ] **Step 1: Write the failing tests:**
  - `append adds time and agent`; `cap refuses with the size`; `replace overwrites`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd plugin && bun test src/main/file-notes.test.ts`
  - Expected: FAIL, module not found.
- [ ] **Step 3: Implement** the store, `hasNotes` and the tool (`add-mcp-tool`).
- [ ] **Step 4: Run them and see them pass.**
  - Run: `(cd plugin && bun test && bun run typecheck)`, then `(cd server && bun test)`
  - Expected: PASS everywhere.
- [ ] **Step 5: Commit** `feat: file_notes`.

### Task 4: Plan limits [R-CAP-01]

**Files:**

- Create: `plugin/src/main/plan-limits.ts`, `plugin/src/main/plan-limits.test.ts`
- Modify: `plugin/src/main/code.ts` (learn from the first `Limited to N modes` refusal; `whoami`
  reports `limits.variableModesPerCollection`), `plugin/src/main/error-hints.ts`

**Interfaces:**

- Produces: `export class PlanLimits { learn(message: string): void; get(): { variableModesPerCollection?: number } }`.

- [ ] **Step 1: Write the failing tests:**
  - `learns N from the refusal text`; `unknown until learned`;
    `hint names the remembered limit`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `cd plugin && bun test src/main/plan-limits.test.ts src/main/error-hints.test.ts`
  - Expected: FAIL, module not found.
- [ ] **Step 3: Implement** the learner, `whoami`'s field and the hint.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `cd plugin && bun test && bun run typecheck`
  - Expected: PASS; zero type errors.
- [ ] **Step 5: Commit** `feat: whoami reports learned plan limits`.

## Acceptance checks

- Server and plugin tests green; typecheck zero errors; CLAUDE.md says 72 tools.
- The live checks run in 4d's last task.
