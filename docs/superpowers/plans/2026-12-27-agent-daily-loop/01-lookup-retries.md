# Phase 1: Lookup retries

[← Overview](00-overview.md) · Next: [2 Edit and see →](02-edit-and-see.md)

## What changes for you

- An agent's script no longer dies because Figma lost its connection for a few seconds.
- When Figma stays unreachable, the agent is told that its code is fine and what to check, instead of
  rewriting a script that had nothing wrong with it.

## Goal and scope

Release 0.16.0, branch `feat/script-lookup-retries`. Plugin only, apart from docs.

- **In:** R-LOOP-01, R-LOOP-02.
- **Out:** methods on nodes, writes, and tools other than `run_script` (they get the hint only).

## Requirements

From the [spec](../../specs/2026-12-27-agent-daily-loop-requirements.md):

- **R-LOOP-01** `figma.*` lookups in a script retry after 2 s and 5 s, within 60 s of the first failure.
- **R-LOOP-02** The error that remains carries a next step.

## Dependencies

0.15.3 merged into `dev`.

## Tasks

### Task 1: Retry the lookups [R-LOOP-01]

**Files:**

- Create: `plugin/src/main/lookup-retry.ts`
- Test: `plugin/src/main/lookup-retry.test.ts`
- Modify: `plugin/src/main/script-guard.ts` (`guardFigma`, `wrapMethod`), `plugin/src/main/code.ts`
  (`runScriptRequest`)
- Test: `plugin/src/main/script-guard.test.ts`

**Interfaces:**

- Consumes: `retryTransient(run, spend, { deadline, sleep })` from `retry.ts`.
- Produces: `RETRY_WINDOW_MS = 60_000`; `isLookup(key: string | symbol): boolean`;
  `lookupRetry(limits?: { now?: () => number; sleep?: (ms: number) => Promise<void>; ended?: () => boolean }): <T>(run: () => T | Promise<T>) => T | Promise<T>`,
  one per script. `guardFigma(figma, token, onSetCurrentPage?, retryLookup?)`.

- [x] **Step 1: Write the failing tests** in `lookup-retry.test.ts`: `isLookup` is true for exactly
      `getNodeByIdAsync`, `getStyleByIdAsync`, `getLocalPaintStylesAsync`, `getLocalTextStylesAsync`,
      `getLocalEffectStylesAsync`, `getLocalGridStylesAsync`, `loadAllPagesAsync`, `loadFontAsync`,
      `listAvailableFontsAsync`, `getVariableByIdAsync`, `getVariableCollectionByIdAsync`,
      `getLocalVariablesAsync` and `getLocalVariableCollectionsAsync`, and false for
      `setCurrentPageAsync`, `createNodeFromJSXAsync`, `importComponentByKeyAsync` and `createFrame`.
      With a fake clock: 100 lookups that each fail once together all succeed after one 2 s wait; a
      lookup that first fails 49 s after the script's first failure is not tried again, since Figma's own 10 s would end past
      the minute; a lookup still waiting when its script ends never calls Figma again; any other error
      thrown at once is still thrown at once.
- [x] **Step 2: Run them.** Run: `cd plugin && bun test src/main/lookup-retry.test.ts`. Expected:
      FAIL, no such module.
- [x] **Step 3: Implement `lookup-retry.ts`.** The deadline starts at the first failure: give
      `retryTransient` a `deadline` whose `at` is a getter, since it reads `at` only after a failure.
- [x] **Step 4: Write the failing guard tests**: a guarded `getNodeByIdAsync` and
      `variables.getVariableByIdAsync` that fail once succeed; `createFrame` that throws the same text
      throws at once and runs once; with the token cancelled during the wait the lookup rejects with
      `CancelledError` and Figma isn't called again; without `retryLookup` nothing is retried.
- [x] **Step 5: Implement in `wrapMethod`.** For a lookup, run `checked(call)` inside `retryLookup`,
      so each attempt checks the token. Pass `lookupRetry()` from `runScriptRequest`.
- [x] **Step 6: Run** `cd plugin && bun test && bun run typecheck`. Expected: 0 fail, 0 errors.
- [x] **Step 7: Commit** `feat(plugin): retry a script's lookups when Figma loses its connection`.

### Task 2: Say what the error means [R-LOOP-02]

**Files:**

- Modify: `plugin/src/main/error-hints.ts` (`HINTS`), `docs/guides/run-script.md`,
  `docs/guides/agent-guide.md`
- Test: `plugin/src/main/error-hints.test.ts`

- [x] **Step 1: Write the failing test**, a row for
      `Unable to establish connection to Figma after 10 seconds. Please check your internet connection.`
      with the hint in Step 2.
- [x] **Step 2: Add the hint**, exactly: "Figma could not reach its own servers for a moment; the
      code is not the cause. Ask the user to bring the Figma window to the front, or to minimise and restore it if it already is (Figma slows down when it is hidden), and to check their connection. If this was a script, inspect what it
      already changed, then run it again."
- [x] **Step 3: Document** in both guides: which lookups retry, that methods on nodes don't, and that
      a script can take up to about a minute longer.
- [x] **Step 4: Run** `cd plugin && bun test`. Expected: 0 fail.
- [x] **Step 5: Commit** `feat(plugin): explain Figma's connection error`.

### Task 3: Live check and ship

- [x] **Step 1: Normal use, in design, FigJam and Slides:** a script with 200 lookups in one
      `Promise.all` takes no longer than on 0.15.3 (median of 5, within 10%).
- [x] **Step 2: Simulated connection loss,** in a design file: a temporary build throws Figma's error
      from chosen methods, below the code that retries. Expected: a script answers normally after one
      and after two failures, 100 lookups wait together, a call that writes runs once, and a cancel or
      the script's end stops the retry. Figma's methods can't be replaced from a script.
- [ ] **Step 3: Real connection loss,** when the network can be switched off without interrupting
      other work: start a script that waits 5 s and then looks up a style, and switch the network off
      for about 12 s as it starts. Expected: the script answers normally after the network returns.
- [ ] **Step 4: `finish-task`** for 0.16.0.

## Acceptance

- Every test above passes; type-check is clean.
- A script that meets one short connection loss in a lookup finishes without the agent doing anything.
- A script with no connection loss behaves and performs as before.
