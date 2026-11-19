import type { BridgeResponse, ConnectedFile } from "../types.js";
import { mergeSearchResults, type FileOutcome, type MergedSearchResult } from "./merge.js";
import { selectSearchFiles } from "./select-files.js";

/** The two pieces of I/O a search needs, so the fan-out is testable without a relay. */
export interface SearchIo {
  listFiles: () => Promise<ConnectedFile[]>;
  send: (params: Record<string, unknown>, fileKey: string) => Promise<BridgeResponse>;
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
