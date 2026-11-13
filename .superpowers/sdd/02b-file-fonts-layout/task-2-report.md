# Task 2 report: font catalogue, list_fonts, fonts on run_script

## Fix round 1

- Preserved load errors in installed-style diagnostics, with retry/fontsOptional guidance. Catalogue lookup errors now report that the font list could not be read, including the reason. Deduplicated preload requests by family and style.
- Added all five requested tests: installed-style load error, catalogue failure, duplicate load/warning, concurrent first listing, and retry after rejected listing.
- RED: before implementation, `cd plugin && bun test src/main/fonts.test.ts` exited 1: 12 pass, 3 fail. Installed-style output omitted `permission denied`; catalogue failure said `family not installed` instead of reporting `offline`; duplicate load expected 1 call but received 2. Concurrency and retry tests already passed, so no implementation change was needed for those behaviors.
- GREEN: the same focused command exited 0: 15 pass, 0 fail, 44 assertions.
- Verification: root `bun run format` succeeded; plugin `bun test src/main/fonts.test.ts` gave 15 pass, `bun test` gave 611 pass / 0 fail, `bun run typecheck` succeeded, and `bun run build` succeeded (both Vite bundles). Server `bun test` gave 686 pass / 2 skip / 0 fail. All commands used Bun.
- No live Figma check performed; existing server skips remain. No push performed.

Commit: 2ec8eb0 "feat: font preload and list_fonts" (not pushed).

## Implemented

- plugin/src/main/fonts.ts: FontCatalogue (lazy, one listing, refresh clears; failed listing is not cached), listFonts (500 cap, total, truncated), preloadFonts (parallel, failures carry the family's styles), runScriptWithFonts (stops before the script unless fontsOptional; then result gains fontWarnings).
- code.ts: module-level catalogue, thin list_fonts case (no CAPABILITIES entry, R6), run_script passes fonts/fontsOptional.
- R5: unloaded-font hint now names run_script's `fonts` list; test updated.
- Server: schema (fonts max 50, fontsOptional, list_fonts), rpcToArgs, tools.ts registration. RUN_SCRIPT_DESCRIPTION gained a fonts sentence; trimmed three nearby phrases, length 3556 (limit 3644).
- Guard list gains list_fonts. README row added; CLAUDE.md count 66 plus a fonts.ts landmark line.

## TDD evidence

- RED: `cd plugin && bun test src/main/fonts.test.ts src/main/error-hints.test.ts` gave 2 fail + 1 error "Cannot find module './fonts'" (hint test failed too).
- RED: `cd server && bun test src/schema.test.ts src/node.test.ts` gave 5 fail (fonts/list_fonts params dropped, e.g. list_fonts params undefined).
- GREEN: same commands: plugin 19 pass; server 96 pass, 0 fail.
- Full: plugin 606 pass, typecheck clean, build ok; server 686 pass / 2 skip, build ok.

## Tests added

fonts.test.ts (catalogue once/refresh, styles, filter, listFonts cap, parallel preload + available styles, stop vs fontsOptional, no-fonts unchanged); schema.test.ts (fonts cap 50, list_fonts); node.test.ts follower round trip; error-hints; guard list.

## Concerns

- No live Figma check done (required later by the repo workflow); listAvailableFontsAsync result shape assumed as Font[] with fontName.
- fontWarnings is string[] (one line per font).
- Test counts in CLAUDE.md left alone as instructed.
