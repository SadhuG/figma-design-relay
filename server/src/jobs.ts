import { createHash } from "node:crypto";
import { compact } from "./types.js";
import type { BridgeResponse } from "./types.js";

export type JobState =
  "queued" | "running" | "stalled" | "done" | "failed" | "cancelled" | "lost" | "expired";

export interface JobProgress {
  done?: number;
  total?: number;
  percent?: number;
  note?: string;
  queuePosition?: number;
  /** While queued: the running job this one waits behind. */
  waitingBehind?: { jobId: string; tool: string };
}

export interface JobRecord {
  jobId: string;
  tool: string;
  fileKey: string;
  fileName: string;
  agent?: string;
  requestKey?: string;
  paramsHash: string;
  preview: string;
  state: JobState;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  /** When it last reported work; its place in the queue is not work. */
  lastProgressAt?: number;
  progress?: JobProgress;
  response?: BridgeResponse;
  reason?: string;
  /** The plugin confirmed a cancel; the script still runs until it next calls figma. */
  cancelRequested?: boolean;
  cancelRequestedAt?: number;
  /** When a queued job began to run: its 15 minutes count from here. */
  ranFrom?: number;
  /** The plugin's queue moved on from it while it still runs (a cancelled script that hung). */
  released?: boolean;
  /** Set when a job finished some other way than the cancel asked for. */
  note?: string;
  /** The plugin run the call was sent to. */
  session?: string;
  /** Its caller has the result. */
  delivered?: boolean;
  /** Its result was dropped to bound memory; the record stays for retries. */
  resultDropped?: boolean;
  /** When the plugin answered. Without it the script may still be editing, whatever the state. */
  endedAt?: number;
  /** The relay lost track of it (a disconnect) and has not taken it back since. */
  lostTrack?: boolean;
  /** The answer's code, kept when the result isn't. */
  code?: string;
  /** Keys the job's run was re-keyed to since, oldest first: it is found under any of them. */
  movedTo?: string[];
}

export const jobKeys = (job: JobRecord): string[] => [job.fileKey, ...(job.movedTo ?? [])];

/** The key a job's run is on now. */
export const routeKey = (job: JobRecord): string => job.movedTo?.at(-1) ?? job.fileKey;

/** A file's job state for the status page. */
export interface FileJobsStatus {
  running?: { jobId: string; tool: string; agent?: string; progress?: JobProgress };
  queued: number;
}

export type JobSummary = Pick<
  JobRecord,
  "jobId" | "tool" | "state" | "createdAt" | "finishedAt" | "preview" | "fileKey" | "fileName"
> & {
  /** Another run of the plugin holds this job's file key now. */
  otherRun?: true;
};

/** Tools that can outlive one MCP call and so run as jobs, by wire name. */
export const JOB_TRACKED_TOOLS: ReadonlySet<string> = new Set([
  "run_script",
  "run_script_fonts",
  "import_html_layers",
  "render_diagram",
  "search_design_system",
]);

export const WAIT_LIMIT_MS = 170_000;
export const WAIT_LIMIT_MIN_MS = 10_000;
export const HARD_CEILING_MS = 900_000;
/** Nothing runs past this, however steadily it reports progress. */
export const ABSOLUTE_CEILING_MS = 3_600_000;
export const STALL_MS = 120_000;
export const RETENTION_MS = 1_800_000;
/** Results a file keeps whole, and how many more while their callers haven't read them. */
export const PER_FILE_LIMIT = 100;
export const UNDELIVERED_OVERFLOW = 20;
/** Finished records a file keeps, results dropped or not, so a keyed retry finds its job. */
export const MAX_RECORDS_PER_FILE = 1000;
export const RESULT_DROPPED_MESSAGE =
  "This job finished, but its result is no longer kept: the file had more finished jobs than the relay keeps results for. Inspect the file (get_node, get_screenshot) for its outcome; do not re-run it to see the result.";

/** `FIGMA_DESIGN_RELAY_WAIT_MS` can only lower the wait limit; a bad value is reported once. */
export function resolveWaitLimit(
  env: Record<string, string | undefined>,
  warn: (message: string) => void = (m) => console.error(m)
): number {
  const raw = env.FIGMA_DESIGN_RELAY_WAIT_MS;
  if (!raw) return WAIT_LIMIT_MS;
  const n = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (n >= WAIT_LIMIT_MIN_MS && n <= WAIT_LIMIT_MS) return n;
  warn(
    `Ignoring FIGMA_DESIGN_RELAY_WAIT_MS=${JSON.stringify(raw)}: it must be a whole number from ${WAIT_LIMIT_MIN_MS} to ${WAIT_LIMIT_MS}. Using ${WAIT_LIMIT_MS}.`
  );
  return WAIT_LIMIT_MS;
}

/** The first 120 characters of a script's code; the tool name for other tools. */
export function jobPreview(tool: string, params: unknown): string {
  const code = (params as { code?: unknown } | null | undefined)?.code;
  return tool === "run_script" && typeof code === "string" && code ? code.slice(0, 120) : tool;
}

/**
 * The param a handler sets to name its call for dedupe in place of the params it forwards
 * (import_html_layers: its own params plus the source's SHA-256). Taken off before the plugin.
 */
export const RELAY_PARAMS_HASH = "relayParamsHash";

/** Two calls with the same hash (key order and requestKey aside) are the same call. */
export function canonicalParamsHash(
  params: Record<string, unknown> | undefined,
  nodeIds?: string[]
): string {
  const { requestKey: _requestKey, ...rest } = params ?? {};
  const sorted = (_key: string, value: unknown): unknown =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value;
  const call = { params: rest, ...(nodeIds?.length ? { nodeIds } : {}) };
  return createHash("sha256").update(JSON.stringify(call, sorted)).digest("hex");
}

const FINISHED: ReadonlySet<JobState> = new Set(["done", "failed", "cancelled", "lost", "expired"]);

export const isFinished = (job: Pick<JobRecord, "state">): boolean => FINISHED.has(job.state);

/** A job and what only the store needs of it. */
interface Entry {
  job: JobRecord;
  waiters: Set<(job: JobRecord) => void>;
  /** Its place in finishing order (clock times can tie): what is trimmed first. */
  finishOrder: number;
  lostAt?: number;
  /** Re-attached since its last progress: when. */
  resumedAt?: number;
}

export class JobStore {
  private readonly jobs = new Map<string, Entry>();
  private finishCount = 0;
  /** The store's clock: the relay times its jobs' deadlines by it too. */
  readonly time: () => number;
  private readonly limits;

  constructor(
    opts: {
      now?: () => number;
      retentionMs?: number;
      perFileLimit?: number;
      overflow?: number;
      maxRecords?: number;
    } = {}
  ) {
    const { now, ...limits } = opts;
    this.time = now ?? Date.now;
    this.limits = {
      retentionMs: RETENTION_MS,
      perFileLimit: PER_FILE_LIMIT,
      overflow: UNDELIVERED_OVERFLOW,
      maxRecords: MAX_RECORDS_PER_FILE,
      ...limits,
    };
  }

  /** Whether a `lost` job may still be recovered: such a job is never evicted. */
  keepLost?: (jobId: string) => boolean;

  create(input: Omit<JobRecord, "state" | "createdAt"> & { createdAt?: number }): JobRecord {
    const createdAt = input.createdAt ?? this.time();
    const job: JobRecord = { startedAt: createdAt, ...input, state: "running", createdAt };
    const entry = { job, waiters: new Set<(job: JobRecord) => void>(), finishOrder: 0 };
    this.jobs.set(job.jobId, entry);
    return this.view(entry);
  }

  get(jobId: string): JobRecord | undefined {
    const entry = this.jobs.get(jobId);
    return entry && this.view(entry);
  }

  /** Copies of the matching jobs, oldest first. */
  private select(wanted: (job: JobRecord) => boolean): JobRecord[] {
    return [...this.jobs.values()].filter(({ job }) => wanted(job)).map((e) => this.view(e));
  }

  /** The newest job of the file with this key: an older one may be an expired tombstone. */
  findByKey(fileKey: string, requestKey: string): JobRecord | undefined {
    return this.select((job) => job.requestKey === requestKey && jobKeys(job).includes(fileKey)).at(
      -1
    );
  }

  /** Every job with this key that another file ran, newest first. */
  findByKeyElsewhere(fileKey: string, requestKey: string): JobRecord[] {
    return this.select(
      (job) => job.requestKey === requestKey && !jobKeys(job).includes(fileKey)
    ).reverse();
  }

  /** The jobs whose run is on `fileKey` now. */
  routedTo(fileKey: string): JobRecord[] {
    return this.select((job) => routeKey(job) === fileKey);
  }

  /**
   * A file's jobs, or every file's. A file open now (`holderOf` gives its connection) lists only
   * those under its key today: a job's old key can be a copy's by now.
   */
  list(
    fileKey?: string,
    holderOf: (fileKey: string) => { session?: string } | undefined = () => undefined
  ): JobSummary[] {
    const open = fileKey !== undefined && holderOf(fileKey) !== undefined;
    const listed = (job: JobRecord) =>
      fileKey === undefined || (open ? [routeKey(job)] : jobKeys(job)).includes(fileKey);
    return this.select(listed).map((job) => {
      const key = routeKey(job);
      const holder = holderOf(key);
      const otherRun = holder && job.session !== undefined && holder.session !== job.session;
      const { jobId, tool, state, createdAt, finishedAt, preview, fileName } = job;
      return compact({
        jobId,
        tool,
        state,
        createdAt,
        finishedAt,
        preview,
        fileKey: key,
        fileName,
        otherRun: otherRun ? (true as const) : undefined,
      });
    });
  }

  /** The job's run reports from `fileKey` now (the relay re-keyed it): it is found there too. */
  follow(jobId: string, fileKey: string): void {
    const job = this.jobs.get(jobId)?.job;
    if (!job || routeKey(job) === fileKey) return;
    job.movedTo = [...(job.movedTo ?? []).filter((key) => key !== fileKey), fileKey];
  }

  /** The same for all of run `session`'s jobs that were on one of the keys in `from`. */
  followRun(session: string, from: readonly string[], to: string): void {
    for (const { job } of this.jobs.values()) {
      if (job.session === session && from.includes(routeKey(job))) this.follow(job.jobId, to);
    }
  }

  markDelivered(jobId: string): void {
    const job = this.jobs.get(jobId)?.job;
    if (job && isFinished(job)) job.delivered = true;
  }

  progress(jobId: string, p: JobProgress): void {
    const entry = this.jobs.get(jobId);
    if (!entry || isFinished(entry.job)) return;
    const { job } = entry;
    const counted = p.done !== undefined || p.total !== undefined || p.percent !== undefined;
    // One report's counters replace the last one's as a group: "1 done" after "100 of 100" must
    // not still read 100%.
    const cleared = counted ? { done: undefined, total: undefined, percent: undefined } : {};
    job.progress = compact({ ...job.progress, ...cleared, ...p });
    if (counted || p.note !== undefined) {
      job.lastProgressAt = this.time();
      delete entry.resumedAt;
    }
    if (p.queuePosition !== undefined && p.queuePosition > 0) {
      job.state = "queued";
      // Each place in line names its blocker, or none.
      if (!p.waitingBehind) delete job.progress.waitingBehind;
    } else if (
      job.state === "queued" &&
      [p.queuePosition, p.done, p.percent].some(Number.isFinite)
    ) {
      // Position 0, or work reported after a missed position 0.
      this.begin(job);
    }
    if (job.state !== "queued") delete job.progress.queuePosition;
  }

  /** A queued job began to run. */
  private begin(job: JobRecord): void {
    job.state = "running";
    job.ranFrom = this.time();
    delete job.progress?.queuePosition;
    delete job.progress?.waitingBehind;
  }

  /** The plugin's queue moved on from this job: it may still run, but holds nothing up. */
  release(jobId: string): void {
    const job = this.jobs.get(jobId)?.job;
    // A lost job may come back: its hello says whether the queue let it go meanwhile.
    if (job && (!isFinished(job) || job.state === "lost")) job.released = true;
  }

  /** Records a confirmed cancel. The job keeps running until its answer arrives. */
  requestCancel(jobId: string): void {
    const job = this.jobs.get(jobId)?.job;
    if (!job || isFinished(job) || job.cancelRequested) return;
    job.cancelRequested = true;
    job.cancelRequestedAt = this.time();
  }

  /**
   * Records the plugin's answer; `cancelled` ends the job as cancelled with that reason.
   * `delivered`: the answer is on its way to a waiting caller, so it counts as read.
   */
  settle(
    jobId: string,
    resp: BridgeResponse,
    how: { cancelled?: string; note?: string; delivered?: boolean } = {}
  ): void {
    const entry = this.jobs.get(jobId);
    // A lost job's outcome was unknown, so the plugin's late answer may still settle it.
    if (!entry || (isFinished(entry.job) && entry.job.state !== "lost")) return;
    const { job } = entry;
    const failed = typeof resp.error === "string" ? "failed" : "done";
    if (how.note !== undefined) job.note = how.note;
    if (how.delivered || entry.waiters.size > 0) job.delivered = true;
    job.endedAt = this.time();
    job.response = resp;
    this.finish(entry, how.cancelled === undefined ? failed : "cancelled", how.cancelled);
  }

  /** The relay gives a job up. A `lost` one can still be ended `failed`, for good. */
  fail(jobId: string, state: "failed" | "cancelled" | "lost", reason: string): void {
    const entry = this.jobs.get(jobId);
    if (!entry) return;
    if (isFinished(entry.job) && !(entry.job.state === "lost" && state === "failed")) return;
    this.finish(entry, state, reason);
  }

  private finish(entry: Entry, state: JobState, reason: string | undefined): void {
    const { job } = entry;
    job.state = state;
    job.reason = reason;
    job.lostTrack = state === "lost" || undefined;
    if (state === "lost") entry.lostAt = this.time();
    this.markFinished(entry);
    this.wake(entry);
    // A lost job may still be recovered: the sweep trims it once it no longer can be.
    if (state !== "lost") this.enforceLimit(routeKey(job));
  }

  /** A lost job's new reason: another run of the plugin took its file's key. */
  endLost(jobId: string, reason: string): void {
    const entry = this.jobs.get(jobId);
    if (entry?.job.state !== "lost") return;
    entry.job.reason = reason;
    this.markFinished(entry);
  }

  /** A job a ceiling ended whose plugin then said its work never started: its word stands. */
  notStarted(jobId: string, resp: BridgeResponse): void {
    const entry = this.jobs.get(jobId);
    if (entry?.job.state !== "failed" || typeof resp.error !== "string") return;
    entry.job.reason = resp.error;
    entry.job.response = resp;
    this.runEnded(jobId);
    this.wake(entry);
  }

  /** The plugin answered a job the relay had already ended: its state stays, its run is over. */
  runEnded(jobId: string): void {
    const job = this.jobs.get(jobId)?.job;
    if (job) job.endedAt ??= this.time();
  }

  /**
   * A `lost` job whose plugin says it still runs it goes back to `running` or `queued`; returns
   * whether it did. Without `queuePosition` (an older plugin) the last position heard decides.
   */
  reattach(jobId: string, queuePosition?: number): boolean {
    const entry = this.jobs.get(jobId);
    if (entry?.job.state !== "lost") return false;
    const { job } = entry;
    const heard = job.progress?.queuePosition ?? 0;
    const position = queuePosition ?? heard;
    // The blocker heard of before the drop may be gone.
    delete job.progress?.waitingBehind;
    if (position > 0) {
      job.state = "queued";
      job.progress = { ...job.progress, queuePosition: position };
    } else if (heard > 0) {
      this.begin(job); // It left the queue during the drop.
    } else {
      job.state = "running";
    }
    delete job.finishedAt;
    delete job.reason;
    delete job.lostTrack;
    // A job still reporting when it was lost gets one fresh stall window; with no progress since
    // the last one, no more, so a hung script can't live on by reconnecting.
    const now = this.time();
    const quiet = (entry.lostAt ?? now) - (job.lastProgressAt ?? -Infinity);
    if (quiet < STALL_MS) entry.resumedAt ??= now;
    return true;
  }

  /** When a running job's stall window last restarted; undefined if it never reported any work. */
  quietSince(jobId: string): number | undefined {
    const entry = this.jobs.get(jobId);
    return entry?.resumedAt ?? entry?.job.lastProgressAt;
  }

  /** Resolves when the job finishes, or with its record after `ms`; undefined when unknown. */
  async waitFor(jobId: string, ms: number): Promise<JobRecord | undefined> {
    const entry = this.jobs.get(jobId);
    if (!entry || isFinished(entry.job)) return entry && this.view(entry);
    return new Promise((resolve) => {
      const done = (job: JobRecord): void => {
        clearTimeout(timer);
        entry.waiters.delete(done);
        resolve(job);
      };
      const timer = setTimeout(() => done(this.view(entry)), ms);
      entry.waiters.add(done);
    });
  }

  /** Turns jobs past the retention window into tombstones, and trims each file to its limit. */
  sweep(): void {
    const oldest = this.time() - this.limits.retentionMs;
    const files = new Set([...this.jobs.values()].map(({ job }) => routeKey(job)));
    for (const fileKey of files) this.enforceLimit(fileKey);
    for (const { job } of this.jobs.values()) {
      if (!isFinished(job) || (job.finishedAt ?? job.createdAt) > oldest) continue;
      job.state = "expired";
      delete job.response;
      delete job.progress;
    }
  }

  private markFinished(entry: Entry): void {
    entry.job.finishedAt = this.time();
    entry.finishOrder = ++this.finishCount;
  }

  private wake(entry: Entry): void {
    for (const done of [...entry.waiters]) done(this.view(entry));
  }

  /**
   * Bounds what a file keeps. Results: `perFileLimit` whole, plus up to `overflow` unread ones;
   * past that the oldest go, read ones first, each job keeping a small record. Records: at most
   * `maxRecords`, those without a requestKey going first and the newest `overflow` unread last.
   * Oldest means finished longest ago. Running and recoverable jobs don't count.
   */
  private enforceLimit(fileKey: string): void {
    const { perFileLimit, overflow, maxRecords } = this.limits;
    const finished = [...this.jobs.values()]
      .filter(({ job }) => routeKey(job) === fileKey && isFinished(job))
      .filter(({ job }) => !(job.state === "lost" && this.keepLost?.(job.jobId)))
      .sort((a, b) => a.finishOrder - b.finishOrder)
      .map(({ job }) => job);
    /** The list with the matching jobs last, each part in order. */
    const last = (jobs: JobRecord[], wanted: (job: JobRecord) => unknown): JobRecord[] => [
      ...jobs.filter((job) => !wanted(job)),
      ...jobs.filter(wanted),
    ];
    const whole = last(
      finished.filter((job) => job.response),
      (job) => !job.delivered
    );
    const unread = whole.filter((job) => !job.delivered).length;
    const over = whole.length - perFileLimit - Math.min(unread, overflow);
    for (const job of whole.slice(0, Math.max(0, over))) this.dropResult(job);
    const newest = finished
      .filter((job) => !job.delivered)
      .slice(overflow > 0 ? -overflow : Infinity);
    const order = last(
      last(finished, (job) => job.requestKey !== undefined),
      (job) => newest.includes(job)
    );
    for (const job of order.slice(0, Math.max(0, finished.length - maxRecords))) {
      this.jobs.delete(job.jobId);
    }
  }

  /** Keep the record, with its error's first words as the reason. */
  private dropResult(job: JobRecord): void {
    job.reason ??= job.response?.error?.slice(0, 500);
    job.code = job.response?.code;
    delete job.response;
    delete job.progress;
    job.resultDropped = true;
  }

  /** A copy: a running job with no recent work reads `stalled`, a queued one names its blocker. */
  private view({ job, resumedAt }: Entry): JobRecord {
    const copy = { ...job };
    const { waitingBehind: behind } = job.progress ?? {};
    if (job.state === "queued" && behind) {
      copy.progress = {
        ...job.progress,
        note: `Waiting behind job ${behind.jobId} (${behind.tool}).`,
      };
    }
    const last = resumedAt ?? job.lastProgressAt ?? job.ranFrom ?? job.startedAt ?? job.createdAt;
    if (job.state === "running" && this.time() - last >= STALL_MS) copy.state = "stalled";
    return copy;
  }
}
