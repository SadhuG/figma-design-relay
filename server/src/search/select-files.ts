import { isReservedRelayKey } from "../types.js";
import type { ConnectedFile } from "../types.js";

/** A file that was not searched, and why — reported, never thrown. */
export interface SkippedFile {
  /** Absent when the entry named no connected file. */
  fileKey?: string;
  fileName: string;
  reason: string;
}

export interface FileSelection<T extends ConnectedFile = ConnectedFile> {
  selected: T[];
  skipped: SkippedFile[];
}

/** Design files hold components; FigJam boards and Slides decks do not. */
const NOT_SEARCHED: Partial<Record<string, string>> = {
  figjam: "a FigJam board",
  slides: "a Slides deck",
};

const openFiles = (connected: readonly ConnectedFile[]): string =>
  connected.length === 0
    ? "No files are open with the plugin."
    : `Open files: ${connected
        .map((file) => `"${file.fileName}" (fileKey: ${file.fileKey})`)
        .join(", ")}.`;

const comparable = (name: string): string => name.trim().toLowerCase();

/**
 * Picks the connected files a search covers. A `fileKey` search does not come here: it goes to
 * the bridge as given (see `searchAcrossFiles`).
 * @param connected - The files `list_files` reports, in connection order.
 * @param request - `files` to narrow by name or fileKey, or nothing for every design file.
 * @returns The files to search, in connection order, and the ones left out with a reason.
 */
export const selectSearchFiles = <T extends ConnectedFile>(
  connected: readonly T[],
  request: { files?: readonly string[] }
): FileSelection<T> => {
  const selected: T[] = [];
  const skipped: SkippedFile[] = [];

  const take = (file: T): void => {
    const seen = [...selected, ...skipped].some((entry) => entry.fileKey === file.fileKey);
    if (seen) return;
    const editor = file.editorType ? NOT_SEARCHED[file.editorType] : undefined;
    if (editor) {
      skipped.push({
        fileKey: file.fileKey,
        fileName: file.fileName,
        reason:
          `Skipped: ${editor}. Only design files hold components to search. Open a design ` +
          `file and run the plugin there, or pass it as \`fileKey\` (not in \`files\`) to ` +
          `search this one anyway.`,
      });
      return;
    }
    selected.push(file);
  };

  if (request.files === undefined) {
    connected.forEach(take);
    return { selected, skipped };
  }

  const missing = new Set<string>();
  for (const entry of request.files) {
    const wanted = comparable(entry);
    const key = entry.trim();
    // A reserved relay key (relay-…, …-w…) names one document: only that exact connected key,
    // never a file displayed under that text (as in the bridge and Code Connect).
    const matches = isReservedRelayKey(key)
      ? connected.filter((file) => file.fileKey === key)
      : connected.filter((file) => file.fileKey === key || comparable(file.fileName) === wanted);
    if (matches.length > 0) {
      matches.forEach(take);
    } else if (!missing.has(wanted)) {
      missing.add(wanted);
      skipped.push({
        fileName: entry,
        reason: `Not open with the plugin. ${openFiles(connected)}`,
      });
    }
  }
  // The merge picks an original by file order, so the order the files were named must not matter.
  const order = (file: T): number => connected.indexOf(file);
  selected.sort((a, b) => order(a) - order(b));
  return { selected, skipped };
};
