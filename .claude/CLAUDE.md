# Figma Design Relay

A Figma **plugin** + **MCP server** that streams live Figma document data to AI tools over a local
WebSocket — no Figma REST API, so no rate limits. The plugin runs inside Figma and owns the
document; the server speaks MCP to the agent and forwards every call over the socket. One server
instance is the leader (holds the WebSocket on port 1994); the rest become followers and proxy over
HTTP `/rpc`.

```
Figma plugin ──ws://localhost:1994/ws──> leader server ──stdio──> agent
                                            ▲ HTTP /rpc
                                         followers
```

## Where the rest lives

This file holds only what applies to every task. The rest loads when it is relevant:

| Path                              | Loads                                                         | Holds                                                                              |
| --------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `.claude/rules/server.md`         | automatically, on `server/**`                                 | landmarks, ESM imports, loopback, filesystem and follower-hop rules                |
| `.claude/rules/plugin.md`         | automatically, on `plugin/**`                                 | landmarks, `figma` global, async access, capability table, manifest                |
| `.claude/rules/docs.md`           | automatically, on `docs/**`                                   | the HTML generator, checkbox state, moving docs                                    |
| `.claude/rules/release.md`        | on `CHANGELOG.md`, `package.json`, `.github/**`, `scripts/**` | versions, tags, release workflow, CI                                               |
| `.claude/skills/start-feature`    | **before every code task's first edit**                       | worktree, dev slot (plugin name + port), build, import, teardown                   |
| `.claude/skills/finish-task`      | **before every task's last commit**                           | verify, refresh facts, bump, GPT-6.3-Astra review, PR → `dev`, open `dev` → `main` |
| `.claude/skills/add-mcp-tool`     | when adding or removing a tool                                | every place a tool must be wired, tested and documented                            |
| `.claude/skills/live-figma-check` | when testing against real Figma                               | smoke harness, the machine's relay setup, symptoms that cost time                  |
| `.claude/skills/sync-upstream`    | when merging `upstream/main`                                  | merge procedure, rename conflicts, old-name hunt                                   |
| `docs/README.md`                  | —                                                             | user guides, reference, and the specs/plans design history                         |

## Commands

**Bun everywhere — never `npm` or `yarn`.**

| Where     | Command                                   | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| root      | `bun install`                             | installs Husky's pre-commit hook (Prettier via lint-staged)                                                                                                                                                                                                                                                                                                                                                                            |
| root      | `bun run format` / `bun run format:check` | Prettier 3.9.6 over everything                                                                                                                                                                                                                                                                                                                                                                                                         |
| root      | `bun scripts/check-version.mjs`           | server + plugin versions agree and have a changelog entry                                                                                                                                                                                                                                                                                                                                                                              |
| root      | `bun test ./scripts`                      | 45 tests for the repo scripts (`package-release.mjs`, `notice-banner.mjs`, `node-smoke.mjs` helpers, the docs' `build-folder-plan.mjs`); CI runs them                                                                                                                                                                                                                                                                                  |
| root      | `bun run smoke`                           | `node scripts/node-smoke.mjs server`: starts the built relay under Node and calls `process_image` over MCP stdio; CI runs it on Node 20 and 24                                                                                                                                                                                                                                                                                         |
| root      | `bun scripts/package-release.mjs <dir>`   | stage the release archive's folder from both builds; refuses a dev-slot build                                                                                                                                                                                                                                                                                                                                                          |
| root      | `bun scripts/dev-slot.mjs [name]`         | in a feature worktree: claim its dev plugin name and port (1995–2019)                                                                                                                                                                                                                                                                                                                                                                  |
| `server/` | `bun run build`                           | `tsc` → `dist/`; this is the server's type-check                                                                                                                                                                                                                                                                                                                                                                                       |
| `server/` | `bun test`                                | 1417 tests (1 Windows skip): schemas, call history and per-call records, HTML images and report, image cache, the html-to-figma serializer, paged reads, jobs, get_job and cancel_job, instructions, versions, screenshot results, script pictures, transport, file safety, SVG loader, follower round trips, codegen, assets, Code Connect, Mermaid, dashboard, relay-status, image runner, codecs and fetch, `fields`                |
| `plugin/` | `bun run typecheck`                       | `tsc --noEmit`; must stay at zero errors                                                                                                                                                                                                                                                                                                                                                                                               |
| `plugin/` | `bun run build`                           | typecheck, then two Vite passes: UI, then `main`                                                                                                                                                                                                                                                                                                                                                                                       |
| `plugin/` | `bun test`                                | 846 tests: scripts, saved helpers, image and pattern fills, effects, HTML import, paged reads, free space, layer search, notes, plan limits, script guard, plugin jobs, edit queue, change records, error hints, retries, undo steps, file identity, fonts, layout check, screenshot budget, serializer, read progress, capability table, library tools, diagrams, prototypes, layout, batches, dispatch, HTML images, panel and theme |

Tests live beside the code as `*.test.ts` (excluded from both tsconfigs). CI (`.github/workflows/ci.yml`)
runs all of the above on every push to every branch.

## Layout

```
server/src/
  index.ts      entry
  port.ts       startup port: FIGMA_DESIGN_RELAY_PORT, else the worktree's dev slot, else 1994
  node.ts       leader/follower router — every tool call goes through node.send / sendWithParams
  leader.ts     HTTP + WebSocket host, and the dashboard     follower.ts  proxies to leader over /rpc
  jobs.ts       job store for tracked tools (run_script and friends): states, wait limit, eviction
  job-messages.ts what the relay says about a job: running, lost, expired, cancelled, duplicate
  bridge.ts     requests to the plugins, tracked jobs included; 180 s per-request timeout; logs every
                call; `exact` follow-ups go only to the answering key and plugin session (a follower
                sends them on /rpc/pinned, which only a current leader serves)
  connections.ts the socket registry keyed by fileKey, and which file a call reaches:
                re-keys a live duplicate; refuses an unknown relay- key; remembers disconnected
                files: a durable or -w key only by itself, any other key's reads to its likely
                relaunch; forgives a wrong key for reads.ts reads only
  activity.ts   call log + follower registry the dashboard reads
  history.ts    the call history file (~/.figma-design-relay/history.jsonl, per port) + classifyError
  dashboard-http.ts guard, headers and file table for the status page
  election.ts   leader election
  schema.ts     Zod input schemas + the RPC validation layer
  tools.ts      registers all 104 MCP tools: a handler where one is needed, else forwarded as it is
  tool-descriptions.ts what each tool says about itself
  design-context.ts, create-image.ts, save-files.ts, process-image.ts the larger tools' handlers
  same-file.ts  pins a tool's follow-up requests to the file that answered its first one
  fields.ts     the opt-in `fields` filter the JSON read tools apply to their replies
  content.ts    typed MCP content blocks (text + image) for tool results
  screenshot-result.ts get_screenshot's image blocks, tile labels and the per-call budget
  script-screenshot.ts run_script's `screenshot`: which layers it names, and pictures that never fail
                the edit
  versions.ts   list_files' version warnings; which newer params the plugin and leader keep
  call-record.ts one history outcome per tool call, failures before dispatch included (leader)
  assets.ts     writes exported design assets inside the working directory
  workspace-path.ts shared filesystem containment checks for file tools and assets
  svg.ts        create_svg's source loader: inline markup or one bounded, contained file read
  instructions.ts the rules every agent receives on connect (MCP `instructions`), under 2,500 characters
  image-cache.ts create_image's per-file cache of uploaded image hashes, keyed by path, url or bytes
  image-size.ts reads width, height and format from PNG, JPEG, GIF and WebP headers alone
  image-fetch.ts DNS-pinned remote image downloads with redirect and address checks;
                address refusals are `ImageAddressRefusal`
  image-math.ts pure image maths: target size, crop, 40-million-pixel limit, format sniffing
  image-codecs.ts jSquash decode, resize and encode steps, initialised from the packages' .wasm files
  image-worker.ts the helper process entry: one step per fork, answers, exits
  image-runner.ts forks one helper per step, one call at a time, 150 s limit, memory-hint errors
  image-prepare.ts create_image's header check, refusals and shrink over 4096 px
  html-images.ts loads an HTML import's image fills into the root's relayImages table (pool, deadline)
  html-report.ts the relay's half of import_html_layers' skipped/notes report, sent with the request
  png-colour.ts carries a source PNG's iCCP / sRGB / gAMA / cHRM chunks into a re-encoded PNG
  older-plugin.ts tells an older plugin's refusal from a tool error; adds the relaunch advice
  codegen/      tokens, then React / HTML / CSS reference code behind index.ts's dispatcher; grid.ts writes
                a grid's tracks and cells for all three
  code-connect/ discovers, parses, indexes, suggests and writes local *.figma.tsx mappings
  mermaid/      parse.ts (the strict Mermaid subset) + layout.ts (positions) for generate_diagram
  search/       search_design_system across open files: select-files.ts, merge.ts, index.ts (fan-out)
  types.ts      shared types; LOOPBACK_HOST lives here
  reads.ts      the read allowlist: the only requests a stale key or a file name may reach
  testing/      the tests' harness (fake node, fake plugin, real relay), a relay per test on a clock
                the test moves (live.ts) and image builders; not built
server/dashboard/ the leader's status page: index.html, render.js (tested), dashboard.js/.css,
                with the Reliability table
server/html-to-figma/ the relay's page serializer, condensed from html-figma's (NOTICE.md says how
                it differs); built into dist/html-to-figma.js and served at /html-to-figma.js
  agent.ts      cleans the MCP client name that rides on each request to the panel
server/.smoke/  live harness: probe.mjs (run_script), call.mjs (any tool), jobs-live.mjs (the job
                paths; --manual for what needs a person) — see its README
plugin/dev-slot.ts        dev slot rules + the dev manifest both Vite configs emit into dist/
plugin/src/
  main/code.ts              one `handlers` entry per request type, its dispatcher, and the panel's window
  main/layout-tree.ts       bounded absolute geometry for get_layout_tree
  main/serializer.ts        scene graph → JSON (async)
  main/paged-read.ts        paged get_document / get_design_context: budgeted walk, cursors, page
                            versions, edits in flight; pages only when the server sets `pageable`
  main/read-progress.ts     long-read progress: node count, reporter, yield-to-Figma pauses
  main/node-fields.ts       what one node says about itself: styles, layout intent, reactions,
                            annotations, exports, component identity, FigJam fields
  main/grid-fields.ts       a grid's tracks and flow, and a layer's cell, read for node-fields.ts
  main/util.ts              small shared readers for unchecked params: num, str, pick, assign, fail
  main/file-identity.ts     the file key: figma.fileKey, else the id stored in the document, else a
                            session key; a second window takes `<key>-w<suffix>` and writes nothing
  main/capabilities.ts      which tool runs in which editor; the dispatcher's up-front gate
  main/screenshot-budget.ts screenshot scale and tile planning against the size budget
  main/fonts.ts             font catalogue, list_fonts, run_script's fonts preload
  main/layout-check.ts      check_layout: pure rules over a snapshot, plus the 5,000-node walker
  main/layout-geometry.ts   layers as convex polygons, so turned and upright ones share one maths
  main/diagram.ts           render_diagram's payload check, shape/cap mapping, placement,
                            connector attaching and label fonts
  main/script-runner.ts     run_script; eval-direct.ts + script-result.ts beside it
  main/helpers-store.ts     script_helpers' plugin-data store, helperParams, and run_script's `use`
  main/file-notes.ts        file_notes' plugin-data store (relayNotes) and hasNotes for list_files
  main/find-layers.ts       find_layers: the walk over names, text and types, and the short details
  main/free-space.ts        find_free_space: a bounded search over top-level boxes, then the lookups
  main/plan-limits.ts       plan limits learned from Figma's refusals, in clientStorage; whoami's limits
  main/error-hints.ts       plain next steps appended to Figma errors agents keep tripping over
  main/edit-queue.ts        editing requests one at a time per file; hung-job release
  main/script-guard.ts      the cancellable `figma` proxy and the `relay` API scripts receive
  main/jobs.ts              running tracked requests and their cancel tokens (cancel_job)
  main/change-record.ts     created and removed layer ids for an editing job's `changes`
  main/paged-read.ts        reads over 150,000 characters in parts, with cursors and read versions
  main/html-import.ts       import_html_layers' relay fields, depth limit and skipped report
  main/prototype.ts         get_prototype_connections / trace_prototype_flow, via PrototypeHost
  main/node-properties.ts   set_node_properties' preflight and apply, for batches
  main/layout-actions.ts    distribute, grid, place, duplicate-with-offset and fit_to_content
  main/text-target.ts       TEXT or FigJam label target for the text tools
  main/library.ts           whoami, get_libraries, import_library_asset, search_design_system's
                            matcher and ranker, and permission refusals → actionable errors
  main/undo.ts              isEditingRequest; one undo step per editing call
  main/retry.ts             retries image uploads and script lookups on Figma's connection blips
  main/lookup-retry.ts      which calls count as a script's lookups, and the minute they share
  main/registry.ts          the 29 tools ported from upstream v0.0.31, plus the fill, pattern, effect and stroke
                            setters: request type → operation, spread into code.ts's `handlers`
  main/{appearance,components,figma,imports,layout,prototype,session,styles,text,variables}/
                            those operations, in upstream's folders so a later sync merges into
                            the same files; batch.ts and params.ts are their shared helpers
  main/layout/{grid,place-in-grid}.ts set_auto_layout's grid half, and place_in_grid; fake-grid.ts is
                            their test frame, which keeps Figma's own grid rules
  theme.ts                  the panel's theme rules and a dev build's override, shared by main and ui
  html-figma/               vendored html-to-figma importer (Figma half); fixtures/ holds the
                            fidelity page, its PNG and its exported JSON
  ui/                       React panel; panel-state.ts holds its connection, text and timing rules,
                            index.css the Rising sun roles, fonts.css the fonts
scripts/        check-version.mjs; dev-slot.mjs claims a worktree's dev slot; package-release.mjs
                stages the release archive; node-smoke.mjs runs the built server under Node;
                notice-banner.mjs puts html-figma's MIT notice on the served bundle
docs/           guides/ and reference/ for users; superpowers/ for specs and plans
.claude/        this file, rules/ (path-scoped) and skills/ — the table above
```

## Rules that apply everywhere

- **Everything is LF** (`.gitattributes`: `* text=auto eol=lf`). Never commit CRLF. If a Windows
  checkout shows dozens of files modified with empty diffs, or `format:check` fails locally but
  passes in CI, check the attributes file first.
- **The leader binds `127.0.0.1`, never `0.0.0.0`** — `/rpc` runs every tool, `run_script` included,
  unauthenticated.
- **Write regex- or backslash-bearing source with the Edit/Write tools**, never a shell heredoc or
  `bun -e` string: those collapse `\\` to `\`, and once shipped a matcher that never matched. Use
  `String.raw` for `new RegExp` templates and check the compiled string, not the source.
- **Nothing is published to npm.** `server/package.json` is private; do not rename it back to
  upstream's `@gethopp` scope.
- Tool descriptions state where the relay is narrower than Figma's own server in their **first
  sentence**; errors say what to do next.
- Don't fight Prettier — `bun run format` from the root.

## Naming

Renamed from "Figma MCP Bridge" in `5ae5a0b`
(`docs/superpowers/specs/2026-09-02-figma-design-relay-name-change.md`). Never reintroduce the old
strings.

| Surface                   | Value                                                           |
| ------------------------- | --------------------------------------------------------------- |
| Product                   | Figma Design Relay                                              |
| CLI / plugin id / MCP key | `figma-design-relay`                                            |
| Dev slot plugin / MCP key | `Figma Design Relay (Dev: <name>, port <port>)`, `…-dev-<name>` |
| Env vars                  | `FIGMA_DESIGN_RELAY_PORT`, `VITE_FIGMA_DESIGN_RELAY_WS`         |
| npm package               | none — `figma-design-relay-server`, `"private": true`           |

**A Dev plugin's name always carries its port.** `devManifest` in `plugin/dev-slot.ts` builds it,
so Figma's Development menu says which relay each Dev plugin dials and it can't be mistaken for
the stable one, which dials 1994. Never drop the port from the name.

## Workflow

- Work on a feature branch (`feat/…`, `fix/…`, `docs/…`, `chore/…`).
- **Every code task is built in its own git worktree with its own dev slot** — run the
  `start-feature` skill before the first edit, unasked. The main checkout stays on `main` as the
  stable relay: **Figma Design Relay** on port 1994. Each worktree runs as **Figma Design Relay
  (Dev: `<name>`, port `<port>`)** with its own plugin id and a port from 1995–2019, so the user
  can tell stable from in-progress in Figma and several features can run at once. The main
  checkout never holds a `.dev-slot.json`. Docs-only work may use a plain branch.
- Commit messages: `feat(scope): …`, `fix(scope): …`, `docs: …`, `test: …`, `chore: …`.
- New behaviour is test-first: failing test, see it fail, implement, see it pass, commit.
- **Any code change that might affect behaviour in Figma must pass live Figma checks before
  opening a PR and before merging into `dev` or `main`.** This includes upstream syncs,
  plugin/UI/build changes, and server routing, schema, serialization or tool changes that affect
  what Figma receives or returns. Unit tests, type-checks, builds, CI and agent review do not
  replace this gate. Use the `live-figma-check` skill: build the exact candidate in its worktree,
  restart its relay when server code changed, relaunch its Dev plugin after every plugin rebuild,
  and exercise the changed paths in each affected editor, including one follower call for a
  node-addressed tool. Record the tested commit/build, setup, cases and results in the repository
  and PR. If the candidate changes after testing, repeat the affected live checks before merging.
  If Figma, a required editor, plan or permission is unavailable, stop before opening the PR or
  merging, report the specific blocker, and ask the user for an explicit exception; an
  "unverified" note is not permission to proceed. Docs-only changes need no live check.
- **Before the last commit of any task, run the `finish-task` skill** — unasked. It refreshes the
  facts in this file that drift with the code (test counts, landmarks, layout, tool count), bumps
  the version (minor per finished phase, patch per fix or tooling change, none for docs-only), and
  lands the branch in `dev` through a reviewed PR (merge commit), then opens the `dev` → `main` PR
  for the user to merge.
- **Every change to `dev` or `main` must land through a properly reviewed GitHub PR targeting
  that branch.** This includes UI changes, docs, tooling, releases, upstream syncs, and branch
  promotions. Open a feature → `dev` PR and a separate `dev` → `main` PR; review and check each
  PR's actual diff. Never merge locally and push either branch, fast-forward either branch to
  bypass a PR, push directly or force-push to either branch, or use admin/bypass merge options.
  These rules take precedence over conflicting instructions in repository rules and skills.
- **A PR is mergeable only after review of its latest head commit, resolution of all review
  findings, and successful required checks.** Record the separate reviewer's findings and final
  approval in the PR, with the reviewed commit SHA. Request CodeRabbit review when configured
  and wait for its completed review; opening a PR or requesting review alone is insufficient.
  A local agent review, passing tests, or a release tag does not replace the PR review gate.
  New commits require review of the changes and fresh checks before merging. If review or checks
  are unavailable, leave the PR open and report the blocker; never bypass the gate to finish.
- **Nothing is merged into `dev` or `main` until an independent GPT-6.3-Astra agent has reviewed
  it** — no feature branch, no upstream sync, no catch-up from the other branch. After
  implementation, start the review through T3's `delegate_task` with
  `target: { providerInstanceId: "codex", model: "gpt-6.3-astra" }` (a Claude subagent does not
  count; neither does the agent that wrote the code). It reviews exactly the diff that will land.
  Fix or answer every finding, re-verify, and send a fresh review round (a new `delegate_task`
  carrying the brief, prior findings and responses) until the reviewer is satisfied; fix commits
  get reviewed too. Tell the user what each round found and what was done, record the rounds in
  the PR, then merge the feature → `dev` PR through GitHub once the PR gate above passes. Then
  open (or update) the `dev` → `main` PR, put it through the same gate on its own diff, and
  **leave it for the user to merge**. `finish-task` steps 4–5 hold the procedure.
- **Keep the docs current as you work.** A durable fact, settled convention, new command or changed
  workflow goes into the right file — this one, a `.claude/` rule or skill, the README, or `docs/` —
  as part of the work. Anything left only in a conversation is lost. Keep volatile numbers to the
  ones a reader would act on.
- The design history — the official-MCP parity spec (R1–R55) and its six delivered phase plans —
  is indexed in `docs/superpowers/README.md`, including what is not implemented yet and why.
