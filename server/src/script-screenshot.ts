import { errorResult, textBlock, type ContentBlock, type ToolResult } from "./content.js";
import { NODE_ID } from "./schema.js";
import { errorText } from "./types.js";

/** A script's reply, as the plugin sends it once the script has ended, or the relay's job record. */
interface ScriptData {
  state?: string;
  resultDropped?: boolean;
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
  const { value, truncated, resultDropped } = data as ScriptData;
  const returned = new Map(
    value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : []
  );
  const listed = [...returned.keys()].slice(0, 20).join(", ") + (returned.size > 20 ? ", …" : "");
  const why = resultDropped
    ? "the relay no longer keeps the result."
    : truncated
      ? "the script's result was too long to read its keys."
      : returned.size === 0
        ? "the script returned no object with keys."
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
 * here is an error, and no line may lead to a second run: a picture that fails, or isn't ready in
 * `timeLeftMs`, is one line without the reason, as the relay's are written for a call that did
 * nothing ("send the call again"). Each line names the script's file: ids repeat across files.
 */
export async function scriptPictures(
  wanted: readonly string[],
  data: unknown,
  take: (ids: string[]) => Promise<Pictures>,
  timeLeftMs: number,
  fileKey?: string
): Promise<ContentBlock[]> {
  const file =
    fileKey === undefined
      ? "the fileKey of the file it ran in (check it with list_files)"
      : `fileKey ${JSON.stringify(fileKey)}`;
  const { ok, state, resultDropped } = (data ?? {}) as ScriptData;
  if (ok !== true && state !== "done") {
    const named = wanted.map((name) =>
      isLayerId(name) ? JSON.stringify(name) : `the id its result has under ${JSON.stringify(name)}`
    );
    const line = `No picture yet: the script is still running. When get_job shows it done, call get_screenshot with ${file} and as nodeIds ${named.join(" and ")}.`;
    return [textBlock(line)];
  }
  const { ids, notes } = screenshotTargets(wanted, data);
  const where = resultDropped
    ? "inspect the file to find it"
    : "changes lists the layers it created";
  const advice = `The script ran. To see a layer, call get_screenshot with ${file} and its id; ${where}. Do not run the script again.`;
  const missing = notes.length > 0 ? [textBlock([...notes, advice].join("\n"))] : [];
  if (ids.length === 0) return missing;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Pictures>((resolve) => {
    timer = setTimeout(() => resolve(errorResult("Too late.")), Math.max(0, timeLeftMs));
  });
  const failed = (err: unknown): Pictures => errorResult(errorText(err));
  const { content, isError, shown = ids } = await Promise.race([take(ids).catch(failed), late]);
  clearTimeout(timer);
  // The plugin's words when it found none of the layers.
  const noneFound =
    isError &&
    content.some((block) => "text" in block && block.text.startsWith("No nodes to export."));
  if (isError && !noneFound) {
    const nodeIds = JSON.stringify(ids).replaceAll(",", ", ");
    const line = `The script ran. Its picture could not be taken in this call. For the picture alone, call get_screenshot with ${file} and nodeIds ${nodeIds}. First check that the same file is open: a copy of it can take its key. Do not run the script again.`;
    return [textBlock(line), ...missing];
  }
  const gone = noneFound ? ids : ids.filter((id) => !shown.includes(id));
  const lines = gone.map(
    (id) =>
      `The script ran. No picture of ${id}: Figma found no such layer to export; it may have been deleted. Check it with get_node and ${file}.`
  );
  return [...(noneFound ? [] : content), ...lines.map(textBlock), ...missing];
}
