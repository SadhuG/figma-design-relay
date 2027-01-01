# The agent's daily loop: requirements

Date: 2026-12-27 · Baseline: 0.15.3 (the slim server) · Status: approved in outline by the user

## Purpose and evidence

Agents look at a file, change it, and look at the result. Three parts of that loop cost the most.
The numbers come from 4,103 relay calls in the user's own projects (2026-11-27 to 2026-12-27),
counted from Claude Code session logs with work on this repository left out.

| Evidence                                                             |                         Count |
| -------------------------------------------------------------------- | ----------------------------: |
| `run_script` calls                                                   |                         2,198 |
| Failed `run_script` calls                                            |                           198 |
| … that failed with "Unable to establish connection to Figma"         |                            89 |
| … of those 89, the next script the agent sent worked                 |                            57 |
| Editing scripts followed directly by a screenshot call               |                  522 of 1,308 |
| … where the screenshot's layer was named in the script or its reply  |                    373 of 522 |
| Scripts that changed nothing (a strict count, so at least this many) |                           871 |
| … that looked layers up by name / read text / read fills or fonts    | 378 / 364 / 214 (overlapping) |

**Out of scope:** curing Figma's connection error itself, wrapping Figma's node objects, undoing a
script that failed, and changing how `get_document` or `get_screenshot` answer.

## Requirements

### R-LOOP-01 · A script's lookups survive a short connection loss

Release 1 · Must

Inside `run_script`, a `figma.*` lookup that fails with "Unable to establish connection to
Figma" is tried again after 2 s and after 5 s, as image uploads are. Only calls that read are tried
again. All retries of one script end within 60 s of its first such failure. A cancelled script stops
at the next retry. Other errors pass through unchanged and at once.

### R-LOOP-02 · A connection failure says what to do

Release 1 · Must

When the error still reaches the agent, from any tool, a next step says that the script's
code isn't the cause, that a hidden or minimised Figma window is a common one, and to check what the
script already changed before running it again.

### R-LOOP-03 · See the result in the reply

Release 2 · Must

`run_script` takes `screenshot`: one to three entries, each a node id or the name of a key
in the object the script returned. Its reply then carries those layers' pictures after the script's
result, sized as `get_screenshot` sizes them.

### R-LOOP-04 · A picture never costs the edit

Release 2 · Must

When a picture can't be made, the script's reply still reads as a success and one line says
so and what to call; that call gives its own reason if it fails too. A call without `screenshot` answers exactly as before. A failed, running or
queued script gets no picture. The pictures come from the file and plugin session that ran the script.

### R-LOOP-05 · Find layers without a script

Release 3 · Must

A read-only tool, `find_layers`, searches a layer, a page or every page by name, text and
type. It returns one short entry per match with its id, type, name, path, position, size and text.
Without a filter it outlines the layers under a root to a chosen depth. It works in every editor.

### R-LOOP-06 · Details on request

Release 3 · Should

`find_layers` with `details: true` adds each layer's font, fill, auto layout and main
component in words short enough to scan.
