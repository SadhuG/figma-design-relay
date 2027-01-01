# Phase 3: Find layers

[← Overview](00-overview.md) · Previous: [2 Edit and see](02-edit-and-see.md)

## What changes for you

- "Find every text that says Get started" or "what is in this section" is one quick question with a
  short answer. The agent writes no code for it, and a wrong guess at Figma's API can't break it.

## Goal and scope

Release 0.18.0, branch `feat/find-layers`. One new read-only tool.

- **In:** R-LOOP-05, R-LOOP-06.
- **Out:** changing layers in bulk; searching several files (`search_design_system` does that for
  components); regular expressions.

## Requirements

From the [spec](../../specs/2026-12-27-agent-daily-loop-requirements.md):

- **R-LOOP-05** `find_layers` searches by name, text and type, or outlines a root.
- **R-LOOP-06** `details: true` adds font, fill, layout and main component.

## Dependencies

Phase 2 merged into `dev`. Follow the `add-mcp-tool` skill.

## Tasks

### Task 1: The walk [R-LOOP-05]

**Files:**

- Create: `plugin/src/main/find-layers.ts`
- Test: `plugin/src/main/find-layers.test.ts`

**Interfaces:**

- Produces: `findLayers(roots: readonly (PageNode | SceneNode)[], query: LayerQuery, pause?: () => Promise<void>): Promise<LayerSearch>`;
  `LayerQuery = { name?: string; text?: string; types?: string[]; maxDepth?: number; limit?: number; details?: boolean }`;
  `LayerSearch = { layers: FoundLayer[]; total: number; truncated: boolean; stoppedAt?: number }`;
  `FoundLayer = { id; type; name; path; x; y; width; height; text?; hidden?: true; childCount?; details? }`.

- [x] **Step 1: Write the failing tests.** `name` and `text` match any part, ignoring case, and
      several filters must all match. `x` and `y` are relative to the root (to the page when the root is
      a page), rounded to whole pixels. `path` joins the ancestors' names below the root with " / ".
      `text` is cut to 200 characters and ends with "…" when cut. A hidden layer, or one inside a hidden
      parent, has `hidden: true`. Without a filter: to `maxDepth` 3 by default, instances listed but not
      entered, `childCount` on anything not entered. With a filter: every depth, instances entered.
      `limit` defaults to 200 and holds at 1,000; `total` counts matches past it. The walk stops at
      50,000 layers with `stoppedAt: 50000` and `truncated: true`, calling `pause` every 1,000 layers.
- [x] **Step 2: Run them.** Run: `cd plugin && bun test src/main/find-layers.test.ts`. Expected:
      FAIL, no such module.
- [x] **Step 3: Implement**, with an explicit stack, so a deep file can't overflow the call stack.
- [x] **Step 4: Run them again.** Expected: PASS.
- [x] **Step 5: Commit** `feat(plugin): find and outline layers`.

### Task 2: Details [R-LOOP-06]

**Files:**

- Modify: `plugin/src/main/find-layers.ts`
- Test: `plugin/src/main/find-layers.test.ts`

- [x] **Step 1: Write the failing tests.** Text: `Inter Semi Bold 16/24`; `mixed` when styles differ.
      Fill: `#1a2b3c`, `#1a2b3c 50%`, `IMAGE`, `GRADIENT_LINEAR`, joined with ", ", hidden fills left
      out. Auto layout: `VERTICAL gap 16 padding 24 16 24 16` (top, right, bottom, left). Instance:
      `Button / State=Hover`, from `getMainComponentAsync`, looked up for returned layers only and in one
      `Promise.all`; a failed lookup leaves the field out.
- [x] **Step 2: Implement and run.** Run: `cd plugin && bun test src/main/find-layers.test.ts`.
      Expected: PASS.
- [x] **Step 3: Commit** `feat(plugin): describe the layers found`.

### Task 3: The tool [R-LOOP-05, R-LOOP-06]

**Files:**

- Modify: `plugin/src/main/code.ts` (`handlers`), `server/src/schema.ts`,
  `server/src/tool-descriptions.ts`, `server/src/reads.ts`, `server/src/instructions.ts`
- Test: `server/src/schema.test.ts`, `server/src/rpc.test.ts`, `plugin/src/main/dispatcher.test.ts`

**Interfaces:**

- Consumes: `findLayers`.
- Produces: the MCP tool `find_layers` with `nodeId` (a layer or page; the current page when left
  out), `allPages`, `name`, `text`, `types`, `maxDepth`, `limit`, `details`, `fileKey`.

- [x] **Step 1: Write the failing tests:** every parameter survives the follower hop; `nodeId` with
      `allPages` is refused, naming both; `allPages` without a filter is refused; an unknown node says to
      look it up again; a page that isn't loaded is loaded first; the tool is a read, so it runs in Dev
      Mode and doesn't wait behind a script.
- [x] **Step 2: Wire it.** Description's first sentence: "Find layers in the connected file by name,
      text or type, or outline what is inside a layer or page: names, positions, sizes and text only, not
      full properties (use get_node for those)."
- [x] **Step 3: Instructions:** in TOOLS, "To look something up, call find_layers instead of writing a
      script." Stay under 2,500 characters.
- [x] **Step 4: Run** both suites and both builds. Expected: 0 fail.
- [x] **Step 5: Commit** `feat: find_layers, a quick way to look things up`.

### Task 4: Live check and ship

- [x] **Step 1:** through a follower, in design, FigJam and Slides: by name, by text, by type, an
      outline, every page. In the largest file open, record the time and the reply's size beside the same
      question asked with `run_script`. Recorded in `docs/reference/2027-01-02-find-layers-live-check.md`.
- [x] **Step 2:** docs: README row and total (102), `docs/guides/agent-guide.md`, CLAUDE.md's tool
      count and Layout, `.claude/rules/plugin.md`.
- [x] **Step 3: `finish-task`** for 0.18.0.

## Acceptance

- The three commonest lookups (by name, by text, "what is in here") need no script.
- No answer is cut without saying so.
