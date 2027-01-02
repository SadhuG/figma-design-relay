# Newer Figma styling: overview

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task by task. Load this file
> plus the one phase file you are working on. Steps use checkbox (`- [ ]`) syntax for tracking.

## Project

**Goal:** An agent sees all of a layer's styling, and never deletes the part it wasn't told about.

**Architecture:** One description of an effect, a fill and a grid is shared by reading and writing:
`node-fields.ts` turns Figma's objects into it, and the setters turn it back. The server's schemas
check it before anything reaches Figma. The code output reads the same description.

**Tech stack:** TypeScript, Bun, `zod`, the Figma Plugin API (typings 1.142.0, as installed). No new
dependencies.

**Spec:** [requirements](../../specs/2027-01-02-newer-styling-requirements.md), the source of every
`R-STYLE-…` id here, and of what Figma really accepts.

### What you'll notice

- **Release 1 (0.19.0).** An agent can soften a card's shadow and your glass stays. It can also add
  glass, noise, texture, progressive blur and patterns.
- **Release 2 (0.20.0).** "Make this a three-column grid and let the first card span two" works, and the
  code it writes is a grid.
- **Release 3 (0.21.0).** Code from a design has its shadows, blurs and see-through fills, and says so
  when something, such as glass, has no match in CSS.

## Decisions

| Topic            | Decision                                                                                                                                                                                                       |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Order            | The fix for lost styling ships first and alone. Each release has its own branch, worktree and dev slot, and is finished through to `main` before the next starts.                                              |
| Replace or merge | `set_effects` still replaces the list, as it says. Reads are now complete, and the reply carries `previousEffects`, so nothing is lost by accident or for good. Merging would make removing an effect a guess. |
| Hidden effects   | Listed with `visible: false`. This adds entries to replies that left them out. Without them a rewrite still deletes them.                                                                                      |
| Hidden fills     | Still left out: no tool writes a list of fills back.                                                                                                                                                           |
| Colours          | `#rrggbb` plus `opacity`, as today. A duotone's second colour is `secondaryColor` plus `secondaryOpacity`. A multitone's `opacity` is the effect's own, so its colour's is `colorOpacity`.                     |
| Variables        | `boundVariables: { radius: "VariableID:1:2" }` on an effect, for reading and writing.                                                                                                                          |
| Shaders          | A shader effect round-trips by `id` and `properties`. No tool lists or imports shaders: this account has none, so it couldn't be checked.                                                                      |
| Grid tracks      | `80` is fixed pixels, `"1fr"` flexible, `"hug"` fits its content, for reading and writing.                                                                                                                     |
| Grid cells       | `row` and `column` count from 0, as in Figma's API and so in scripts. Code output counts from 1, as CSS does.                                                                                                  |
| New grids        | Layers flow into cells by themselves and rows are added as needed, unless `gridRows` is given. A bare Figma grid leaves its layers in no cell at all.                                                          |
| Tool count       | 102 → 103 (`set_pattern_fill`, release 1) → 104 (`place_in_grid`, release 2).                                                                                                                                  |

## Global constraints

- Bun for every repo command. LF line endings. Prettier via `bun run format`.
- A call that is valid today stays valid and keeps the fields it has. What a read adds is listed in
  `docs/reference/serialized-nodes.md`.
- Every check runs before the first write: a refused call changes nothing and says what to do next.
- Every new parameter and tool works the same through a follower. Node ids travel on `nodeIds`.
- New plugin modules take Figma lookups as parameters. The folders behind `registry.ts` may name `figma`.
- A new write tool gets its `CAPABILITIES` entry in the same commit, and follows the `add-mcp-tool` skill.
- A description's first sentence says where the relay is narrower than Figma's own server.
- Write regex-bearing source with the Edit or Write tools, never a heredoc.
- Each release starts with `start-feature`, and ends with `live-figma-check` in the scratch files (DS and
  the two untitled ones), then `finish-task`: facts, minor bump, GPT-6.3-Astra review, PR → `dev`, and the
  `dev` → `main` PR left for the user.

## Review focus

1. **An effect kind Figma adds next year.** Expected: listed as `unsupported: true`, never missing, and
   `set_effects` refuses it rather than dropping it. Pinned in 1, Tasks 1 and 2.
2. **A shadow whose colour or blur is a variable.** Expected: after a read and a write it is still
   bound. Pinned in 1, Task 2.
3. **An image or a variable added to a layer that has a pattern fill.** Expected: the pattern stays.
   Pinned in 1, Task 3.
4. **Placing one layer in a grid whose layers flow by themselves.** Expected: the others keep their
   cells. Pinned in 2, Task 3.
5. **A colour token on a see-through fill, as code.** Expected: the token's name and the opacity
   both survive. Pinned in 3, Task 1.

## Phases

| #   | Phase                                    | Summary                                                                                               | Release | Status      |
| --- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------- | ----------- |
| 1   | [Effects and fills](01-effects-fills.md) | Reads list every effect and fill; `set_effects` takes them all back; patterns survive and can be set. | 1       | not started |
| 2   | [Grid](02-grid.md)                       | Grids are read, made, filled and written as code; spacing can be even.                                | 2       | not started |
| 3   | [Code output](03-code-output.md)         | Reference code carries opacity, shadows and blurs, and names what CSS can't do.                       | 3       | not started |
