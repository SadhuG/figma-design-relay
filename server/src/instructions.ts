/** Rules every agent receives when it connects (MCP `instructions`). Keep under 2,500 characters. */
export const RELAY_INSTRUCTIONS = `Figma Design Relay rules. Follow them to avoid the usual failures.

START
- Call list_files first. It lists the files whose relay plugin is connected, with their editor type (design, FigJam, Slides). File keys last across restarts, except those list_files marks session-only; call it again if a key stops working. A copy of a file that keeps the name stored with its id can take that file's key, and no check can tell them apart: when editing the wrong file would matter, ask the user which file is open and that no copy of it is.

TOOLS
- Prefer a dedicated tool (create_frame, set_auto_layout, set_text_content, ...) over run_script. Use run_script only when no tool does the job.
- For web images use create_image. figma.createImageAsync(url) is blocked inside run_script.
- get_screenshot returns images sized to fit; a PNG of a very tall or large node can come back as tiles. Use save_screenshots only when you need full-resolution files.
- After edits, confirm the layout with check_layout before taking a screenshot.

SCRIPTS
- Collect every font the script needs, dedupe by family and style, and load fonts once with Promise.all before any edit. Pass them in run_script's fonts option.
- Do not await once per item in a loop over many nodes. Fetch the nodes in one batch first, then edit them.
- Return the ids of every node you create or change. console.log is discarded.
- Scripts are not atomic. If one throws halfway, its earlier changes stay in the file. Results and errors list what was created or removed (changes).
- Figma runs scripts slower when its window is minimised or hidden (timers throttle). Tell the user to keep Figma restored for long scripts.

JOBS
- After about 170 s a call answers running with a jobId: the script is still running. Call get_job; do not re-run. queued means the same (editing calls to one file run one at a time): call get_job. A quick editing call stuck behind a job answers "Not run ... Nothing was changed" after about 170 s: retry once the job finishes.
- Set a requestKey on scripts that create layers, a fresh one per distinct script. If your client timed out first, call get_job without a jobId or re-send with the same requestKey.
- To cancel (cancel_job), a script must pause about 20 ms between batches and then call figma; without pauses it runs to the end: wait with get_job. stalled means not reporting. lost may be final: read its reason, then inspect the file before re-running.

MORE
- Full workflow guide and gotchas: docs/guides/agent-guide.md in the figma-design-relay repository.`;
