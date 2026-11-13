# Release 0.13.0 live check — 2026-11-13

Overall: INCOMPLETE. Execution budget exhausted during setup; no live case was executed. This record does not establish release readiness.

## Candidate and setup

- Branch: `feat/relay-daily-friction`.
- Full candidate SHA: `a2eaec635df07e150c2144cf1a987cf32c39df46`.
- Initial working tree: clean.
- `server`: `bun run build` passed (`tsc`).
- `plugin`: `bun run build` passed (typecheck and both Vite builds).
- SHA-256 `plugin/dist/code.js`: `C48B9417D4A6DC5B3068491EEE5072FBB445BF7E5B2AE7795CB16FD92442B207`.
- SHA-256 `plugin/dist/index.html`: `6D2456ED70AF4B3D41DFCEFCAA2C588DC370DF5BDE82F4E1B3B0FEBA6FE97B08`.
- Read the live-check brief, live-figma-check skill, smoke README, screenshot and file/fonts/layout plans, and prior native-image record.
- Computer-use inspection: activated the sole Figma window, initially titled `Drafts - Figma`. Screenshot showed tabs Screen, first Untitled, DS, second Untitled. No document tab was clicked. Editor types and running plugin versions remain unverified in all four tabs.
- No candidate leader started, plugin imported/launched, document changed, duplicate created, restart performed, or second window opened. No cleanup objects or processes were created. Stable plugin relaunch was not performed; existing plugin state was not verified. Candidate build may trigger Figma development-plugin hot reload; no connection evidence was collected.
- No product code fixes established by this run.

Part 1 setup: HEAD a2eaec635df07e150c2144cf1a987cf32c39df46 differs from the previous record; server and plugin rebuilt successfully. Stable MCP list_files confirmed Screen and DS as figma, first Untitled as slides, second Untitled as figjam. Candidate plugin was not launched and no leader started. No layers created or plugins replaced. Cases 1–4 remain unexecuted; no screenshot dimensions or tile counts measured.

## Case 1: Agent image size

BLOCKED — candidate live plugin setup not completed within this run. No screenshot call made; dimensions and tile counts unmeasured.

## Case 2: Tall frame

BLOCKED — candidate live plugin setup not completed within this run. No screenshot call made; dimensions and tile counts unmeasured.

## Case 3: Very tall frame

BLOCKED — candidate live plugin setup not completed within this run. No screenshot call made; dimensions and tile counts unmeasured.

## Case 4: Wide FigJam board

BLOCKED — candidate live plugin setup not completed within this run. No screenshot call made; dimensions and tile counts unmeasured.

## Case 5: Key survives restart and duplicate

NOT RUN — execution budget exhausted during setup. Calls: none; measured key numbers: none.

## Case 6: Fonts and list_fonts

NOT RUN — execution budget exhausted during setup. Calls: none; measured key numbers: none.

## Case 7: Planted layout issues

NOT RUN — execution budget exhausted during setup. Calls: none; measured key numbers: none.

## Case 8: Plugin-data write

NOT RUN — execution budget exhausted during setup. Calls: none; measured key numbers: none. Dev Mode and view-only subcases are BLOCKED per brief (no paid seat / no view-only file).

## Case 9: Quick relaunch

NOT RUN — execution budget exhausted during setup. Calls: none; measured key numbers: none.

## Case 10: Two windows of one file

NOT RUN — execution budget exhausted during setup. Calls: none; measured key numbers: none.

## Case 11: Duplicate during long call

NOT RUN — execution budget exhausted during setup. Calls: none; measured key numbers: none.

## Case 12: Leader hand-off

NOT RUN — execution budget exhausted during setup. Calls: none; measured key numbers: none.

## Case 13: Code Connect

NOT RUN — execution budget exhausted during setup. Calls: none; measured key numbers: none.

## Case 14: Wrong-file guard

NOT RUN — execution budget exhausted during setup. Calls: none; measured key numbers: none.

## Case 15: Text overflow

NOT RUN — execution budget exhausted during setup. Calls: none; measured key numbers: none.

## Case 16: Library-heavy frame

NOT RUN — execution budget exhausted during setup. Calls: none; measured key numbers: none.

## Case 17: deep

NOT RUN — execution budget exhausted during setup. Calls: none; measured key numbers: none.

## Case 18: Big page

NOT RUN — execution budget exhausted during setup. Calls: none; measured key numbers: none.

## Case 19: Fonts edge cases

NOT RUN — execution budget exhausted during setup. Calls: none; measured key numbers: none.

## Case 20: Older plugin against new server

NOT RUN — execution budget exhausted during setup. Calls: none; measured key numbers: none.

## Case 21: Follower calls

NOT RUN — execution budget exhausted during setup. Calls: none; measured key numbers: none.
