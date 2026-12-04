import { fileOfError, pinMismatch } from "../types.js";
import type {
  BridgeResponse,
  ConnectedFile,
  FileIdentity,
  ListedFile,
  SendOptions,
} from "../types.js";
import { mergeSearchResults, type FileOutcome, type MergedSearchResult } from "./merge.js";
import { selectSearchFiles, type SkippedFile } from "./select-files.js";

/** The two pieces of I/O a search needs, so the fan-out is testable without a relay. */
export interface SearchIo {
  /** The internal listing: each file with the plugin session it is connected under. */
  listFiles: () => Promise<ListedFile[]>;
  send: (
    params: Record<string, unknown>,
    fileKey: string,
    options?: SendOptions
  ) => Promise<BridgeResponse>;
}

/**
 * Runs `search_design_system` over the selected open files at once and merges the answers.
 * @param io - Lists the connected files and sends one file its request.
 * @param args - The tool's arguments.
 * @returns The merged result.
 * @throws When `fileKey` and `files` are both given, or when no file answered.
 */
export const searchAcrossFiles = async (
  io: SearchIo,
  args: { query: string; limit?: number; allPages?: boolean; fileKey?: string; files?: string[] }
): Promise<MergedSearchResult> => {
  if (args.fileKey !== undefined && args.files !== undefined) {
    throw new Error(
      "Pass fileKey or files, not both: fileKey searches exactly one file, files narrows a search " +
        "across the open files by name or fileKey."
    );
  }
  // A blank key names no file; sent on, it would reach whichever file happens to be open.
  if (args.fileKey !== undefined && args.fileKey.trim() === "") {
    throw new Error(
      "fileKey is empty. Pass a fileKey from list_files to search one file, or leave fileKey " +
        "out to search every open design file."
    );
  }

  // fileKey searches exactly the file the relay resolves it to, whatever its editor. The key
  // goes to the bridge as given: only the bridge knows a disconnected file's key from one it has
  // never seen, and it refuses the first rather than answer from another file.
  const fanOut = args.fileKey === undefined;
  const selection: { selected: ListedFile[]; skipped: SkippedFile[] } = fanOut
    ? selectSearchFiles(await io.listFiles(), { files: args.files })
    : { selected: [{ fileKey: args.fileKey!, fileName: args.fileKey! }], skipped: [] };
  // The fan-out dispatches against the listing it selected from: each request goes exactly to
  // its file and the plugin session it was listed under. A file listed without a session (an
  // older relay or plugin) cannot be pinned, so it is skipped rather than sent unpinned.
  const skipped = [...selection.skipped];
  const selected = fanOut
    ? selection.selected.filter((file) => {
        if (file.session !== undefined) return true;
        skipped.push({
          fileKey: file.fileKey,
          fileName: file.fileName,
          reason:
            "Skipped: the relay did not say which plugin session this file is connected under, so a search could reach a copy that took its key. It is probably an older relay or plugin: restart the relay and relaunch the plugin in that file, then retry.",
        });
        return false;
      })
    : selection.selected;
  // Exactly what a single-file search sends today, so the plugin needs no change.
  const params = { query: args.query, limit: args.limit, allPages: args.allPages };
  // The caller's fileKey is the one request the bridge may forgive. The fan-out's keys come from
  // the listing, so each goes exactly to its own file and session: one that closed since, or
  // whose key another session took, is skipped, never replaced by another open file.
  const settled = await Promise.allSettled(
    selected.map((file) =>
      io.send(params, file.fileKey, fanOut ? { exact: true, session: file.session! } : {})
    )
  );

  // Each outcome is labelled with the file it reached, as the bridge names it on answers and on
  // errors: the caller's stale key is not a file to show. When nothing names the file (an older
  // leader's answer, or a failure before any file), the caller's key is looked up exactly in the
  // connection list for its name.
  const reachedOf = (outcome: PromiseSettledResult<BridgeResponse>): FileIdentity | undefined => {
    if (outcome.status === "rejected") return fileOfError(outcome.reason);
    const { fileKey, fileName } = outcome.value;
    return fileKey ? { fileKey, fileName: fileName ?? "" } : undefined;
  };
  const listed =
    args.fileKey !== undefined && settled.some((outcome) => !reachedOf(outcome))
      ? await io.listFiles().catch((): ConnectedFile[] => [])
      : [];
  const label = (file: ConnectedFile, reached: FileIdentity | undefined): ConnectedFile => {
    if (reached) return { fileKey: reached.fileKey, fileName: reached.fileName || file.fileName };
    const exact = listed.find((open) => open.fileKey === file.fileKey.trim());
    return exact ? { fileKey: exact.fileKey, fileName: exact.fileName } : file;
  };

  const notices: string[] = [];
  const outcomes: FileOutcome[] = selected.map((entry, index) => {
    // Labelled without the internal session: results show the public identity only.
    const { session: _session, ...file }: ListedFile = entry;
    const outcome = settled[index];
    const answered = label(file, reachedOf(outcome));
    if (outcome.status === "rejected") {
      const reason: unknown = outcome.reason;
      return { file: answered, error: reason instanceof Error ? reason.message : String(reason) };
    }
    const response = outcome.value;
    // A fan-out answer is used only from the key and session it was listed under: a leader
    // that ignored the pin may have answered from a copy that took the key.
    if (fanOut) {
      const mismatch = pinMismatch(response, entry.fileKey, entry.session!);
      if (mismatch) return { file, error: mismatch };
    }
    if (response.notice && !notices.includes(response.notice)) notices.push(response.notice);
    if (response.error) return { file: answered, error: response.error };
    return { file: answered, result: response.data };
  });
  const notice = notices.length > 0 ? notices.join("\n") : undefined;

  let merged: MergedSearchResult;
  try {
    merged = mergeSearchResults({
      outcomes,
      skipped,
      limit: args.limit,
      allPages: args.allPages,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // A failed search still says which file the relay used for a key that was not connected.
    if (!notice || message.includes(notice)) throw err;
    throw new Error(`${message}\n\n${notice}`, { cause: err });
  }
  return notice ? { ...merged, notice } : merged;
};
