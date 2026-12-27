import { errorText, fileOfError, NO_STORED_JOB_CODE, pinMismatch } from "../types.js";
import type { BridgeResponse, FileIdentity, ListedFile, SendOptions } from "../types.js";
import { mergeSearchResults, type FileOutcome, type MergedSearchResult } from "./merge.js";
import { selectSearchFiles } from "./select-files.js";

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

interface SearchArgs {
  query: string;
  limit?: number;
  allPages?: boolean;
  requestKey?: string;
  fileKey?: string;
  files?: string[];
}

type Settled = PromiseSettledResult<BridgeResponse>;

/** One file's answer (or failure) as an outcome the merge understands. */
const outcomeOf = (file: FileIdentity, outcome: Settled): FileOutcome => {
  if (outcome.status === "rejected") return { file, error: errorText(outcome.reason) };
  const { data, error } = outcome.value;
  if (error) return { file, error };
  const { state, jobId, duplicate, resultDropped } = (data ?? {}) as Record<string, unknown>;
  // A keyed retry of a search whose hits the relay no longer keeps: its record is all there is.
  if (resultDropped === true) {
    return {
      file,
      error: `This search already ran as job ${String(jobId)}, but its hits are no longer kept: the file had more finished jobs than the relay keeps results for. Search again with a new requestKey (a search changes nothing in the file).`,
    };
  }
  // A slow file answers with a job id instead of a result; its late hits are not merged, and the
  // result names the job so get_job can fetch them.
  if ((state === "running" || state === "queued") && typeof jobId === "string") {
    return { file, job: { jobId, state, ...(duplicate === true && { duplicate }) } };
  }
  return { file, result: data };
};

/** The file an outcome reached, as the bridge names it on answers and on errors. */
const reachedOf = (outcome: Settled): FileIdentity | undefined => {
  if (outcome.status === "rejected") return fileOfError(outcome.reason);
  const { fileKey, fileName = "" } = outcome.value;
  return fileKey ? { fileKey, fileName } : undefined;
};

const noticeOf = (outcome: Settled): string | undefined =>
  outcome.status === "fulfilled" ? outcome.value.notice : undefined;

/** Merges the outcomes; the bridge's file-lookup notices go on the result, or on the failure. */
const merge = (
  input: Parameters<typeof mergeSearchResults>[0],
  settled: Settled[]
): MergedSearchResult => {
  const notice = [...new Set(settled.map(noticeOf).filter(Boolean))].join("\n");
  try {
    const merged = mergeSearchResults(input);
    return notice ? { ...merged, notice } : merged;
  } catch (err) {
    const message = errorText(err);
    if (!notice || message.includes(notice)) throw err;
    throw new Error(`${message}\n\n${notice}`, { cause: err });
  }
};

/** Searches the one file the relay resolves `fileKey` to, whatever its editor. */
const searchOneFile = async (
  io: SearchIo,
  args: SearchArgs & { fileKey: string },
  params: Record<string, unknown>
): Promise<MergedSearchResult> => {
  const { fileKey, limit, allPages } = args;
  const ask = async (options: SendOptions): Promise<Settled> =>
    (await Promise.allSettled([io.send(params, fileKey, options)]))[0];
  const finish = (file: FileIdentity, settled: Settled): MergedSearchResult =>
    merge({ outcomes: [outcomeOf(file, settled)], skipped: [], limit, allPages }, [settled]);

  // A keyed retry whose key has a job on record skips live file selection, so it works while that
  // file is disconnected. The relay answers from the stored job only: it checks the job (same
  // tool, same parameters, else a refusal) and labels it with the key the job's run is on now.
  // With no such job it sends nothing, so the search then runs live. An older relay ignores
  // storedOnly and searches as usual.
  if (args.requestKey !== undefined) {
    const stored = await ask({ exact: true, storedOnly: true });
    if (stored.status === "rejected" || stored.value.code !== NO_STORED_JOB_CODE) {
      const reached = reachedOf(stored);
      const key = reached?.fileKey ?? fileKey;
      const name = stored.status === "fulfilled" ? stored.value.fileName : undefined;
      return finish({ fileKey: key, fileName: name || key }, stored);
    }
  }

  // The key goes to the bridge as given: only the bridge knows a disconnected file's key from one
  // it has never seen, and it refuses the first rather than answer from another file.
  const settled = await ask({});
  const reached = reachedOf(settled);
  if (reached) return finish({ ...reached, fileName: reached.fileName || fileKey }, settled);
  // Nothing names the file (an older leader's answer, or a failure before any file), so the
  // caller's key is looked up exactly in the connection list for its name.
  const open = await io.listFiles().catch((): ListedFile[] => []);
  const listed = open.find((file) => file.fileKey === fileKey.trim());
  return finish(listed ?? { fileKey, fileName: fileKey }, settled);
};

/**
 * Runs `search_design_system` over the selected open files at once and merges the answers.
 * @throws When `fileKey` and `files` are both given, or when no file answered.
 */
export const searchAcrossFiles = async (
  io: SearchIo,
  args: SearchArgs
): Promise<MergedSearchResult> => {
  const { fileKey, files, query, limit, allPages, requestKey } = args;
  if (fileKey !== undefined && files !== undefined) {
    throw new Error(
      "Pass fileKey or files, not both: fileKey searches exactly one file, files narrows a search " +
        "across the open files by name or fileKey."
    );
  }
  // A blank key names no file; sent on, it would reach whichever file happens to be open.
  if (fileKey !== undefined && fileKey.trim() === "") {
    throw new Error(
      "fileKey is empty. Pass a fileKey from list_files to search one file, or leave fileKey " +
        "out to search every open design file."
    );
  }
  // Exactly what a single-file search sends today, so the plugin needs no change.
  const params = { query, limit, allPages, ...(requestKey !== undefined && { requestKey }) };
  if (fileKey !== undefined) return searchOneFile(io, { ...args, fileKey }, params);

  // The fan-out dispatches against the listing it selected from: each request goes exactly to its
  // file and the plugin session it was listed under. One that closed since, or whose key another
  // session took, is skipped, never replaced by another open file. A file listed without a
  // session (an older relay or plugin) cannot be pinned, so it is not sent at all.
  const { selected, skipped } = selectSearchFiles(await io.listFiles(), { files });
  const pinned = selected.flatMap(({ fileKey: key, fileName, session }) => {
    if (session !== undefined) return [{ file: { fileKey: key, fileName }, session }];
    skipped.push({
      fileKey: key,
      fileName,
      reason:
        "Skipped: the relay did not say which plugin session this file is connected under, so a search could reach a copy that took its key. It is probably an older relay or plugin: restart the relay and relaunch the plugin in that file, then retry.",
    });
    return [];
  });
  const settled = await Promise.allSettled(
    pinned.map(({ file, session }) => io.send(params, file.fileKey, { exact: true, session }))
  );
  const mismatches = settled.map((outcome, index) => {
    const { file, session } = pinned[index];
    return outcome.status === "fulfilled"
      ? pinMismatch(outcome.value, file.fileKey, session)
      : undefined;
  });
  // An answer is used only from the key and session it was listed under: a leader that ignored
  // the pin may have answered from a copy that took the key.
  const outcomes = settled.map((outcome, index): FileOutcome => {
    const { file } = pinned[index];
    if (mismatches[index]) return { file, error: mismatches[index] };
    const reached = reachedOf(outcome) ?? file;
    return outcomeOf({ ...reached, fileName: reached.fileName || file.fileName }, outcome);
  });
  return merge(
    { outcomes, skipped, limit, allPages },
    settled.filter((_, index) => !mismatches[index])
  );
};
