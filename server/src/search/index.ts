import type { BridgeResponse, ConnectedFile } from "../types.js";
import { mergeSearchResults, type FileOutcome, type MergedSearchResult } from "./merge.js";
import { selectSearchFiles } from "./select-files.js";

/** The I/O a search needs, so the fan-out is testable without a relay. */
export interface SearchIo {
  listFiles: () => Promise<ConnectedFile[]>;
  send: (params: Record<string, unknown>, fileKey: string) => Promise<BridgeResponse>;
  /**
   * get_job's answer for a file's requestKey (the job's record in `data`, or `state: "none"`,
   * plus a `notice` when the key named the file some other way), without dispatching anything.
   * Optional: without it a retry needs the file connected.
   */
  lookup?: (fileKey: string, requestKey: string) => Promise<BridgeResponse>;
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
  } | null;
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
 * The file a stored job belongs to, by its own (canonical) key, from get_job's record. Undefined
 * when no unexpired job has the key, so the search runs live.
 */
const storedFile = (stored: unknown): ConnectedFile | undefined => {
  const job = stored as { jobId?: unknown; state?: unknown; fileKey?: unknown; fileName?: unknown };
  if (!job || typeof job.jobId !== "string" || typeof job.fileKey !== "string") return undefined;
  if (job.state === "none" || job.state === "expired") return undefined;
  return {
    fileKey: job.fileKey,
    fileName: typeof job.fileName === "string" ? job.fileName : job.fileKey,
  };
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

  // Exactly what a single-file search sends today, so the plugin needs no change.
  const params = {
    query: args.query,
    limit: args.limit,
    allPages: args.allPages,
    ...(args.requestKey === undefined ? {} : { requestKey: args.requestKey }),
  };

  // A keyed retry to exactly one file whose key has a job on record skips live file selection,
  // so it works while that file is disconnected. get_job only finds the job and its file's own
  // key; the retry itself goes to the bridge, which answers it from the record after the same
  // checks as any keyed call (same tool, same parameters, else a refusal). A fan-out retry goes
  // through the live files; a file that dropped meanwhile has its result in get_job.
  if (args.fileKey !== undefined && args.requestKey !== undefined && io.lookup) {
    const found = await io.lookup(args.fileKey, args.requestKey).catch(() => undefined);
    const file = storedFile(found?.data);
    if (file) {
      const [answer] = await Promise.allSettled([io.send(params, file.fileKey)]);
      const merged = mergeSearchResults({
        outcomes: [outcomeOf(file, answer)],
        skipped: [],
        limit: args.limit,
        allPages: args.allPages,
      });
      return found?.notice ? { ...merged, notice: found.notice } : merged;
    }
  }

  const { selected, skipped, notice } = selectSearchFiles(await io.listFiles(), args);
  const settled = await Promise.allSettled(selected.map((file) => io.send(params, file.fileKey)));
  const outcomes = selected.map((file, index): FileOutcome => outcomeOf(file, settled[index]));

  const merged = mergeSearchResults({
    outcomes,
    skipped,
    limit: args.limit,
    allPages: args.allPages,
  });
  return notice ? { ...merged, notice } : merged;
};
