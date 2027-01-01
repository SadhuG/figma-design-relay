# Phase 2: Edit and see

[← Overview](00-overview.md) · Previous: [1 Lookup retries](01-lookup-retries.md) · Next: [3 Find layers →](03-find-layers.md)

## What changes for you

- An agent changes a card and the reply shows the card. It no longer asks for a screenshot as a
  second step, so each round of changes is shorter.

## Goal and scope

Release 0.17.0, branch `feat/script-screenshot`. Server only, apart from the version.

- **In:** R-LOOP-03, R-LOOP-04, for `run_script`.
- **Out:** other editing tools; saving files (`save_screenshots`); pictures for a job read with
  `get_job`.

## Requirements

From the [spec](../../specs/2026-12-27-agent-daily-loop-requirements.md):

- **R-LOOP-03** `screenshot` names one to three layers; their pictures follow the result.
- **R-LOOP-04** A picture that fails is one line of text, never an error.

## Dependencies

Phase 1 merged into `dev`.

## Tasks

### Task 1: Which layers to show [R-LOOP-03]

**Files:**

- Create: `server/src/script-screenshot.ts`
- Test: `server/src/script-screenshot.test.ts`
- Modify: `server/src/schema.ts` (`run_script`)

**Interfaces:**

- Produces: `screenshotTargets(wanted: string[], data: unknown): { ids: string[]; notes: string[] }`,
  where `data` is a script's `{ ok, value }`.

- [x] **Step 1: Write the failing tests.** `["1:2"]` gives `1:2` whatever the script returned. With
      `value = { card: { id: "3:4", name: "Card", type: "FRAME" }, id: "5:6", n: 7 }`: `["card"]` gives
      `3:4`, `["id"]` gives `5:6`, and `["n"]` and `["nope"]` give no id and the note
      `No picture of "n": the script returned no layer under that key. Keys returned: card, id, n.`
      A repeated layer appears once. A script that returned nothing, or a truncated result, gives a note
      that says so.
- [x] **Step 2: Run them.** Run: `cd server && bun test src/script-screenshot.test.ts`. Expected:
      FAIL, no such module.
- [x] **Step 3: Implement `screenshotTargets`**, and add `screenshot` to the schema: an optional array
      of 1 to 3 strings of 1 to 200 characters. Description: "Layers to show after the script: up to 3
      node ids, or keys of the object the script returns that hold a node or its id (return { card },
      screenshot: [\"card\"]). Their images follow the result, so no get_screenshot call is needed."
- [x] **Step 4: Run them again.** Expected: PASS.
- [x] **Step 5: Commit** `feat(server): work out which layers a script wants shown`.

### Task 2: Add the pictures [R-LOOP-03, R-LOOP-04]

**Files:**

- Modify: `server/src/tools.ts` (move `get_screenshot`'s body into a local `takeScreenshot(send, ids, params)`
  both use; `run_script`), `server/src/tool-descriptions.ts`, `server/src/instructions.ts`
- Test: `server/src/tools.test.ts`, `server/src/rpc.test.ts`

**Interfaces:**

- Consumes: `screenshotTargets`; `sameFileSender(send, fileKey)` from `same-file.ts`.

- [x] **Step 1: Write the failing tests**, on the harness with a fake plugin: the reply is the
      script's JSON, then a line and an image per layer; `screenshot` never reaches the plugin, and the
      same `requestKey` with and without it returns the first job; the picture request carries the key and
      session that ran the script; a script that failed, is `running` or is `queued` sends no picture
      request; a refused or failed picture leaves `isError` unset and adds
      `The script ran. Its picture could not be taken in this call. For the picture alone, call get_screenshot with fileKey "k" and nodeIds ["3:4"]. Do not run the script again.`;
      a call without `screenshot` gives the same bytes as before; all of it again through a follower.
- [x] **Step 2: Run them and see them fail.** Run: `cd server && bun test src/tools.test.ts src/rpc.test.ts`.
- [x] **Step 3: Implement.** Take the image slot (`runner.reserve()`) only once the script has
      answered, so a long script never holds it. For `running` and `queued`, add
      `No picture yet: the script is still running. When get_job shows it done, call get_screenshot with fileKey "k" and as nodeIds "3:4".`
- [x] **Step 4: Tell agents.** In `run_script`'s description under RESULT, and in the instructions'
      TOOLS section: pass `screenshot` to see an edit in the same call. Check the instructions stay
      under 2,500 characters (`instructions` test).
- [x] **Step 5: Run** `cd server && bun test && bun run build`. Expected: 0 fail.
- [x] **Step 6: Commit** `feat(server): run_script can show the layers it changed`.

### Task 3: Live check and ship

- [x] **Step 1:** through a follower, in design, FigJam and Slides: a new layer by key, an existing
      layer by id, three layers at once, a 9,000 px tall frame (tiles or files, as `get_screenshot`), a
      deleted layer's id (one line, no error). Recorded in
      [the live check](../../../reference/2027-01-02-script-screenshot-live-check.md).
- [x] **Step 2:** docs: `docs/guides/run-script.md`, `docs/guides/agent-guide.md`, README's row.
- [ ] **Step 3: `finish-task`** for 0.17.0.

## Acceptance

- One call edits and shows, in all three editors, as leader and follower.
- No failure to take a picture ever makes an agent think its edit failed.
