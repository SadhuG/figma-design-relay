import type { CallHistory, ErrorKind, HistoryInput } from "./history.js";

/**
 * What the leader remembers for the dashboard: the tool calls it sent to Figma
 * and the follower processes that talk to it. Never params or results — a
 * call's arguments can hold a whole run_script source. The recent calls live in
 * memory; the call history file (history.ts) gets only tool, duration and error kind.
 */

/** Where a tool call entered the leader. */
export type CallOrigin = { kind: "local" } | { kind: "follower"; instance: string | null };

export interface ActivityEntry {
  id: number;
  tool: string;
  fileKey: string | null;
  fileName: string | null;
  origin: CallOrigin;
  startedAt: number;
  durationMs: number;
  ok: boolean;
  error?: string;
  /** Answered `running` or `queued`: the call's work had not ended, so it is no success yet. */
  running?: true;
}

export interface FollowerSeen {
  instance: string;
  lastSeen: number;
  calls: number;
}

export const ACTIVITY_LIMIT = 200;
export const ERROR_TEXT_LIMIT = 300;
export const FOLLOWER_STALE_MS = 60_000;
export const FOLLOWER_LIMIT = 256;

/** Followers and the election name their process on every request to the leader. */
export const INSTANCE_HEADER = "x-relay-instance";
export const INSTANCE_ID = String(process.pid);

const INSTANCE_PATTERN = /^\d{1,10}$/;

/** Accept one numeric process label of at most ten digits; ignore missing or malformed headers. */
export function readInstance(header: string | string[] | undefined): string | null {
  return typeof header === "string" && INSTANCE_PATTERN.test(header) ? header : null;
}

/** How a call ended, beyond its error text, for the call history. */
export interface FinishHow {
  /** The kind of an error the relay made itself; without one, an error counts as the plugin's. */
  errorKind?: ErrorKind;
  /** A requestKey repeat answered from its first job. */
  duplicate?: boolean;
  /** Answered `running`/`queued` at the wait limit: the job's end is recorded by `jobEnded`. */
  running?: boolean;
  /** The job was cancelled on request. */
  cancelled?: boolean;
  /** The job ended lost: its plugin went away with the outcome unknown. */
  lost?: boolean;
  /**
   * Not the call's outcome: its tool tries again another way (create_image sends the bytes after
   * `image-missing`). Listed as a request, kept out of the call history.
   */
  interim?: boolean;
}

/** A call's completion callback. Only its first use counts. */
export interface CallFinish {
  (error?: string, how?: FinishHow): void;
  /**
   * The job of a call answered `running` ended: record its outcome, timed from the call's
   * start, in the call history. Once; ignored for a call that was not answered `running`.
   */
  jobEnded(error?: string, how?: Pick<FinishHow, "errorKind" | "cancelled" | "lost">): void;
}

/** Bounded history of settled calls, excluding arguments and results. */
export class ActivityLog {
  private entries: ActivityEntry[] = [];
  private nextId = 1;

  /**
   * Configure retained entry count and the clock used for start times and durations.
   * `history`, when given, also gets every finished call (the leader's CallHistory).
   */
  constructor(
    private limit: number = ACTIVITY_LIMIT,
    private now: () => number = Date.now,
    private history: Pick<CallHistory, "append"> | null = null
  ) {}

  /**
   * Capture dispatch time and file identity; return an idempotent completion callback.
   * Omitting its error records success; supplying one records a truncated failure message.
   */
  start(
    tool: string,
    origin: CallOrigin,
    file: { fileKey: string; fileName: string } | null,
    /**
     * `record: false` is for the relay's own housekeeping calls: nothing is logged for them.
     * `historyAs` names the tool call this request is part of (see SendOptions).
     */
    opts: { record?: boolean; historyAs?: string | false } = {}
  ): CallFinish {
    if (opts.record === false) {
      const silent = (() => {}) as CallFinish;
      silent.jobEnded = () => {};
      return silent;
    }
    const startedAt = this.now();
    let done = false;
    let awaitingJob = false;
    const record = (
      ms: number,
      error: string | undefined,
      how: FinishHow,
      flag?: "duplicate" | "running"
    ): void => {
      if (!this.history || opts.historyAs === false || how.interim) return;
      const input: HistoryInput = { at: startedAt, tool: opts.historyAs ?? tool, ms };
      if (flag) input[flag] = true;
      else if (how.cancelled) input.cancelled = true;
      // Untagged errors are the plugin's: its text (a user script's, even) is never read for a
      // kind. The relay tags the errors it makes itself.
      else if (error !== undefined) input.errorKind = how.errorKind ?? "plugin";
      if (how.lost && !flag) input.lost = true;
      this.history.append(input);
    };
    const finish = ((error?: string, how: FinishHow = {}) => {
      if (done) return;
      done = true;
      const durationMs = this.now() - startedAt;
      // A duplicate never reached Figma, and a `running` answer is not the call's outcome:
      // both are kept apart, so per-tool errors and durations stay true.
      const flag = how.duplicate ? "duplicate" : how.running ? "running" : undefined;
      awaitingJob = flag === "running";
      record(durationMs, error, how, flag);
      const entry: ActivityEntry = {
        id: this.nextId++,
        tool,
        fileKey: file?.fileKey ?? null,
        fileName: file?.fileName ?? null,
        origin,
        startedAt,
        durationMs,
        ok: error === undefined,
        ...(flag === "running" ? { running: true as const } : {}),
      };
      if (error !== undefined) {
        entry.error =
          error.length > ERROR_TEXT_LIMIT ? `${error.slice(0, ERROR_TEXT_LIMIT - 1)}…` : error;
      }
      this.entries.push(entry);
      if (this.entries.length > this.limit) this.entries.shift();
    }) as CallFinish;
    finish.jobEnded = (error, how = {}) => {
      if (!awaitingJob) return;
      awaitingJob = false;
      record(this.now() - startedAt, error, how);
    };
    return finish;
  }

  /** Return a new array of retained entries, most recently completed first. */
  recent(): ActivityEntry[] {
    return [...this.entries].reverse();
  }
}

/** Bounded, least-recently-observed telemetry; labels never authorize or route requests. */
export class FollowerRegistry {
  private seen = new Map<string, FollowerSeen>();

  /** Use the supplied epoch-millisecond clock for refresh and expiry. */
  constructor(private now: () => number = Date.now) {}

  /** Expire stale telemetry on every observation, then refresh a label and count RPC requests. */
  touch(instance: string | null, isCall: boolean): void {
    const now = this.now();
    this.prune(now);
    if (instance === null) return;
    const entry = this.seen.get(instance) ?? { instance, lastSeen: 0, calls: 0 };
    entry.lastSeen = now;
    if (isCall) entry.calls++;
    // Map insertion order tracks observations, including ties in the clock.
    this.seen.delete(instance);
    this.seen.set(instance, entry);
    if (this.seen.size > FOLLOWER_LIMIT) {
      this.seen.delete(this.seen.keys().next().value!);
    }
  }

  /** Remove expired labels without requiring a dashboard snapshot or a background timer. */
  private prune(now: number): void {
    const cutoff = now - FOLLOWER_STALE_MS;
    for (const [instance, entry] of this.seen) {
      if (entry.lastSeen < cutoff) this.seen.delete(instance);
    }
  }

  /** Expire stale labels and return copies of active entries, most recently heard first. */
  active(): FollowerSeen[] {
    this.prune(this.now());
    return [...this.seen.values()]
      .sort((a, b) => b.lastSeen - a.lastSeen)
      .map((entry) => ({ ...entry }));
  }
}
