import type { CancelToken } from "./script-guard";

interface Entry {
  type: string;
  startedAt: number;
  token: CancelToken;
  /** Its place in the edit queue: 0 once it runs (or for a job that never waits). */
  queuePosition: number;
  /** A script that declared its own `figma`: it runs without the guard, so it can't stop. */
  unguarded?: boolean;
}

/** The tracked requests running in this plugin, each with the token its script checks. */
export class PluginJobs {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly now: () => number = Date.now) {}

  start(requestId: string, type: string): CancelToken {
    const token: CancelToken = { cancelled: false };
    this.entries.set(requestId, { type, startedAt: this.now(), token, queuePosition: 0 });
    return token;
  }

  /** Records a job's place in the edit queue; false for a request that is not a job. */
  setQueuePosition(requestId: string, position: number): boolean {
    const entry = this.entries.get(requestId);
    if (!entry) return false;
    entry.queuePosition = position;
    return true;
  }

  /** The job's script runs without the guard (it declared its own `figma`). */
  markUnguarded(requestId: string): void {
    const entry = this.entries.get(requestId);
    if (entry) entry.unguarded = true;
  }

  unguarded(requestId: string): boolean {
    return this.entries.get(requestId)?.unguarded === true;
  }

  /** Flips the job's token. Whether the work can actually stop is the caller's business. */
  cancel(jobId: string): "cancelled" | "not-running" {
    const entry = this.entries.get(jobId);
    if (!entry) return "not-running";
    entry.token.cancelled = true;
    return "cancelled";
  }

  /** Forgets the job `start` gave `token` for; a newer one under the same id (reused by a restarted older relay) stays. */
  finish(requestId: string, token: CancelToken): void {
    if (this.entries.get(requestId)?.token === token) this.entries.delete(requestId);
  }

  /** The jobs, each with its current queue place, so a reconnect's hello re-attaches it right. */
  running(): Array<{ requestId: string; type: string; startedAt: number; queuePosition: number }> {
    return [...this.entries].map(([requestId, { type, startedAt, queuePosition }]) => ({
      requestId,
      type,
      startedAt,
      queuePosition,
    }));
  }
}

/** The tool a request type belongs to, as callers and the panel name it (the server has the same). */
export const publicToolName = (requestType: string): string =>
  requestType === "run_script_fonts" ? "run_script" : requestType;

/** The tools the relay tracks as jobs (the server's JOB_TRACKED_TOOLS). */
export const TRACKED_TOOLS: ReadonlySet<string> = new Set([
  "run_script",
  // run_script with fonts to preload: the same tool under its own request type.
  "run_script_fonts",
  "import_html_layers",
  "render_diagram",
  "search_design_system",
]);

/**
 * What a read posts to the UI at each percent: the panel's own `read-progress` always, and
 * `job-progress` (forwarded to the relay) only for a tracked request, which has a job to feed.
 */
export function readProgressMessages(
  requestType: string,
  requestId: string,
  percent: number
): object[] {
  const panel = { type: "read-progress", requestId, percent };
  if (!TRACKED_TOOLS.has(requestType)) return [panel];
  return [panel, { type: "job-progress", jobId: requestId, progress: { percent } }];
}

/** Tracked tools whose code checks the cancel token. The others finish whatever a cancel says. */
const STOPPABLE_TOOLS: ReadonlySet<string> = new Set(["run_script", "run_script_fonts"]);

export interface CancelAnswer {
  jobId: string;
  /** `cancelled`: the work will stop. `cannot-stop`: it will finish. `not-running`: unknown here. */
  outcome: "cancelled" | "cannot-stop" | "not-running";
  message: string;
}

/** The plugin's answer to a `cancel_job` request. */
export function cancelJob(jobs: PluginJobs, jobId: unknown): CancelAnswer {
  if (typeof jobId !== "string" || jobId === "") {
    throw new Error("cancel_job requires a `jobId` string parameter.");
  }
  const job = jobs.running().find((entry) => entry.requestId === jobId);
  if (!job) {
    return {
      jobId,
      outcome: "not-running",
      message: "This plugin is not running that job (it may have finished already).",
    };
  }
  if (jobs.unguarded(jobId)) {
    return {
      jobId,
      outcome: "cannot-stop",
      message: "This script declares its own figma, so it can't be cancelled; it will finish.",
    };
  }
  if (!STOPPABLE_TOOLS.has(job.type)) {
    return {
      jobId,
      outcome: "cannot-stop",
      message: "This tool can't stop mid-way; it will finish.",
    };
  }
  jobs.cancel(jobId);
  return {
    jobId,
    outcome: "cancelled",
    message: "Cancel requested: the script stops at its next call into figma.",
  };
}
