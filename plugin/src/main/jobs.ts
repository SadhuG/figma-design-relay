import type { CancelToken } from "./script-guard";
import { compact, fail, pick } from "./util";

/** A tracked request running in this plugin. A script's guard reads it as its cancel token. */
export interface Job extends CancelToken {
  requestId: string;
  type: string;
  startedAt: number;
  /** Its place in the edit queue: 0 once it runs (or for a job that never waits). */
  queuePosition: number;
  /** From then on its work may no longer start: the relay has (nearly) stopped waiting. */
  startBefore: number;
  /** A script that declared its own `figma`: it runs without the guard, so it can't stop. */
  unguarded?: true;
  /**
   * The edit queue moved on while it still ran (a hung, cancelled script). Its late finish then
   * commits no undo step and reports no change record: the next job's edits are mixed in.
   */
  released?: true;
  /** What to let go of at that moment. */
  onRelease?: () => void;
}

/** The tracked requests running now, by request id. */
export class PluginJobs {
  private readonly jobs = new Map<string, Job>();

  start(requestId: string, type: string, startBefore = Infinity, startedAt = Date.now()): Job {
    const job = { requestId, type, startedAt, queuePosition: 0, startBefore, cancelled: false };
    this.jobs.set(requestId, job);
    return job;
  }

  get(requestId: string): Job | undefined {
    return this.jobs.get(requestId);
  }

  /** Marks a job the queue moved on from. */
  release(requestId: string): void {
    const job = this.jobs.get(requestId);
    if (!job) return;
    job.released = true;
    try {
      job.onRelease?.();
    } catch {
      // Cleanup is best effort: the queue moves on regardless.
    }
  }

  /** The other released jobs still running: asked when a job starts, all that can overlap it. */
  releasedBeside(job: Job): string[] {
    const beside = [...this.jobs.values()].filter((other) => other.released && other !== job);
    return beside.map(({ requestId }) => requestId);
  }

  /** Forgets a finished job; a newer one under the same id (a restarted relay) stays. */
  finish(job: Job): void {
    if (this.jobs.get(job.requestId) === job) this.jobs.delete(job.requestId);
  }

  /**
   * The panel's list, which its hello repeats after a reconnect. A released job stays listed, so
   * the relay keeps its recovery, marked so the panel stops showing it.
   */
  running(): object[] {
    return [...this.jobs.values()].map((job) =>
      compact(pick(job, "requestId", "type", "startedAt", "queuePosition", "released"))
    );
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
export function readProgressMessages(type: string, requestId: string, percent: number): object[] {
  const panel = { type: "read-progress", requestId, percent };
  const job = { type: "job-progress", jobId: requestId, progress: { percent } };
  return TRACKED_TOOLS.has(type) ? [panel, job] : [panel];
}

/**
 * The plugin's answer to a `cancel_job` request. `cancelled`: the work will stop. `cannot-stop`:
 * it will finish. `not-running`: unknown here.
 */
export function cancelJob(jobs: PluginJobs, jobId: unknown) {
  if (typeof jobId !== "string" || jobId === "") {
    return fail("cancel_job requires a `jobId` string parameter.");
  }
  const answer = (outcome: "cancelled" | "cannot-stop" | "not-running", message: string) => ({
    jobId,
    outcome,
    message,
  });
  const job = jobs.get(jobId);
  if (!job) {
    const message = "This plugin is not running that job (it may have finished already).";
    return answer("not-running", message);
  }
  if (job.unguarded) {
    const message = "This script declares its own figma, so it can't be cancelled; it will finish.";
    return answer("cannot-stop", message);
  }
  if (!STOPPABLE_TOOLS.includes(job.type)) {
    return answer("cannot-stop", "This tool can't stop mid-way; it will finish.");
  }
  job.cancelled = true;
  return answer("cancelled", "Cancel requested: the script stops at its next call into figma.");
}
