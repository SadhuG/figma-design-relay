---
name: live-figma-check
description: Use when verifying a figma-design-relay change against a real Figma document, probing a tool through the smoke harness, or debugging a plugin that will not connect, returns bare token ids, or has vanished from list_files.
---

# Checking against a live Figma file

**Required before opening a PR or merging any code that might affect behaviour in Figma.**
Upstream syncs and plugin build changes are included. Test the exact candidate build, cover
each affected editor and changed path, include a follower call for node-addressed tools, and
record the commit/build, setup, cases and results in the repository and PR. Rerun affected
checks after candidate changes. If a required check is unavailable, stop before opening the
PR or merging and ask the user for an explicit exception; automated tests and an unverified
note do not replace live evidence. Docs-only changes are exempt.

`server/.smoke/` drives real tool calls exactly as an MCP client would: `probe.mjs` runs
`run_script`, `call.mjs` runs any tool by name. **Read `server/.smoke/README.md` first** — it covers
the setups (join the client's relay, hold your own leader), how ports follow a worktree's dev slot,
reading the output, and diagnosing the wiring with `netstat`.

```bash
cd server && bun run build
node .smoke/probe.mjs 'return figma.currentPage.name;'
node .smoke/call.mjs get_selection
```

## The machine's setup

- **Stable on 1994, each feature worktree on its dev slot's port** (1995–2019; the `start-feature`
  skill). In a worktree the client's relay, the plugin build and the probes all read the slot, so
  test a change **from its worktree** against the **Dev** plugin — the stable one is still running
  `main`. `server/.smoke/port.mjs` is the harness's single source (`SMOKE_PORT`, else the slot,
  else 1994). Probes join the leader on that port as followers.
- The stable MCP entry is `mcpServers.figma-design-relay` in `~/.claude.json` and must point at the
  **main checkout's** `server/dist/index.js`; each live worktree adds
  `mcpServers.figma-design-relay-dev-<name>` pointing at its own. "Connection closed" at session
  start usually means an entry points somewhere that no longer exists — a worktree removed without
  removing its entry. The old `@gethopp/figma-mcp-bridge` entry (bound to `[::]`, it swallowed
  every probe) is gone — do not bring it back.
- Development-menu imports: exactly one **Figma Design Relay** (the main checkout's
  `plugin/manifest.json`) and one **(Dev: `<name>`, port `<port>`)** per live worktree (its
  `plugin/dist/manifest.json`).

## Steps the Plugin API cannot take

A plugin sees only its own file, so anything across files — putting a design-system instance into a
screen file — needs Figma's own UI. `importComponentByKeyAsync` fails for an unpublished component,
and publishing needs a plan this machine lacks. Drive the desktop app from PowerShell instead of
asking the user (proved 2026-09-27 for the cross-file search check):

1. In the source file, `run_script` creates the instances and sets `figma.currentPage.selection`.
2. `SetForegroundWindow` on the Figma process, then `SendKeys` `^c`. The clipboard's `HTML Format`
   containing `figmeta` proves the copy.
3. `^{TAB}` cycles Figma's tabs; stop when the window title reads `<file> - Figma`.
4. The canvas rarely has keyboard focus after that — a bare `^v` lands nowhere. Click a layer row in
   the Layers panel (keeps the selection, takes focus), then `^v`. Screenshot the window
   (`CopyFromScreen`) to find coordinates.
5. Pasted instances of an unpublished component come in `remote: true` with the source's keys —
   exactly what a library would give.

To close the plugin in a file, `run_script` `setTimeout(() => figma.closePlugin(), 300)`. To
relaunch it, focus that file's tab as in step 4 and send `^%p` (Run last plugin); it reconnects with
the same `relay-…` key. A file runs one plugin at a time, so launching the Dev plugin closes the
stable one there: the stable relay then answers "No plugin connected" until it is relaunched.

**Checking the plugin panel itself** (proved 2026-10-18 for the panel redesign): screenshot the
Figma window with `CopyFromScreen` after `SetProcessDPIAware`, crop the panel and compare it with
its Board 10 card. Click its controls with `SetCursorPos` + `mouse_event` at window-relative
coordinates. Stop and restart `hold-leader.mjs` to drive the disconnected states. For states that change by the second (read progress, chips that expire), capture the panel in a burst from one PowerShell process (`CopyFromScreen` every ~150 ms into one tall image): each new PowerShell process costs 1–2 s, enough to miss a 10 s window. To see what a
real client sends (the panel's agent name), run a headless one through the worktree's relay:
`claude -p "Call the relaydev get_selection tool once" --mcp-config <json naming the worktree's
server/dist/index.js as relaydev> --strict-mcp-config --allowedTools mcp__relaydev__get_selection`.
Claude Code sends `claude-code`.

## Symptoms that cost real time

| Symptom                                                                                                                | Cause and fix                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A `run_script` hangs for minutes in one file while calls to other files return                                         | That file's tab is in the background: Figma held its plugin until the tab came to the front (seen 2026-10-19, loading fonts). Click the file's tab, or keep the file under test in front.                                                                                                                                                |
| Scripts crawl, read `stalled`, or throw "Unable to establish connection to Figma after 10 seconds" with Figma in front | Figma still treats its window as hidden after a full-screen app covered it (seen 2026-12-20): 100 ms sleeps take 0.8 s to a minute, and relaunching the plugin does not help. Minimise the window and restore it, then time a few sleeps (about 100 ms each) before starting a run.                                                      |
| The panel never shows a message the main thread posts mid-request                                                      | The main thread hadn't yielded: Figma delivers plugin messages only between tasks. Time it from inside the plugin (stash timestamps on `globalThis`, read them back with `run_script`) before blaming the UI. `.claude/rules/plugin.md` has the read-progress fix.                                                                       |
| Chip reads **Leader · N followers**, not **Live**                                                                      | Still connected: the panel names the follower count whenever a follower is attached (`plugin/src/ui/panel-state.ts`). The Relay row's font makes `1994` look like `1991` in screenshots; `netstat` settles it.                                                                                                                           |
| Plugin "running but not connected", no socket in `netstat`                                                             | Nothing listens on the port it dials — usually a Dev plugin whose worktree has no MCP entry or relay running. Its panel's **Relay** row says which port.                                                                                                                                                                                 |
| Several imports all named plain "Figma Design Relay"; a worktree's one won't connect                                   | A worktree was imported from its `plugin/manifest.json` — the stable manifest, which allows only 1994 while the worktree's build dials its slot — instead of `plugin/dist/manifest.json`. Remove it and re-import the `dist` one. Figma's `%APPDATA%\Figma\settings.json` (`localFileExtensions[].manifestPath`) shows what is imported. |
| Library tokens come back as bare ids; each lookup takes ~11 s                                                          | The plugin was hot-reloaded after a rebuild, and a hot-reloaded sandbox cannot fetch library assets. Close the panel and run it again (~300 ms per lookup).                                                                                                                                                                              |
| A probe ignores a schema, leader or bridge change                                                                      | The leader still runs the `dist` it started from. Restart the client's relay; probe from a feature worktree, whose relay is its own.                                                                                                                                                                                                     |
| A node-addressed tool acts on the wrong node through a follower                                                        | `validateRpc` strips `nodeId`; send the id on `nodeIds`.                                                                                                                                                                                                                                                                                 |
| `fileKey` looks like `relay-…`                                                                                         | Normal — Figma exposes `figma.fileKey` only to private plugins. Pass the real key from the file URL where one is needed.                                                                                                                                                                                                                 |
| Agent gets Figma's raw permission message                                                                              | A permission-gated global (`figma.teamLibrary`, `figma.currentUser`) was read outside `withPermissionContext`. Pass a getter.                                                                                                                                                                                                            |
| Every file drops off `list_files` after a plain rebuild                                                                | Seen twice on 2026-09-27 with an unchanged manifest: the rebuild closed the plugin in every open file instead of hot-reloading it. Ask for a relaunch per file.                                                                                                                                                                          |
| Plugin drops off `list_files` after a rebuild and never returns                                                        | Figma rejected the manifest (e.g. `dev` and `figjam` together in `editorType`) and closed the plugin. Fix it and relaunch from the Development menu.                                                                                                                                                                                     |
| A regex or `\` in shipped source silently wrong                                                                        | It was written through a shell heredoc or `bun -e`, which collapses `\\`. Write it with Edit/Write, use `String.raw` for `new RegExp`, check the compiled output.                                                                                                                                                                        |

A rebuilt manifest's permissions **do** reach a hot-reloaded plugin. To check a permission
refusal, drop the permission in the candidate worktree, rebuild, then close and relaunch that
Dev plugin before probing. A hot-reload reconnect alone does not satisfy the live-check gate.

Dev Mode needs a paid seat, and team-library success paths need an Organization or Enterprise
plan and a published library. If a change requires either unavailable path, probe the available
refusal path, report the remaining blocker, and obtain an explicit user exception before opening
the PR or merging. Unit tests alone do not waive the live-check gate.
