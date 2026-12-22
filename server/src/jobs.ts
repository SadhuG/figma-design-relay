import { createHash } from "node:crypto";
import type { BridgeResponse } from "./types.js";

export type JobState =
  "queued" | "running" | "stalled" | "done" | "failed" | "cancelled" | "lost" | "expired";

export interface JobProgress {
  done?: number;
  total?: number;
  percent?: number;
  note?: string;
  queuePosition?: number;
  /** While queued: the running job (or untracked call) this one waits behind. */
  waitingBehind?: { jobId: string; tool: string };
}

/** The progress note a queued job carries: the job it waits behind. */
export function queueNote(behind: { jobId: string; tool: string }): string {
  return `Waiting behind job ${behind.jobId} (${behind.tool}).`;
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
  /** The plugin confirmed a cancel; the job still runs until the script pauses and next calls figma. */
  cancelRequested?: boolean;
  cancelRequestedAt?: number;
  /** When a queued job began to run: its 15-minute ceiling counts from here. */
  ranFrom?: number;
  /** The plugin's queue moved on from it while it still runs (a cancelled script that hung). */
  released?: boolean;
  /** Set when a job finished some other way than the cancel asked for. */
  note?: string;
  /** The plugin session (one run of the plugin) the call was sent to. */
  session?: string;
  /** Its caller has its result: the answer reached a waiting caller, or get_job showed it. */
  delivered?: boolean;
  /** Its result was dropped to keep memory bounded; the record stays for retries and get_job. */
  resultDropped?: boolean;
  /**
   * When the plugin answered: the script is over, whatever the relay made of the answer. Without
   * it the script may still be running and editing, even for a job that ended `failed` or `lost`.
   */
  endedAt?: number;
  /** The relay lost track of it (a disconnect) and has not taken it back since. */
  lostTrack?: boolean;
  /** The plugin's code for the answer (never started, cancelled), kept when the result isn't. */
  code?: string;
  /**
   * Keys the job's run moved to since (the relay told it to re-key: a copy of the file took
   * its key while it was away), oldest first. The job is found under any of its keys, and is
   * reached where the run is now: the last one.
   */
  movedTo?: string[];
}

/** Every key a job is found under: its file's key when sent, then those its run moved to. */
export function jobKeys(job: JobRecord): string[] {
  return [job.fileKey, ...(job.movedTo ?? [])];
}

/** The key a job's run is on now. */
export function routeKey(job: JobRecord): string {
  return job.movedTo?.at(-1) ?? job.fileKey;
}

/** A file's job state for the status page. */
export interface FileJobsStatus {
  running?: { jobId: string; tool: string; agent?: string; progress?: JobProgress };
  queued: number;
}

export type JobSummary = Pick<
  JobRecord,
  "jobId" | "tool" | "state" | "createdAt" | "finishedAt" | "preview" | "fileKey" | "fileName"
> & {
  /** Another run of the plugin holds this job's file key now: a relaunch, or a copy of the file. */
  otherRun?: true;
};

/** Tools that can outlive one MCP call and so run as jobs. */
export const JOB_TRACKED_TOOLS: ReadonlySet<string> = new Set([
  "run_script",
  // run_script with fonts to preload, on the wire; its job is recorded as run_script.
  "run_script_fonts",
  "import_html_layers",
  "render_diagram",
  "search_design_system",
]);

export const WAIT_LIMIT_MS = 170_000;
export const HARD_CEILING_MS = 900_000;
/** Nothing runs past this, however steadily it reports progress. */
export const ABSOLUTE_CEILING_MS = 3_600_000;
export const STALL_MS = 120_000;
export const RETENTION_MS = 1_800_000;
export const PER_FILE_LIMIT = 100;
/**
 * Results beyond PER_FILE_LIMIT a file keeps whole while their callers haven't received them
 * (a call answered `running`, read later with get_job). Past both, the oldest results are
 * dropped and their jobs keep only a small record.
 */
export const UNDELIVERED_OVERFLOW = 20;
/**
 * Finished job records a file keeps at most, results dropped or not: enough that a keyed retry
 * within the retention window still finds its job, small enough to bound memory.
 */
export const MAX_RECORDS_PER_FILE = 1000;
/** get_job's and a duplicate's words for a job whose result the relay no longer keeps. */
export const RESULT_DROPPED_MESSAGE =
  "This job finished, but its result is no longer kept: the file had more finished jobs than the relay keeps results for. Inspect the file (get_node, get_screenshot) for its outcome; do not re-run it to see the result.";

const PREVIEW_LENGTH = 120;

export const WAIT_LIMIT_MIN_MS = 10_000;

/**
 * The wait limit to use: `FIGMA_DESIGN_RELAY_WAIT_MS` when it is an integer from 10,000 to
 * 170,000 (it can only lower the default), else `WAIT_LIMIT_MS`. A bad value is ignored and
 * reported once through `warn`.
 */
export function resolveWaitLimit(
  env: Record<string, string | undefined>,
  warn: (message: string) => void = (m) => console.error(m)
): number {
  const raw = env.FIGMA_DESIGN_RELAY_WAIT_MS;
  if (raw === undefined || raw === "") return WAIT_LIMIT_MS;
  const n = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (Number.isInteger(n) && n >= WAIT_LIMIT_MIN_MS && n <= WAIT_LIMIT_MS) return n;
  warn(
    `Ignoring FIGMA_DESIGN_RELAY_WAIT_MS=${JSON.stringify(raw)}: it must be a whole number from ${WAIT_LIMIT_MIN_MS} to ${WAIT_LIMIT_MS}. Using ${WAIT_LIMIT_MS}.`
  );
  return WAIT_LIMIT_MS;
}

/** The first 120 characters of a script's code; the tool name for other tools. */
export function jobPreview(tool: string, params: unknown): string {
  if (tool === "run_script" && params && typeof params === "object") {
    const code = (params as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      return code.slice(0, PREVIEW_LENGTH);
    }
  }
  return tool;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/**
 * The param a tool handler sets to name its call for requestKey dedupe, in place of hashing the
 * params it forwards (import_html_layers: its own params plus the source file's SHA-256). The
 * bridge takes it off before the plugin; only the wire schemas that need it accept it.
 */
export const RELAY_PARAMS_HASH = "relayParamsHash";

/**
 * SHA-256 hex of the canonical JSON (keys sorted at every depth) of a call's params without
 * `requestKey`, plus its node ids when it has any. Two calls with the same hash are the same call.
 */
export function canonicalParamsHash(
  params: Record<string, unknown> | undefined,
  nodeIds?: string[]
): string {
  const { requestKey: _requestKey, ...rest } = params ?? {};
  const canonical = JSON.stringify(
    sortKeys({ params: rest, ...(nodeIds?.length ? { nodeIds } : {}) })
  );
  return createHash("sha256").update(canonical).digest("hex");
}

const FINISHED: ReadonlySet<JobState> = new Set(["done", "failed", "cancelled", "lost", "expired"]);

interface Waiter {
  resolve: (record: JobRecord) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class JobStore {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly waiters = new Map<string, Set<Waiter>>();
  private readonly now: () => number;
  private readonly retentionMs: number;
  private readonly perFileLimit: number;
  private readonly overflow: number;
  private readonly maxRecords: number;

  /** Each finished job's place in finishing order, which decides what is trimmed first. */
  private readonly finishOrder = new WeakMap<JobRecord, number>();
  private finishCount = 0;
  /** When each `lost` job was lost. */
  private readonly lostAt = new WeakMap<JobRecord, number>();
  /** Jobs whose last progress came before a drop: when they were re-attached (see quietSince). */
  private readonly resumedAt = new WeakMap<JobRecord, number>();

  constructor(
    opts: {
      now?: () => number;
      retentionMs?: number;
      perFileLimit?: number;
      overflow?: number;
      maxRecords?: number;
    } = {}
  ) {
    this.now = opts.now ?? Date.now;
    this.retentionMs = opts.retentionMs ?? RETENTION_MS;
    this.perFileLimit = opts.perFileLimit ?? PER_FILE_LIMIT;
    this.overflow = opts.overflow ?? UNDELIVERED_OVERFLOW;
    this.maxRecords = opts.maxRecords ?? MAX_RECORDS_PER_FILE;
  }

  /** The job's caller has its result (see JobRecord.delivered). */
  markDelivered(jobId: string): void {
    const record = this.jobs.get(jobId);
    if (record && FINISHED.has(record.state)) record.delivered = true;
  }

  /** The store's clock: the relay times its jobs' deadlines by it too. */
  time(): number {
    return this.now();
  }

  /** `createdAt` defaults to now; the relay passes its dispatch time, so every cap agrees. */
  create(input: Omit<JobRecord, "state" | "createdAt"> & { createdAt?: number }): JobRecord {
    const t = input.createdAt ?? this.now();
    const record: JobRecord = {
      ...input,
      state: "running",
      createdAt: t,
      startedAt: input.startedAt ?? t,
    };
    this.jobs.set(record.jobId, record);
    return this.view(record);
  }

  get(jobId: string): JobRecord | undefined {
    const record = this.jobs.get(jobId);
    return record ? this.view(record) : undefined;
  }

  /** The newest job of the file with this key: an older one may be an expired tombstone. */
  findByKey(fileKey: string, requestKey: string): JobRecord | undefined {
    let found: JobRecord | undefined;
    // Map iterates in insertion order, so the last match is the newest.
    for (const record of this.jobs.values()) {
      if (record.requestKey === requestKey && jobKeys(record).includes(fileKey)) found = record;
    }
    return found ? this.view(found) : undefined;
  }

  /** Every job with this key that another file ran, newest first. */
  findByKeyElsewhere(fileKey: string, requestKey: string): JobRecord[] {
    const found: JobRecord[] = [];
    for (const record of this.jobs.values()) {
      if (record.requestKey === requestKey && !jobKeys(record).includes(fileKey)) {
        found.unshift(this.view(record));
      }
    }
    return found;
  }

  /**
   * A file's jobs, or every file's. A file open now (`holderOf` gives its connection) lists only
   * those under its key today: a job's old key can be a copy's by now. Each row names its file.
   */
  list(
    fileKey?: string,
    holderOf: (fileKey: string) => { session?: string } | undefined = () => undefined
  ): JobSummary[] {
    const out: JobSummary[] = [];
    const open = fileKey !== undefined && holderOf(fileKey) !== undefined;
    for (const record of this.jobs.values()) {
      const key = routeKey(record);
      if (fileKey !== undefined && !(open ? [key] : jobKeys(record)).includes(fileKey)) continue;
      const v = this.view(record);
      const summary: JobSummary = {
        jobId: v.jobId,
        tool: v.tool,
        state: v.state,
        createdAt: v.createdAt,
        preview: v.preview,
        fileKey: key,
        fileName: v.fileName,
      };
      const holder = holderOf(key);
      if (holder && v.session !== undefined && holder.session !== v.session) {
        summary.otherRun = true;
      }
      if (v.finishedAt !== undefined) summary.finishedAt = v.finishedAt;
      out.push(summary);
    }
    return out;
  }

  /** The jobs whose run is on `fileKey` now (the status page's row for that connection). */
  routedTo(fileKey: string): JobRecord[] {
    const out: JobRecord[] = [];
    for (const record of this.jobs.values()) {
      if (routeKey(record) === fileKey) out.push(this.view(record));
    }
    return out;
  }

  /**
   * Run `session` was re-keyed off `from` and now reports from `to`: its jobs whose run was on
   * one of those keys are found, and reached, there too.
   */
  followRun(session: string, from: readonly string[], to: string): void {
    for (const record of this.jobs.values()) {
      if (record.session === session && from.includes(routeKey(record))) {
        this.follow(record.jobId, to);
      }
    }
  }

  /** The job's run now reports from `fileKey` (a relay-directed re-key): it is found there too. */
  follow(jobId: string, fileKey: string): void {
    const record = this.jobs.get(jobId);
    if (!record || routeKey(record) === fileKey) return;
    if (jobKeys(record).includes(fileKey)) {
      record.movedTo = (record.movedTo ?? []).filter((key) => key !== fileKey);
      if (fileKey === record.fileKey && record.movedTo.length === 0) delete record.movedTo;
      if (fileKey === record.fileKey) return;
    }
    record.movedTo = [...(record.movedTo ?? []), fileKey];
  }

  progress(jobId: string, p: JobProgress): void {
    const record = this.jobs.get(jobId);
    if (!record || FINISHED.has(record.state)) return;
    const before = record.progress;
    // A place in line (a queue update, or a hello repeating it) is a sign the plugin is there,
    // not work.
    const counted = p.done !== undefined || p.total !== undefined || p.percent !== undefined;
    const work = counted || p.note !== undefined;
    const kept = { ...before };
    if (counted) {
      // One report's counters replace the last one's as a group: "1 done" after "100 of 100"
      // must not read 1%, or still 100%.
      delete kept.done;
      delete kept.total;
      delete kept.percent;
    }
    record.progress = { ...kept, ...p };
    // A place in line names its blocker each time, or none (an untracked call has no job to
    // name): an update without one clears the old blocker and the note it wrote.
    if (typeof p.queuePosition === "number" && p.queuePosition > 0 && !p.waitingBehind) {
      const old = before?.waitingBehind;
      delete record.progress.waitingBehind;
      if (old && record.progress.note === queueNote(old) && p.note === undefined) {
        delete record.progress.note;
      }
    }
    if (work) {
      record.lastProgressAt = this.now();
      this.resumedAt.delete(record);
    }
    const progress = record.progress;
    // Waiting behind another editing call reads `queued` (never stalled); position 0 means it
    // began, and so does any work reported (a missed position 0 must not leave it queued).
    if (typeof p.queuePosition === "number" && p.queuePosition > 0) {
      record.state = "queued";
      if (p.waitingBehind) record.progress.note = queueNote(p.waitingBehind);
    } else if (
      record.state === "queued" &&
      (p.queuePosition === 0 || p.done !== undefined || p.percent !== undefined)
    ) {
      this.begin(record);
    }
    // A job that runs has no place in line.
    if (record.state !== "queued") delete progress.queuePosition;
  }

  /** A queued job began to run: its 15-minute ceiling counts from now. */
  private begin(record: JobRecord): void {
    record.state = "running";
    record.ranFrom = this.now();
    const progress = record.progress;
    if (!progress) return;
    delete progress.queuePosition;
    // Who it waited behind no longer applies.
    if (progress.waitingBehind && progress.note === queueNote(progress.waitingBehind)) {
      delete progress.note;
    }
    delete progress.waitingBehind;
  }

  /** The plugin's queue moved on from this job: it may still run, but holds nothing up. */
  release(jobId: string): void {
    const record = this.jobs.get(jobId);
    // A lost job may come back: its hello says whether the queue let it go meanwhile.
    if (record && (!FINISHED.has(record.state) || record.state === "lost")) record.released = true;
  }

  /** Records a confirmed cancel. The job keeps running until its answer arrives. */
  requestCancel(jobId: string): void {
    const record = this.jobs.get(jobId);
    if (!record || FINISHED.has(record.state) || record.cancelRequested) return;
    record.cancelRequested = true;
    record.cancelRequestedAt = this.now();
  }

  /**
   * Records the plugin's answer: `done`, or `failed` for an error. `cancelled` ends it as
   * cancelled with that reason instead; `note` is kept on the record. `delivered`: the answer is
   * on its way to a waiting caller, so making room must not cost another job's unread result.
   */
  settle(
    jobId: string,
    resp: BridgeResponse,
    how: { cancelled?: string; note?: string; delivered?: boolean } = {}
  ): void {
    const record = this.jobs.get(jobId);
    // A lost job's outcome was unknown, so the plugin's late answer may still settle it.
    if (!record || (FINISHED.has(record.state) && record.state !== "lost")) return;
    delete record.reason; // A lost job's disconnect reason no longer applies.
    delete record.lostTrack;
    if (how.cancelled !== undefined) {
      record.state = "cancelled";
      record.reason = how.cancelled;
    } else {
      record.state = typeof resp.error === "string" ? "failed" : "done";
    }
    if (how.note !== undefined) record.note = how.note;
    // So does a get_job call already waiting for it.
    if (how.delivered || (this.waiters.get(jobId)?.size ?? 0) > 0) record.delivered = true;
    record.endedAt = this.now();
    record.response = resp;
    this.markFinished(record);
    this.wake(record);
    this.enforceLimit(routeKey(record));
  }

  /**
   * A `lost` job whose plugin says it is still running it goes back to `running` (or `queued`).
   * Anything else (unknown, finished, cancelled, expired) is left alone; returns whether it was
   * re-attached. `queuePosition` is the plugin's word on its place in line now: a job that
   * started while the socket was down comes back running. Without it (an older plugin), the
   * last position the relay heard decides.
   */
  reattach(jobId: string, queuePosition?: number): boolean {
    const record = this.jobs.get(jobId);
    if (!record || record.state !== "lost") return false;
    const wasQueued = (record.progress?.queuePosition ?? 0) > 0;
    // The hello names no blocker, and the one heard before the drop may be gone: forget it (and
    // the note it wrote) until the plugin's next queue update names the current one.
    const progress = record.progress;
    if (progress?.waitingBehind) {
      if (progress.note === queueNote(progress.waitingBehind)) delete progress.note;
      delete progress.waitingBehind;
    }
    if (queuePosition === undefined) {
      // Still waiting its turn, as far as the relay knows; a later queuePosition 0 starts it.
      record.state = wasQueued ? "queued" : "running";
    } else if (queuePosition > 0) {
      record.state = "queued";
      record.progress = { ...record.progress, queuePosition };
    } else if (wasQueued) {
      // It left the queue during the drop: started now, as near as the relay can tell.
      record.progress = { ...record.progress, queuePosition: 0 };
      this.begin(record);
    } else {
      record.state = "running";
    }
    delete record.finishedAt;
    delete record.reason;
    delete record.lostTrack;
    // Progress made during the drop was not heard. A job that was still reporting when it was
    // lost gets one fresh stall window; with no progress since the last one, no more, so a hung
    // script can't live on by reconnecting.
    const last = record.lastProgressAt;
    const lostAt = this.lostAt.get(record) ?? this.now();
    if (last !== undefined && lostAt - last < STALL_MS && !this.resumedAt.has(record)) {
      this.resumedAt.set(record, this.now());
    }
    return true;
  }

  /**
   * When a running job's stall window last restarted: its last progress, or its re-attachment
   * if that progress came before a drop. Undefined for a job that has never reported any.
   */
  quietSince(jobId: string): number | undefined {
    const record = this.jobs.get(jobId);
    return record && (this.resumedAt.get(record) ?? record.lastProgressAt);
  }

  /**
   * A `lost` job gets a new reason (another run of the plugin took its file's key); its
   * waiters already woke when it was lost. Any other state is left alone.
   */
  endLost(jobId: string, reason: string): void {
    const record = this.jobs.get(jobId);
    if (!record || record.state !== "lost") return;
    record.reason = reason;
    this.markFinished(record);
  }

  fail(jobId: string, state: "failed" | "cancelled" | "lost", reason: string): void {
    const record = this.jobs.get(jobId);
    if (!record || FINISHED.has(record.state)) return;
    record.state = state;
    record.reason = reason;
    this.markFinished(record);
    if (state === "lost") {
      record.lostTrack = true;
      this.lostAt.set(record, this.now());
    }
    this.wake(record);
    // A lost job may still be recovered: the sweep trims it once it no longer can be.
    if (state !== "lost") this.enforceLimit(routeKey(record));
  }

  /**
   * A job a ceiling ended `failed` whose plugin then answered that its work never started
   * (`resp`, a "Not run" refusal): the plugin's word replaces the ceiling's reason. It stays
   * `failed`, finished when the ceiling ended it.
   */
  notStarted(jobId: string, resp: BridgeResponse): void {
    const record = this.jobs.get(jobId);
    if (!record || record.state !== "failed" || typeof resp.error !== "string") return;
    record.reason = resp.error;
    record.endedAt ??= this.now();
    record.response = resp;
    this.wake(record);
  }

  /** The plugin answered a job the relay had already ended: its state stays, its run is over. */
  runEnded(jobId: string): void {
    const record = this.jobs.get(jobId);
    if (record) record.endedAt ??= this.now();
  }

  /**
   * A lost job whose outcome can no longer arrive in time (past its 60-minute cap) ends
   * `failed`, so no late answer settles it. Only a `lost` job changes.
   */
  failLost(jobId: string, reason: string): void {
    const record = this.jobs.get(jobId);
    if (!record || record.state !== "lost") return;
    record.state = "failed";
    record.reason = reason;
    delete record.lostTrack;
    this.markFinished(record);
    this.wake(record);
    this.enforceLimit(routeKey(record));
  }

  /**
   * Resolves when the job finishes, or with its current record after `ms`.
   * Rejects with `Unknown job <id>` when the id is not in the store.
   */
  waitFor(jobId: string, ms: number): Promise<JobRecord> {
    const record = this.jobs.get(jobId);
    if (!record) {
      return Promise.reject(new Error(`Unknown job ${jobId}`));
    }
    if (FINISHED.has(record.state)) return Promise.resolve(this.view(record));
    return new Promise<JobRecord>((resolve) => {
      const waiter: Waiter = {
        resolve,
        timer: setTimeout(() => {
          this.waiters.get(jobId)?.delete(waiter);
          const current = this.jobs.get(jobId);
          resolve(current ? this.view(current) : this.view(record));
        }, ms),
      };
      let set = this.waiters.get(jobId);
      if (!set) {
        set = new Set();
        this.waiters.set(jobId, set);
      }
      set.add(waiter);
    });
  }

  /**
   * Turns finished jobs older than the retention window into tombstones, and trims each file to
   * its limit (a lost job that can no longer be recovered counts from now).
   */
  sweep(): void {
    const t = this.now();
    const files = new Set<string>();
    for (const record of this.jobs.values()) files.add(routeKey(record));
    for (const fileKey of files) this.enforceLimit(fileKey);
    for (const record of this.jobs.values()) {
      if (record.state === "expired" || !FINISHED.has(record.state)) continue;
      if (t - (record.finishedAt ?? record.createdAt) < this.retentionMs) {
        continue;
      }
      record.state = "expired";
      delete record.response;
      delete record.progress;
    }
  }

  /** Stamps when a job finished, and its place in finishing order (clock times can tie). */
  private markFinished(record: JobRecord): void {
    record.finishedAt = this.now();
    this.finishOrder.set(record, ++this.finishCount);
  }

  private wake(record: JobRecord): void {
    const set = this.waiters.get(record.jobId);
    if (!set) return;
    this.waiters.delete(record.jobId);
    for (const waiter of set) {
      clearTimeout(waiter.timer);
      waiter.resolve(this.view(record));
    }
  }

  /**
   * Whether a `lost` job may still be recovered (the relay keeps its request for the plugin's
   * late answer). Such a job is not evicted: a keyed retry must find it, not run it again.
   */
  keepLost?: (jobId: string) => boolean;

  /**
   * Bounds what a file keeps, counting each job on the key its run is on now. Results: at most
   * PER_FILE_LIMIT whole, plus up to `overflow` more its callers haven't received yet; past that
   * the oldest are dropped (delivered ones first), each job keeping a small record, so a keyed
   * retry still finds it rather than running it again. Records: at most `maxRecords`, the
   * oldest without a requestKey going first, and the newest `overflow` its callers haven't
   * received last: an outcome that has only just arrived is never the one removed. Oldest means
   * finished longest ago, so a slow job outlives the quick ones sent after it. Running and
   * recoverable jobs are never touched and don't count. It runs when a job finishes and in the
   * sweep, never when one starts.
   */
  private enforceLimit(fileKey: string): void {
    const finished: JobRecord[] = [];
    for (const record of this.jobs.values()) {
      if (routeKey(record) !== fileKey) continue;
      const recoverable = record.state === "lost" && this.keepLost?.(record.jobId) === true;
      if (FINISHED.has(record.state) && !recoverable) finished.push(record);
    }
    const order = (record: JobRecord): number => this.finishOrder.get(record) ?? 0;
    finished.sort((a, b) => order(a) - order(b));
    const whole = finished.filter((record) => record.response !== undefined);
    const delivered = whole.filter((record) => record.delivered);
    const waiting = whole.filter((record) => !record.delivered);
    const allowed = this.perFileLimit + Math.min(waiting.length, this.overflow);
    const drop = whole.length - allowed;
    for (const record of [...delivered, ...waiting].slice(0, Math.max(0, drop))) {
      this.dropResult(record);
    }
    const extra = finished.length - this.maxRecords;
    if (extra <= 0) return;
    const unread = finished.filter((record) => !record.delivered);
    const newest = new Set(this.overflow > 0 ? unread.slice(-this.overflow) : []);
    const rest = finished.filter((record) => !newest.has(record));
    const unkeyed = rest.filter((record) => record.requestKey === undefined);
    const keyed = rest.filter((record) => record.requestKey !== undefined);
    for (const record of [...unkeyed, ...keyed, ...newest].slice(0, extra)) {
      this.jobs.delete(record.jobId);
      this.waiters.delete(record.jobId);
    }
  }

  /** Keep the job's record, its error's first words as the reason, but not its result. */
  private dropResult(record: JobRecord): void {
    const error = record.response?.error;
    if (error !== undefined && record.reason === undefined) record.reason = error.slice(0, 500);
    if (record.response?.code !== undefined) record.code = record.response.code;
    delete record.response;
    delete record.progress;
    record.resultDropped = true;
  }

  /** A copy whose state reads `stalled` for a running job with no recent progress. */
  private view(record: JobRecord): JobRecord {
    const copy = { ...record };
    if (copy.state === "running") {
      const last =
        this.quietSince(record.jobId) ?? copy.ranFrom ?? copy.startedAt ?? copy.createdAt;
      if (this.now() - last >= STALL_MS) copy.state = "stalled";
    }
    return copy;
  }
}
