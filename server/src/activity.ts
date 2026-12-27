import type { CallHistory, ErrorKind, HistoryInput } from "./history.js";

/**
 * What the leader remembers for the dashboard: the calls it sent to Figma and the followers that
 * talk to it. Never params or results: they can hold a whole run_script source.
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
  /** Answered `running` or `queued`: no success yet. */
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

export const readInstance = (header: string | string[] | undefined): string | null =>
  typeof header === "string" && /^\d{1,10}$/.test(header) ? header : null;

/** How a call ended, beyond its error text. */
export interface FinishHow {
  /** The kind of an error the relay made itself; without one, an error is the plugin's. */
  errorKind?: ErrorKind;
  /** A requestKey repeat answered from its first job. */
  duplicate?: boolean;
  /** Answered at the wait limit: `jobEnded` records the job's end. */
  running?: boolean;
  cancelled?: boolean;
  /** The job's plugin went away with the outcome unknown. */
  lost?: boolean;
  /** Its tool tries again another way: listed, but kept out of the history. */
  interim?: boolean;
}

/** A call's completion callback. Only its first use counts. */
export interface CallFinish {
  (error?: string, how?: FinishHow): void;
  /** The job of a call answered `running` ended: once, timed from the call's start. */
  jobEnded(error?: string, how?: Pick<FinishHow, "errorKind" | "cancelled" | "lost">): void;
}

/** Bounded history of settled calls. */
export class ActivityLog {
  private entries: ActivityEntry[] = [];
  private nextId = 1;

  constructor(
    private limit: number = ACTIVITY_LIMIT,
    private now: () => number = Date.now,
    private history: Pick<CallHistory, "append"> | null = null
  ) {}

  /** Note a call's start. `record: false` logs nothing; see SendOptions for `historyAs`. */
  start(
    tool: string,
    origin: CallOrigin,
    file: { fileKey: string; fileName: string } | null,
    { record = true, historyAs }: { record?: boolean; historyAs?: string | false } = {}
  ): CallFinish {
    if (!record) return Object.assign(() => {}, { jobEnded: () => {} });
    const startedAt = this.now();
    let state: "started" | "running" | "done" = "started";
    const append = (ms: number, error: string | undefined, how: FinishHow): void => {
      if (!this.history || historyAs === false || how.interim) return;
      const input: HistoryInput = { at: startedAt, tool: historyAs ?? tool, ms };
      // Neither a duplicate nor a `running` answer is the call's outcome.
      if (how.duplicate) input.duplicate = true;
      else if (how.running) input.running = true;
      else {
        if (how.cancelled) input.cancelled = true;
        else if (error !== undefined) input.errorKind = how.errorKind ?? "plugin";
        if (how.lost) input.lost = true;
      }
      this.history.append(input);
    };
    const finish = (error?: string, how: FinishHow = {}): void => {
      if (state !== "started") return;
      const running = !!how.running && !how.duplicate;
      state = running ? "running" : "done";
      const durationMs = this.now() - startedAt;
      append(durationMs, error, how);
      const long = error !== undefined && error.length > ERROR_TEXT_LIMIT;
      this.entries.push({
        id: this.nextId++,
        tool,
        fileKey: file?.fileKey ?? null,
        fileName: file?.fileName ?? null,
        origin,
        startedAt,
        durationMs,
        ok: error === undefined,
        ...(running ? { running } : {}),
        ...(error === undefined
          ? {}
          : { error: long ? `${error.slice(0, ERROR_TEXT_LIMIT - 1)}…` : error }),
      });
      if (this.entries.length > this.limit) this.entries.shift();
    };
    const jobEnded: CallFinish["jobEnded"] = (error, how = {}) => {
      if (state !== "running") return;
      state = "done";
      append(this.now() - startedAt, error, how);
    };
    return Object.assign(finish, { jobEnded });
  }

  /** Most recently completed first. */
  recent(): ActivityEntry[] {
    return [...this.entries].reverse();
  }
}

/** Bounded telemetry of the followers heard from lately; it never authorizes or routes. */
export class FollowerRegistry {
  /** In the order last heard from. */
  private seen = new Map<string, FollowerSeen>();

  constructor(private now: () => number = Date.now) {}

  touch(instance: string | null, isCall: boolean): void {
    this.prune();
    if (instance === null) return;
    const calls = (this.seen.get(instance)?.calls ?? 0) + (isCall ? 1 : 0);
    this.seen.delete(instance);
    this.seen.set(instance, { instance, lastSeen: this.now(), calls });
    if (this.seen.size > FOLLOWER_LIMIT) this.seen.delete(this.seen.keys().next().value!);
  }

  private prune(): void {
    const cutoff = this.now() - FOLLOWER_STALE_MS;
    for (const [instance, entry] of this.seen) {
      if (entry.lastSeen < cutoff) this.seen.delete(instance);
    }
  }

  /** Copies of the active entries, most recently heard first. */
  active(): FollowerSeen[] {
    this.prune();
    return [...this.seen.values()]
      .sort((a, b) => b.lastSeen - a.lastSeen)
      .map((entry) => ({ ...entry }));
  }
}
