# The agent's daily loop: overview

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this
> plan task by task. Load this file plus the one phase file you are working on. Steps use checkbox
> (`- [ ]`) syntax for tracking.

## Project

**Goal:** Fewer failed scripts, fewer round trips after an edit, and no hand-written code just to
find a layer.

**Architecture:** Release 1 is in the plugin: the guarded `figma` a script receives retries its
lookups. Release 2 is in the relay server: `run_script` asks the same file for pictures once the
script has answered. Release 3 adds one read tool: a plain tree walk in the plugin, and a schema and
description on the server.

**Tech stack:** TypeScript, Bun, `zod`, `@modelcontextprotocol/sdk`, the Figma Plugin API. No new
dependencies.

**Spec:** [requirements](../../specs/2026-12-27-agent-daily-loop-requirements.md), the source of
every `R-LOOP-…` id here.

### What you'll notice

- **Release 1 (0.16.0).** When Figma loses its connection for a moment, a script waits and carries
  on. When it can't, the message says it wasn't the script's fault.
- **Release 2 (0.17.0).** An agent's edit comes back with a picture of the result.
- **Release 3 (0.18.0).** "Find every layer called Navbar" is one quick call with a short answer.

## Decisions

| Topic                    | Decision                                                                                                                                                                                                                                      |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Order                    | 0.15.3 (the slim server) merges into `dev` first. Then one release at a time: its own branch, worktree and dev slot, live check, review, PR → `dev`, merged before the next starts.                                                           |
| What is retried          | Lookups on `figma` and `figma.variables` that only read. Not methods on nodes (`page.loadAsync`, `getMainComponentAsync`): scripts get Figma's real node objects, and wrapping those would slow and risk every script. R-LOOP-02 covers them. |
| How long                 | A deadline of 60 s from the script's first connection failure, not a sum of waits: 100 lookups in one `Promise.all` wait together.                                                                                                            |
| Where the picture is cut | On the server, through the code `get_screenshot` uses. The plugin gets two ordinary requests, so an older plugin works too.                                                                                                                   |
| Naming a new layer       | A key of the returned object: `return { card }` with `screenshot: ["card"]`. Node ids contain a colon or an `I…;…` form, so the two can't be confused.                                                                                        |
| Tool count               | 101 → 102: `find_layers`, in release 3.                                                                                                                                                                                                       |

## Global constraints

- Bun for every repo command. LF line endings. Prettier via `bun run format`.
- A call that is valid today keeps its result shape; additions are opt-in or extra blocks.
- Every new parameter and tool works the same through a follower.
- An error says what to do next. A description's first sentence says where the relay is narrower
  than Figma's own server.
- Write regex-bearing source with the Edit or Write tools, never a heredoc.
- MCP `instructions` stay under 2,500 characters.
- Each release ends with `live-figma-check` in every affected editor, then `finish-task`: facts,
  minor bump, GPT-6.2-Sol review, PR → `dev`, and the `dev` → `main` PR left for the user.

## Review focus

1. **100 lookups fail together in a `Promise.all`.** Expected: all are tried again, and the script
   ends within the deadline. Pinned in 1, Task 1.
2. **The script is cancelled during a retry's wait.** Expected: it stops as cancelled, with no
   further lookup. Pinned in 1, Task 1.
3. **The script returns nothing, or a key that holds no layer.** Expected: the script's result plus
   one line naming the keys it did return. Pinned in 2, Task 1.
4. **Another file takes the key between the script and its picture.** Expected: no picture of the
   wrong file. Pinned in 2, Task 2.
5. **`find_layers` on a page of 50,000 layers, or with no filter at the page root.** Expected: a
   bounded answer that says it was cut. Pinned in 3, Task 1.

## Phases

| #   | Phase                                  | Summary                                                                                              | Release | Status      |
| --- | -------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------- | ----------- |
| 1   | [Lookup retries](01-lookup-retries.md) | Script lookups wait out a short connection loss; the error that remains says what to do.             | 1       | done        |
| 2   | [Edit and see](02-edit-and-see.md)     | `run_script`'s `screenshot` returns pictures of the layers it names, and never costs the edit.       | 2       | in progress |
| 3   | [Find layers](03-find-layers.md)       | One read tool that finds or outlines layers by name, text and type, with styling details on request. | 3       | not started |
