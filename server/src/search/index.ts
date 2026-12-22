import { fileOfError, NO_STORED_JOB_CODE, pinMismatch } from "../types.js";
import type {
  BridgeResponse,
  ConnectedFile,
  FileIdentity,
  ListedFile,
  SendOptions,
} from "../types.js";
import { mergeSearchResults, type FileOutcome, type MergedSearchResult } from "./merge.js";
import { selectSearchFiles, type SkippedFile } from "./select-files.js";

/** The I/O a search needs, so the fan-out is testable without a relay. */
export interface SearchIo {
  /** The internal listing: each file with the plugin session it is connected under. */
  listFiles: () => Promise<ListedFile[]>;
  send: (
    params: Record<string, unknown>,
    fileKey: string,
    options?: SendOptions
  ) => Promise<BridgeResponse>;
}

/** One file's answer (or failure) as an outcome the merge understands. */
const outcomeOf = (
  file: ConnectedFile,
  outcome: PromiseSettledResult<BridgeResponse>
): FileOutcome => {
  if (outcome.status === "rejected") {
    const reason: unknown = outcome.reason;
    return { file, error: reason instanceof Error ? reason.message : String(reason) };
  }
  if (outcome.value.error) return { file, error: outcome.value.error };
  // A slow file answers `running` (or `queued`) with a job id instead of a result; its late
  // hits are not merged, and the result names the job so get_job can fetch them.
  const working = outcome.value.data as {
    state?: unknown;
    jobId?: unknown;
    duplicate?: unknown;
    resultDropped?: unknown;
  } | null;
  // A keyed retry of a search whose hits the relay no longer keeps: its record is all there is.
  if (working?.resultDropped === true) {
    return {
      file,
      error: `This search already ran as job ${String(working.jobId)}, but its hits are no longer kept: the file had more finished jobs than the relay keeps results for. Search again with a new requestKey (a search changes nothing in the file).`,
    };
  }
  if (
    (working?.state === "running" || working?.state === "queued") &&
    typeof working.jobId === "string"
  ) {
    return {
      file,
      job: {
        jobId: working.jobId,
        state: working.state,
        duplicate: working.duplicate === true,
      },
    };
  }
  return { file, result: outcome.value.data };
};

/**
 * Runs `search_design_system` over the selected open files at once and merges the answers.
 * @param io - Lists the connected files and sends one file its request.
 * @param args - The tool's arguments.
 * @returns The merged result.
 * @throws When `fileKey` and `files` are both given, or when no file answered.
 */
export const searchAcrossFiles = async (
  io: SearchIo,
  args: {
    query: string;
    limit?: number;
    allPages?: boolean;
    requestKey?: string;
    fileKey?: string;
    files?: string[];
  }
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

  // Exactly what a single-file search sends today, so the plugin needs no change.
  const params = {
    query: args.query,
    limit: args.limit,
    allPages: args.allPages,
    ...(args.requestKey === undefined ? {} : { requestKey: args.requestKey }),
  };

  // A keyed retry to exactly one file whose key has a job on record skips live file selection,
  // so it works while that file is disconnected. One request asks the relay for the stored
  // answer only: it checks the job (same tool, same parameters, else a refusal) and labels it
  // with the key the job's run is on now, and with no such job it sends nothing, so the search
  // then runs live. An older relay ignores the request's storedOnly and searches as usual.
  if (args.fileKey !== undefined && args.requestKey !== undefined) {
    const [stored] = await Promise.allSettled([
      io.send(params, args.fileKey, { exact: true, storedOnly: true }),
    ]);
    const missing = stored.status === "fulfilled" && stored.value.code === NO_STORED_JOB_CODE;
    if (!missing) {
      const reached =
        stored.status === "fulfilled" ? stored.value.fileKey : fileOfError(stored.reason)?.fileKey;
      const name = stored.status === "fulfilled" ? stored.value.fileName : undefined;
      const file = {
        fileKey: reached ?? args.fileKey,
        fileName: name || reached || args.fileKey,
      };
      const merged = mergeSearchResults({
        outcomes: [outcomeOf(file, stored)],
        skipped: [],
        limit: args.limit,
        allPages: args.allPages,
      });
      // Says whose run the hits are from, when another run holds the file's key now.
      const notice = stored.status === "fulfilled" ? stored.value.notice : undefined;
      return notice ? { ...merged, notice } : merged;
    }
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
    // A slow file answers `running` (or `queued`) with a job id instead of a result.
    return outcomeOf(answered, outcome);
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
