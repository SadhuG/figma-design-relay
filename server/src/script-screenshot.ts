import { errorResult, textBlock, type ContentBlock, type ToolResult } from "./content.js";
import { NODE_ID } from "./schema.js";
import { errorText } from "./types.js";

/** A script's reply, as the plugin sends it once the script has ended. */
interface ScriptData {
  ok?: boolean;
  value?: unknown;
  truncated?: boolean;
}

const isLayerId = (value: unknown): value is string =>
  typeof value === "string" && NODE_ID.test(value);

/** The layer a returned value stands for: an id, or a node, which arrives as { id, name, type }. */
function layerId(value: unknown): string | undefined {
  const id = value && typeof value === "object" ? (value as { id?: unknown }).id : value;
  return isLayerId(id) ? id : undefined;
}

/** The layers `screenshot` names, by id or by a key of the script's result, and why any is missing. */
export function screenshotTargets(
  wanted: readonly string[],
  data: unknown
): { ids: string[]; notes: string[] } {
  const { value, truncated } = data as ScriptData;
  const returned = new Map(
    value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : []
  );
  const listed = [...returned.keys()].slice(0, 20).join(", ") + (returned.size > 20 ? ", …" : "");
  const why = truncated
    ? "the script's result was too long to read its keys. Return less, or pass node ids."
    : returned.size === 0
      ? "the script returned no object with keys. Return one, such as { card: node }."
      : `the script returned no layer under that key. Keys returned: ${listed}.`;
  const ids = new Set<string>();
  const notes: string[] = [];
  for (const name of wanted) {
    const id = isLayerId(name) ? name : layerId(returned.get(name));
    if (id) ids.add(id);
    else notes.push(`No picture of ${JSON.stringify(name)}: ${why}`);
  }
  return { ids: [...ids], notes };
}

/** The pictures, and the layers in them: the plugin leaves out one it can't find. */
export type Pictures = ToolResult & { shown?: string[] };

/**
 * What follows a script's result when it asked for pictures. The edit is done by now, so nothing
 * here is an error: a picture that fails, or isn't ready in `timeLeftMs`, is one line of text.
 */
export async function scriptPictures(
  wanted: readonly string[],
  data: unknown,
  take: (ids: string[]) => Promise<Pictures>,
  timeLeftMs: number
): Promise<ContentBlock[]> {
  if ((data as ScriptData | null)?.ok !== true) {
    const line =
      "No picture yet: the script is still running. When get_job shows it done, call get_screenshot.";
    return [textBlock(line)];
  }
  const { ids, notes } = screenshotTargets(wanted, data);
  const missing = notes.map(textBlock);
  if (ids.length === 0) return missing;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Pictures>((resolve) => {
    const answer = errorResult("it was not ready within this call's time.");
    timer = setTimeout(() => resolve(answer), Math.max(0, timeLeftMs));
  });
  const failed = (err: unknown): Pictures => errorResult(errorText(err));
  const { content, isError, shown = ids } = await Promise.race([take(ids).catch(failed), late]);
  clearTimeout(timer);
  const said = content.map((block) => ("text" in block ? block.text : "")).join(" ");
  // The plugin's words when it found none of the layers.
  const noneFound = isError && said.startsWith("No nodes to export.");
  if (isError && !noneFound) {
    const next = `call get_screenshot with nodeIds ${JSON.stringify(ids).replaceAll(",", ", ")}`;
    // A refusal written for a tool that did nothing must not have the edit run twice.
    const reason = said
      .replaceAll("call the tool again", next)
      .replace(/[.!?]?$/, (end) => end || ".");
    const then = reason.includes(next) ? "" : ` C${next.slice(1)}.`;
    const line = `The script ran. Its picture could not be taken: ${reason}${then} Do not run the script again.`;
    return [textBlock(line), ...missing];
  }
  const gone = noneFound ? ids : ids.filter((id) => !shown.includes(id));
  const lines = gone.map(
    (id) =>
      `The script ran. No picture of ${id}: Figma found no such layer to export; it may have been deleted. Check it with get_node.`
  );
  return [...(noneFound ? [] : content), ...lines.map(textBlock), ...missing];
}
