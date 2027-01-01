/** Rules every agent receives when it connects (MCP `instructions`). Keep under 2,500 characters. */
export const RELAY_INSTRUCTIONS = `Figma Design Relay rules.

START
- Call list_files first. It lists the files whose relay plugin is connected, and their editor (design, FigJam, Slides). File keys last across restarts, except those list_files marks session-only; call it again if a key stops working. A copy of a file that keeps the name stored with its id can take that file's key, and no check can tell them apart: when editing the wrong file would matter, ask the user which file is open and that no copy of it is.
- hasNotes: true in list_files: read file_notes first; at the end append what you built and what is left.

TOOLS
- To look something up, call find_layers instead of writing a script.
- Prefer a dedicated tool (create_frame, set_text_content, ...) over run_script.
- For web images use create_image. figma.createImageAsync(url) is blocked inside run_script.
- See an edit in the same call: run_script's screenshot. get_screenshot fits images to the reply; save_screenshots is only for full-resolution files.
- After edits, run check_layout first.

SCRIPTS
- Collect every font the script needs, dedupe by family and style, and load fonts once with Promise.all before any edit, or pass them in run_script's fonts option.
- Do not await once per item in a loop. Batch the lookups, then edit.
- Return the ids of every node you create or change. console.log is discarded.
- Scripts are not atomic. If one throws halfway, its earlier changes stay. Results and errors list what was created or removed (changes).
- Figma runs scripts slower when its window is minimised or hidden. Ask the user to keep it restored for long ones.

JOBS
- After about 170 s a call answers running with a jobId: the script is still running. Call get_job; do not re-run. queued means the same (each plugin window runs its edits one at a time): call get_job. A quick editing call stuck behind a job answers "Not run ... Nothing was changed" after about 170 s: retry once the job finishes.
- Set a requestKey on scripts that create layers, a fresh one per distinct script. If your client timed out first, call get_job with its requestKey and fileKey before re-sending.
- To cancel (cancel_job), a script must pause about 20 ms between batches and then call figma; without pauses it runs to the end: wait with get_job. stalled means not reporting. lost: read its reason; before a re-run, make sure it ended and the open file is no copy, then inspect.

MORE
- Workflow guide: docs/guides/agent-guide.md in the figma-design-relay repository.`;
