# Relay reliability and speed backlog

Date: 2026-11-02 · Checked against: `main` at `8dda8db` (v0.11.1)

A merged list of the changes proposed by Claude (Opus 5.5) and Codex (GPT-6.1-Sol) after both read
every past relay session and memory. Each item below was checked against the current code; items
already shipped are listed at the end, not in the backlog.

**Evidence (past sessions):** about 3,300 relay calls; 1,870 `run_script`. Counts are Codex's
deduplicated totals unless marked.

| Problem                                     | Recorded | Source |
| ------------------------------------------- | -------: | ------ |
| Replies too large to read (176 screenshots) |      196 | Codex  |
| `run_script` timed out after 3 minutes      |       65 | Codex  |
| Connection / wrong-file errors              |       61 | Codex  |
| Python commands failed                      |       34 | Claude |
| Agents mention cleaning up duplicates       |       29 | Claude |
| "Unable to establish connection to Figma"   |       23 | Claude |
| Property not allowed ("not extensible")     |        8 | Claude |
| Sync call refused (`dynamic-page`)          |        6 | Claude |
| Plan limit: one variable mode               |        6 | Codex  |
| Remote image blocked (`allowedDomains`)     |        4 | Codex  |

Effort: **S** = hours, **M** = a few days, **L** = a week or more. Every code item goes through
the usual worktree, live Figma check, GPT-6.1-Sol review and PR into `dev`.

## A. Quick wins: ship first

| #   | Change                                                                                                                                                                                                                                                             | Why (evidence)                                                                                                                                                                                                                                            | Where                                                | Effort | From   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | ------ | ------ |
| A1  | Rewrite `run_script` guidance: say a timed-out script **keeps running** in Figma, so check before re-running; load every font **once, up front** (deduped) instead of per segment; never `await` inside a loop over many nodes; use `create_image` for web images. | Timed-out scripts were nearly all await-in-loop and per-segment font loads; script length didn't matter (138 to 10,029 chars timed out, 25,704 succeeded). Current text tells agents to load fonts per segment and only says "times out after 3 minutes". | `server/src/tools.ts` (`RUN_SCRIPT_DESCRIPTION`)     | S      | both   |
| A2  | Timeout error that says what to do: "Figma may still be running this script. Inspect the canvas (or the job's status) before retrying."                                                                                                                            | Agents re-ran timed-out scripts and created duplicates.                                                                                                                                                                                                   | `server/src/bridge.ts` (180 s timer)                 | S      | both   |
| A3  | Translate common script errors into next steps: `not extensible` (that property doesn't exist on this node type), `Limited to 1 modes` (plan limit: use a twin collection), `allowedDomains` (use `create_image`), `Image is too large` (resize to ≤ 4096 px).     | 8 + 6 + 4 + 1 recorded failures that agents had to puzzle out.                                                                                                                                                                                            | `plugin/src/main/script-runner.ts`, `permissions.ts` | S      | both   |
| A4  | Retry `create_image` (and other upload paths) twice on Figma's transient "Unable to establish connection after 10 seconds".                                                                                                                                        | 23 failures, mostly image uploads.                                                                                                                                                                                                                        | `plugin/src/main/code.ts` (`create_image` case)      | S      | Claude |
| A5  | Forgiving file targeting: when the given `fileKey` is unknown but only one file is connected, or it matches a file's name, use it and say so. Otherwise list the open files (already done).                                                                        | 21 errors from agents passing a key copied from a figma.com link while the relay knew the file as `unsaved-…`.                                                                                                                                            | `server/src/bridge.ts` (file lookup)                 | S      | both   |
| A6  | Machine: install ImageMagick (and jq) with `winget`, for contact sheets and image resizing. Python is now installed through uv.                                                                                                                                    | Screenshot and photo handling went through slow PowerShell detours.                                                                                                                                                                                       | this PC                                              | S      | both   |

## B. Medium: big day-to-day gains

| #   | Change                                                                                                                                                                                                                                                                               | Why (evidence)                                                                                                                                                               | Where                                      | Effort | From   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ------ | ------ |
| B1  | Screenshots as real images: return an image block (the type already exists in `content.ts`) instead of base64 inside JSON text; cap the size and scale down automatically; split very tall frames into tiles; past a limit, save to a file and return its path plus a small preview. | The biggest single failure: 176 oversized screenshots, one 3.4 million characters. `get_screenshot` still returns `JSON.stringify` of the base64.                            | `server/src/tools.ts`, `content.ts`        | M      | both   |
| B2  | Lasting file identity: store a relay id in the document (`figma.root` plugin data) on first connect, so a file keeps the same key across plugin restarts.                                                                                                                            | `unsaved-…` keys change on every reconnect. Saving the file does **not** help: `figma.fileKey` is only given to private plugins, so every file falls back to the random key. | `plugin/src/main/code.ts` (`getFileKey`)   | M      | both   |
| B3  | Preload fonts as a parameter: `run_script({ code, fonts: [...] })` loads them all before the script starts.                                                                                                                                                                          | Font loading inside scripts was in almost every timeout.                                                                                                                     | `server/src/schema.ts`, `script-runner.ts` | S–M    | Claude |
| B4  | Saved helper library: let agents store a named helper prelude once per file and include it by name, instead of pasting helpers or hiding them in plugin data and `eval`-ing them.                                                                                                    | Lavish and shadcn sessions rebuilt the same helpers in every script.                                                                                                         | `script-runner.ts`, `schema.ts`            | M      | Claude |
| B5  | Image reuse: cache uploaded images per file (same file or URL → same image hash) and let `create_image` fill an existing node, so photos upload once.                                                                                                                                | Agents uploaded into `_assets` frames and copied hashes by hand.                                                                                                             | `server/src/tools.ts`, `code.ts`           | M      | both   |
| B6  | Bounded reads: page large `get_design_context` / `get_document` results with a cursor, not one huge reply.                                                                                                                                                                           | Oversized document reads (included in the 196).                                                                                                                              | `server/src/tools.ts`, `serializer.ts`     | M      | Codex  |

## C. Long term: reliability foundation

| #   | Change                                                                                                                                                                                                                                                                 | Why (evidence)                                                                                                   | Where                                                                 | Effort | From   |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ------ | ------ |
| C1  | **Script jobs.** Every `run_script` gets a job id. A timeout returns "still running, job 42" instead of failing. New calls: check a job's status and fetch its result later; cancel a job. A repeat request with the same `requestId` is ignored instead of run twice. | 65 timeouts, 29 duplicate clean-ups. The plugin keeps running after the server gives up and nothing can stop it. | `bridge.ts`, `node.ts`, `follower.ts`, `tools.ts`, `script-runner.ts` | L      | both   |
| C2  | Cooperative cancel: once cancelled, the script's next Figma call throws, so it stops within a step. Limit: work already done stays (Figma has no plugin rollback).                                                                                                     | Part of C1.                                                                                                      | `script-runner.ts`                                                    | M      | both   |
| C3  | Progress keeps a job alive: the plugin reports progress (the panel already gets it for reads) and the server extends the deadline while progress keeps arriving.                                                                                                       | Slow but healthy scripts shouldn't hit the limit.                                                                | `read-progress.ts`, `bridge.ts`                                       | M      | both   |
| C4  | Change record per job: list the nodes a script created or changed (from Figma's document-change events), so a cancelled or failed job can be cleaned up exactly.                                                                                                       | Agents found duplicates by eye.                                                                                  | `script-runner.ts`                                                    | M      | Claude |
| C5  | Plan and permission preflight: report limits such as variable modes per collection in `whoami` / `list_files`, before a script starts editing.                                                                                                                         | 6 mode-limit failures part-way through scripts.                                                                  | `library.ts`, `capabilities.ts`                                       | S–M    | Codex  |
| C6  | HTML import fidelity: re-test the old problems on the current build (grey image fills, stacking order, font weights, gradients, pseudo-elements) and add a preflight that lists unsupported CSS before importing.                                                      | Long workaround list in memory; some may already be fixed.                                                       | `plugin/src/html-figma/`                                              | M–L    | both   |
| C7  | Reliability dashboard: count timeouts, error types and slow calls per tool on the status page, so a regression shows up immediately.                                                                                                                                   | Today these numbers only came from reading old transcripts.                                                      | `activity.ts`, `server/dashboard/`                                    | M      | Claude |
| C8  | Live regression checks for the new paths (timeout → status → result, cancel, giant screenshot, reconnect keeps file key) in the smoke harness.                                                                                                                         | Keeps C1–C3 and B1–B2 from quietly breaking.                                                                     | `server/.smoke/`                                                      | M      | Claude |

## Already done (not in the backlog)

- `create_image` already downloads web images on the server (`server/src/image-fetch.ts`), so
  `allowedDomains` only blocks scripts that call `figma.createImageAsync(url)` directly. A1 and A3
  point agents at the working path.
- Python 3.12 is installed through uv.
- `save_screenshots` already writes screenshots to files; B1 makes the default path safe too.

## Looked for, no evidence

Script length limit (100,000 chars) causing timeouts; CPU or memory exhaustion; antivirus
interference; a need for broader network permissions. Keeping both the upstream Bridge and the
relay configured is intentional.

## Suggested order

1. **Release 1, quick wins:** A1–A5 in one patch release; A6 on the machine.
2. **Release 2:** B1 screenshots, B2 file identity, B3 font preload.
3. **Release 3, script jobs:** C1 + C2 + C3, then C4 and C8.
4. **Then:** B4–B6, C5–C7.
