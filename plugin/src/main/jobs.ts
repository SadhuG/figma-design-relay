import type { CancelToken } from "./script-guard";

interface Entry {
  type: string;
  startedAt: number;
  token: CancelToken;
}

/** The tracked requests running in this plugin, each with the token its script checks. */
export class PluginJobs {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly now: () => number = Date.now) {}

  start(requestId: string, type: string): CancelToken {
    const token: CancelToken = { cancelled: false };
    this.entries.set(requestId, { type, startedAt: this.now(), token });
    return token;
  }

  /** Flips the job's token. Whether the work can actually stop is the caller's business. */
  cancel(jobId: string): "cancelled" | "not-running" {
    const entry = this.entries.get(jobId);
    if (!entry) return "not-running";
    entry.token.cancelled = true;
    return "cancelled";
  }

  finish(requestId: string): void {
    this.entries.delete(requestId);
  }

  running(): Array<{ requestId: string; type: string; startedAt: number }> {
    return [...this.entries].map(([requestId, { type, startedAt }]) => ({
      requestId,
      type,
      startedAt,
    }));
  }
}

/** The tools the relay tracks as jobs (the server's JOB_TRACKED_TOOLS). */
export const TRACKED_TOOLS: ReadonlySet<string> = new Set([
  "run_script",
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
const STOPPABLE_TOOLS: ReadonlySet<string> = new Set(["run_script"]);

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
