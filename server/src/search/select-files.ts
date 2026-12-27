import { isReservedRelayKey, type ConnectedFile } from "../types.js";

/** A file that was not searched, and why: reported, never thrown. */
export interface SkippedFile {
  /** Absent when the entry named no connected file. */
  fileKey?: string;
  fileName: string;
  reason: string;
}

/** Design files hold components; FigJam boards and Slides decks do not. */
const NOT_SEARCHED: Partial<Record<string, string>> = {
  figjam: "a FigJam board",
  slides: "a Slides deck",
};

const comparable = (name: string): string => name.trim().toLowerCase();

/**
 * Picks the connected files a search covers: those `files` names by name or fileKey, or every
 * design file. A `fileKey` search does not come here: it goes to the bridge as given.
 * @returns The files to search, in connection order, and the ones left out, in the order named.
 */
export const selectSearchFiles = <T extends ConnectedFile>(
  connected: readonly T[],
  { files }: { files?: readonly string[] }
): { selected: T[]; skipped: SkippedFile[] } => {
  const taken = new Set<T>();
  const selected: T[] = [];
  const skipped: SkippedFile[] = [];
  const take = (file: T): void => {
    if (taken.has(file)) return;
    taken.add(file);
    const editor = NOT_SEARCHED[file.editorType ?? ""];
    if (!editor) return void selected.push(file);
    skipped.push({
      fileKey: file.fileKey,
      fileName: file.fileName,
      reason:
        `Skipped: ${editor}. Only design files hold components to search. Open a design ` +
        `file and run the plugin there, or pass it as \`fileKey\` (not in \`files\`) to ` +
        `search this one anyway.`,
    });
  };
  if (!files) connected.forEach(take);
  const missing = new Set<string>();
  for (const fileName of files ?? []) {
    const wanted = comparable(fileName);
    const key = fileName.trim();
    // A reserved relay key (relay-…, …-w…) names one document: only that exact connected key,
    // never a file displayed under that text (as in the bridge and Code Connect).
    const byName = !isReservedRelayKey(key);
    const matches = connected.filter(
      (file) => file.fileKey === key || (byName && comparable(file.fileName) === wanted)
    );
    matches.forEach(take);
    if (matches.length > 0 || missing.has(wanted)) continue;
    missing.add(wanted);
    const open = connected.map((file) => `"${file.fileName}" (fileKey: ${file.fileKey})`);
    const listed =
      open.length > 0 ? `Open files: ${open.join(", ")}.` : "No files are open with the plugin.";
    skipped.push({ fileName, reason: `Not open with the plugin. ${listed}` });
  }

  // The merge picks an original by file order, so the order the files were named must not matter.
  selected.sort((a, b) => connected.indexOf(a) - connected.indexOf(b));
  return { selected, skipped };
};
