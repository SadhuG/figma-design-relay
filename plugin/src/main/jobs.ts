import type { CancelToken } from "./script-guard";
import { fail } from "./util";

interface Job {
  type: string;
  startedAt: number;
  /** Its place in the edit queue: 0 once it runs (or for a job that never waits). */
  queuePosition: number;
  token: CancelToken;
  /** A script that declared its own `figma`: it runs without the guard, so it can't stop. */
  unguarded?: boolean;
}

/** The tracked requests running in this plugin, each with the token its script checks. */
export class PluginJobs {
  private readonly jobs = new Map<string, Job>();

  constructor(private readonly now: () => number = Date.now) {}

  start(requestId: string, type: string): CancelToken {
    const token: CancelToken = { cancelled: false };
    this.jobs.set(requestId, { type, startedAt: this.now(), queuePosition: 0, token });
    return token;
  }

  /** Records a job's place in the edit queue; false for a request that is not a job. */
  setQueuePosition(requestId: string, position: number): boolean {
    const job = this.jobs.get(requestId);
    if (job) job.queuePosition = position;
    return job !== undefined;
  }

  markUnguarded(requestId: string): void {
    const job = this.jobs.get(requestId);
    if (job) job.unguarded = true;
  }

  unguarded(requestId: string): boolean {
    return this.jobs.get(requestId)?.unguarded === true;
  }

  /** Flips the job's token. Whether the work can actually stop is the caller's business. */
  cancel(requestId: string): "cancelled" | "not-running" {
    const job = this.jobs.get(requestId);
    if (!job) return "not-running";
    job.token.cancelled = true;
    return "cancelled";
  }

  /** Forgets the job `token` belongs to; a newer one under the same id (a restarted relay) stays. */
  finish(requestId: string, token: CancelToken): void {
    if (this.jobs.get(requestId)?.token === token) this.jobs.delete(requestId);
  }

  /** The jobs, each with its current queue place, so a reconnect's hello re-attaches it right. */
  running(): Array<{ requestId: string; type: string; startedAt: number; queuePosition: number }> {
    return [...this.jobs].map(([requestId, { type, startedAt, queuePosition }]) => ({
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

/** Tracked tools whose code checks the cancel token. The others finish whatever a cancel says. */
const STOPPABLE_TOOLS = ["run_script", "run_script_fonts"];

/** The tools the relay tracks as jobs (the server's JOB_TRACKED_TOOLS). */
export const TRACKED_TOOLS: ReadonlySet<string> = new Set([
  ...STOPPABLE_TOOLS,
  "import_html_layers",
  "render_diagram",
  "search_design_system",
]);

/** What a read posts to the UI at each percent; only a tracked request has a job to feed too. */
export function readProgressMessages(
  requestType: string,
  requestId: string,
  percent: number
): object[] {
  const panel = { type: "read-progress", requestId, percent };
  const job = { type: "job-progress", jobId: requestId, progress: { percent } };
  return TRACKED_TOOLS.has(requestType) ? [panel, job] : [panel];
}

export interface CancelAnswer {
  jobId: string;
  /** `cancelled`: the work will stop. `cannot-stop`: it will finish. `not-running`: unknown here. */
  outcome: "cancelled" | "cannot-stop" | "not-running";
  message: string;
}

/** The plugin's answer to a `cancel_job` request. */
export function cancelJob(jobs: PluginJobs, jobId: unknown): CancelAnswer {
  if (typeof jobId !== "string" || jobId === "") {
    return fail("cancel_job requires a `jobId` string parameter.");
  }
  const answer = (outcome: CancelAnswer["outcome"], message: string) => ({
    jobId,
    outcome,
    message,
  });
  const job = jobs.running().find((entry) => entry.requestId === jobId);
  if (!job) {
    const message = "This plugin is not running that job (it may have finished already).";
    return answer("not-running", message);
  }
  if (jobs.unguarded(jobId)) {
    const message = "This script declares its own figma, so it can't be cancelled; it will finish.";
    return answer("cannot-stop", message);
  }
  if (!STOPPABLE_TOOLS.includes(job.type)) {
    return answer("cannot-stop", "This tool can't stop mid-way; it will finish.");
  }
  const message = "Cancel requested: the script stops at its next call into figma.";
  return answer(jobs.cancel(jobId), message);
}
