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
- Collect every font the script needs, dedupe by family and style, and load fonts once with Promise.all before any edit. Never load fonts per text segment or per node.
- Pass the fonts a script needs in run_script's fonts option, so the plugin loads them first.
- Do not await once per item in a loop over many nodes. Fetch the nodes in one batch first, then edit them.
- Return the ids of every node you create or change. console.log is discarded.
- Scripts are not atomic. If one throws halfway, its earlier changes stay in the file.
- Figma runs scripts about 1.5x slower when its window is minimised (behind another window is fine). For long scripts, tell the user to keep Figma restored, not minimised.

TIMEOUTS
- When the relay stops waiting (after 3 minutes) the script may still be running in Figma. Do not re-run it straight away. Inspect the file first (get_node, get_screenshot) to see what it already did, then continue from there. Re-running blindly duplicates nodes.

MORE
- Full workflow guide and gotchas: docs/guides/agent-guide.md in the figma-design-relay repository.`;
