import type { BridgeResponse, ConnectedFile } from "../types.js";
import { mergeSearchResults, type FileOutcome, type MergedSearchResult } from "./merge.js";
import { selectSearchFiles } from "./select-files.js";

/** The I/O a search needs, so the fan-out is testable without a relay. */
export interface SearchIo {
  listFiles: () => Promise<ConnectedFile[]>;
  send: (params: Record<string, unknown>, fileKey: string) => Promise<BridgeResponse>;
  /**
   * What get_job finds for a file's requestKey (its view of the job, or `state: "none"`),
   * without dispatching anything. Optional: without it a retry needs the file connected.
   */
  lookup?: (fileKey: string, requestKey: string) => Promise<unknown>;
}

/**
 * A stored job as one file's outcome, for a keyed retry to exactly one file: its hits when it
 * finished (marked duplicate), the job while it still works, or why it ended. Undefined when
 * no job is on record, so the search runs live.
 */
const storedOutcome = (
  stored: unknown,
  fileKey: string,
  requestKey: string
): FileOutcome | undefined => {
  const job = stored as {
    jobId?: unknown;
    state?: unknown;
    fileName?: unknown;
    data?: unknown;
    error?: unknown;
    reason?: unknown;
  } | null;
  if (!job || typeof job.jobId !== "string" || typeof job.state !== "string") return undefined;
  const file: ConnectedFile = {
    fileKey,
    fileName: typeof job.fileName === "string" ? job.fileName : fileKey,
  };
  const { jobId, state } = job;
  if (state === "done") {
    if (!job.data || typeof job.data !== "object") return undefined;
    return { file, result: { ...(job.data as object), duplicate: true } };
  }
  if (state === "running" || state === "stalled" || state === "queued") {
    return {
      file,
      job: { jobId, state: state === "queued" ? "queued" : "running", duplicate: true },
    };
  }
  if (state === "failed" || state === "cancelled" || state === "lost") {
    const why = typeof job.error === "string" ? job.error : String(job.reason ?? `it ${state}`);
    return {
      file,
      error: `${why} (requestKey "${requestKey}" matched job ${jobId}, which ${state}. A search changes nothing, so searching again is safe: use a new requestKey.)`,
    };
  }
  return undefined;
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

  // A keyed retry to exactly one file answers from that file's stored job before any live
  // file selection, so it works while the file is disconnected. A fan-out retry goes through
  // the live files; a file that dropped meanwhile has its result in get_job (requestKey, fileKey).
  if (args.fileKey !== undefined && args.requestKey !== undefined && io.lookup) {
    const stored = await io.lookup(args.fileKey, args.requestKey).catch(() => undefined);
    const outcome = storedOutcome(stored, args.fileKey, args.requestKey);
    if (outcome) {
      return mergeSearchResults({
        outcomes: [outcome],
        skipped: [],
        limit: args.limit,
        allPages: args.allPages,
      });
    }
  }

  const { selected, skipped, notice } = selectSearchFiles(await io.listFiles(), args);
  // Exactly what a single-file search sends today, so the plugin needs no change.
  const params = {
    query: args.query,
    limit: args.limit,
    allPages: args.allPages,
    ...(args.requestKey === undefined ? {} : { requestKey: args.requestKey }),
  };
  const settled = await Promise.allSettled(selected.map((file) => io.send(params, file.fileKey)));

  const outcomes = selected.map((file, index): FileOutcome => {
    const outcome = settled[index];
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
  });

  const merged = mergeSearchResults({
    outcomes,
    skipped,
    limit: args.limit,
    allPages: args.allPages,
  });
  return notice ? { ...merged, notice } : merged;
};
