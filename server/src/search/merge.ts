import { compact, type FileIdentity } from "../types.js";
import type { SkippedFile } from "./select-files.js";

/** One hit as a single file's plugin returns it (`searchDesignSystem` in the plugin's library.ts). */
export interface FileHit {
  id: string;
  name: string;
  kind: "component" | "componentSet" | "variableCollection";
  key?: string;
  remote?: boolean;
  libraryName?: string;
  score: number;
}

interface FileSearchResult {
  results: FileHit[];
  searched: string[];
  duplicate?: unknown;
  /** Set by the plugin when it cut its own list to `limit`. */
  total?: number;
  libraryError?: string;
  instanceError?: string;
}

/** A search still working in Figma; `duplicate` when an earlier call with the same requestKey began it. */
interface SearchJob {
  jobId: string;
  state: "running" | "queued";
  duplicate?: true;
}

/** What one file's request came back with: a plugin result, a job still working, or why neither. */
export interface FileOutcome {
  file: FileIdentity;
  result?: unknown;
  error?: string;
  job?: SearchJob;
}

interface MergedHit extends FileHit, FileIdentity {
  /** Every other searched file the same component or collection appears in. */
  alsoIn?: Array<FileIdentity & { id: string }>;
}

export interface MergedSearchResult {
  results: MergedHit[];
  searched: string[];
  files: {
    /** `duplicate` marks a file whose hits are an earlier call's, repeated by requestKey. */
    searched: Array<FileIdentity & { duplicate?: true }>;
    skipped: SkippedFile[];
  };
  note: string;
  /** Files whose search is still working in Figma: get_job with each jobId has their hits. */
  jobs?: Array<FileIdentity & SearchJob>;
  /** Every file's answer came from an earlier call with the same requestKey. */
  duplicate?: true;
  total?: number;
  libraryError?: string;
  /** A one-file search keeps the single-file field. */
  instanceError?: string;
  instanceErrors?: Array<{ fileName: string; message: string }>;
  /** The file-lookup notice, when `fileKey` was not connected and another file was searched. */
  notice?: string;
}

const DEFAULT_SEARCH_LIMIT = 50;
const REBUILD = "Rebuild the plugin and run it in that file again.";
const SOME_SKIPPED = " Some files were not searched; see files.skipped.";

const isHit = (value: unknown): value is FileHit => {
  const hit = value as Partial<FileHit> | null;
  return (
    typeof hit?.id === "string" &&
    typeof hit.name === "string" &&
    typeof hit.kind === "string" &&
    typeof hit.score === "number"
  );
};

// Checked hit by hit: one malformed entry must skip its file, not crash the whole search.
const isFileSearchResult = (value: unknown): value is FileSearchResult => {
  const answer = value as Partial<FileSearchResult> | null | undefined;
  return (
    Array.isArray(answer?.results) && answer.results.every(isHit) && Array.isArray(answer.searched)
  );
};

const failureReason = (error: string): string => {
  // A plugin build older than the tool does not know the request at all.
  if (/unknown request type/i.test(error)) return `${error} ${REBUILD}`;
  // A timeout can also be allPages loading every page of a large file; rerunning alone repeats it.
  if (/timed out|timeout/i.test(error)) {
    return (
      `${error} Run the plugin in that file again, then retry — without allPages, or with ` +
      `files naming fewer files, if the search was heavy.`
    );
  }
  // The bridge's refusals already name the next step; don't add a second one.
  const dropped = /disconnect|abort|not connected|no plugin connected|connection error/i;
  if (dropped.test(error) && !/then retry/i.test(error)) {
    return `${error} Run the plugin in that file again, then retry.`;
  }
  return error;
};

/** Groups the hits: one entry per component or collection, at the original when a file holds it. */
const mergeHits = (answered: Array<{ file: FileIdentity; result: FileSearchResult }>) => {
  // The key is what identifies a component across files. A hit without one is only ever itself.
  const groups = new Map<string, Array<{ file: FileIdentity; hit: FileHit }>>();
  for (const { file, result } of answered) {
    for (const hit of result.results) {
      const identity = hit.key ? `${hit.kind}:${hit.key}` : `${file.fileKey}:${hit.id}`;
      groups.set(identity, [...(groups.get(identity) ?? []), { file, hit }]);
    }
  }
  const merged = [...groups.values()].map((members): MergedHit => {
    const primary = members.find((member) => !member.hit.remote) ?? members[0];
    const others = members.filter((member) => member.file.fileKey !== primary.file.fileKey);
    return {
      ...primary.hit,
      score: Math.max(...members.map((member) => member.hit.score)),
      ...primary.file,
      ...(others.length > 0 && {
        alsoIn: others.map(({ file, hit }) => ({ ...file, id: hit.id })),
      }),
    };
  });
  // The plugin ranks names with localeCompare; a single-file search must keep its order.
  return merged.sort(
    (a, b) =>
      b.score - a.score ||
      Number(a.remote === true) - Number(b.remote === true) ||
      a.name.localeCompare(b.name)
  );
};

const jobsNote = (jobs: Array<FileIdentity & SearchJob>): string => {
  const each = jobs.map(({ fileName, state, jobId }) =>
    state === "queued"
      ? `${fileName} is waiting in Figma to be searched as job ${jobId}.`
      : `${fileName} is still being searched as job ${jobId}.`
  );
  return `${each.join(" ")} Call get_job with each jobId (waitMs to wait) for that file's hits; do not re-run the search, which would start another job.`;
};

/**
 * Merges each file's search result into one answer.
 * @param input - Each selected file's outcome, the files selection already left out, and the
 * caller's `limit` and `allPages`.
 * @throws When no file answered, naming every file's reason.
 */
export const mergeSearchResults = (input: {
  outcomes: readonly FileOutcome[];
  skipped: readonly SkippedFile[];
  limit?: number;
  allPages?: boolean;
}): MergedSearchResult => {
  const skipped = [...input.skipped];
  const jobs: Array<FileIdentity & SearchJob> = [];
  const answered: Array<{ file: FileIdentity; result: FileSearchResult; duplicate?: true }> = [];
  for (const { file: from, job, error, result } of input.outcomes) {
    const file = { fileKey: from.fileKey, fileName: from.fileName };
    if (job) {
      jobs.push({ ...file, ...job });
    } else if (error === undefined && isFileSearchResult(result)) {
      // One file answering twice is one file: a second answer would list it in its own alsoIn.
      if (answered.some((other) => other.file.fileKey === file.fileKey)) continue;
      answered.push({ file, result, ...(result.duplicate === true && { duplicate: true }) });
    } else {
      const unreadable = `The plugin returned a result this server cannot read. ${REBUILD}`;
      skipped.push({ ...file, reason: failureReason(error ?? unreadable) });
    }
  }
  const all = [...answered, ...jobs];
  if (all.length === 0) {
    const reasons = skipped.map((entry) => `"${entry.fileName}": ${entry.reason}`).join(" ");
    throw new Error(
      reasons
        ? `No file could be searched. ${reasons}`
        : "No plugin connected. Open a Figma file and run the relay plugin."
    );
  }
  const shared = compact({
    jobs: jobs.length > 0 ? jobs : undefined,
    duplicate: all.every((each) => each.duplicate) ? (true as const) : undefined,
  });
  // Nothing answered yet, but the search goes on in Figma: a normal result naming the jobs.
  if (answered.length === 0) {
    return {
      results: [],
      searched: [],
      files: { searched: [], skipped },
      note: `No hits yet: ${jobsNote(jobs)}${skipped.length > 0 ? SOME_SKIPPED : ""}`,
      ...shared,
    };
  }

  const merged = mergeHits(answered);
  const { limit = 0 } = input;
  const cap = limit >= 1 ? Math.floor(limit) : DEFAULT_SEARCH_LIMIT;
  // Each plugin already cut its own list to `limit` and said so in `total`. One file's total is
  // exact; across several files the overlap is unknown, so the largest one is a lower bound.
  const totals = answered.flatMap(({ result: { total } }) =>
    typeof total === "number" ? [total] : []
  );
  const cut = merged.length > cap || totals.length > 0;
  const total = Math.max(merged.length, ...totals);

  let note =
    "This search covers only what is listed under `searched`, in the files under `files.searched`. " +
    "The Figma Plugin API cannot full-text search an organisation's published component libraries, " +
    "so an empty result does not mean the component does not exist — ask the user to open the " +
    "library file with the plugin and search again there.";
  if (!input.allPages) {
    note +=
      " Only each file's current page was searched; pass allPages: true to search every page " +
      "(slower on a large file).";
  }
  if (cut) {
    const atLeast = totals.length > 0 && answered.length > 1 ? "at least " : "";
    note +=
      ` Only the ${Math.min(cap, merged.length)} strongest of ${atLeast}${total} ` +
      `hits are returned; narrow the query or raise limit to see more.`;
  }
  if (skipped.length > 0) note += SOME_SKIPPED;
  if (jobs.length > 0) note += ` ${jobsNote(jobs)}`;

  const instanceErrors = answered.flatMap(({ file: { fileName }, result: { instanceError } }) =>
    instanceError ? [{ fileName, message: instanceError }] : []
  );
  const oneFile = input.outcomes.length === 1;
  return {
    results: merged.slice(0, cap),
    searched: [...new Set(answered.flatMap(({ result }) => result.searched))],
    files: {
      searched: answered.map(({ file, duplicate }) => ({
        ...file,
        ...(duplicate && { duplicate }),
      })),
      skipped,
    },
    note,
    ...shared,
    ...compact({
      total: cut ? total : undefined,
      // Library access belongs to the account, not the file, so one report is enough.
      libraryError: answered.find(({ result }) => result.libraryError)?.result.libraryError,
      instanceError: oneFile ? instanceErrors[0]?.message : undefined,
      instanceErrors: oneFile || instanceErrors.length === 0 ? undefined : instanceErrors,
    }),
  };
};
