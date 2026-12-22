import { publicToolName } from "./jobs";
import { isEditingRequest } from "./undo";
import { isNumber, num } from "./util";

/** The answer code that marks a call the plugin refused before its work began. */
export const NOT_STARTED_CODE = "not-started";

/**
 * A refusal to start a call: nothing was changed. Its answer carries NOT_STARTED_CODE, which the
 * relay trusts over the words (a script can throw any text).
 */
export class NotStartedError extends Error {}

/** What a task removed from the queue rejects with. */
export const CANCELLED_BEFORE_START = "Cancelled before it started. Nothing was changed.";

/**
 * How long before the relay stops waiting a call may no longer start. The relay would time out,
 * and the call would run later as a duplicate of a retry.
 */
export const QUEUE_GIVE_UP_MARGIN_MS = 10_000;

/** The task a waiting one is stuck behind. */
export interface Blocker {
  requestId: string;
  type: string;
  /** A job the relay keeps, so get_job knows it; any other call has no job to name. */
  relayJob?: boolean;
}

/** What an untracked call that gave up in the queue rejects with. */
export const notRunMessage = (blocker: Blocker, waitedMs: number): string => {
  const waited = `for ${Math.round(waitedMs / 1000)} s and never started. Nothing was changed.`;
  const tool = publicToolName(blocker.type);
  return blocker.relayJob
    ? `Not run: it waited behind job ${blocker.requestId} (${tool}) ${waited} Retry once that job finishes (get_job). If it reads lost or failed there, its script may still be running: only Figma shows when it ends.`
    : `Not run: it waited behind another editing call (${tool}) ${waited} Retry once that call finishes.`;
};

/** What an untracked call that reached the queue with its deadline (nearly) spent rejects with. */
export const ARRIVED_LATE_MESSAGE =
  "Not run: it reached Figma after the relay had stopped waiting for it (the plugin was busy). Nothing was changed. Check the file, then retry.";

/** What a call answers when its preparation (the opening snapshot, fonts) used up its time. */
export const PREPARED_TOO_LATE_MESSAGE =
  "Not run: the relay's deadline passed while Figma prepared the call (its snapshot or fonts), so its work never started. Nothing was changed. Check the file, then retry.";

/** What a call dropped from the queue with its relay socket rejects with (nobody hears it). */
export const ORPHANED_MESSAGE =
  "Not run: the relay connection that sent it closed while it waited. Nothing was changed.";

/** The time from which a call with this deadline may no longer start its work. */
export const startDeadline = (deadlineAt: number): number => deadlineAt - QUEUE_GIVE_UP_MARGIN_MS;

/** How long a relay that names no deadline (0.13 and older) waits: its request timeout. */
export const LEGACY_WAIT_MS = 180_000;

/**
 * When the relay stops waiting for a call: its `deadlineAt`, stamped when it sent the call. An
 * older relay sends none, so its wait counts from receipt: the panel's stamp when it has one (the
 * hop into the sandbox can wait on a busy Figma), unless that lies in the future.
 */
export const dispatchDeadline = (
  request: { deadlineAt?: unknown; waitBudgetMs?: unknown; panelReceivedAt?: unknown },
  receivedAt: number
): number =>
  num(request.deadlineAt) ??
  Math.min(num(request.panelReceivedAt) ?? receivedAt, receivedAt) +
    (num(request.waitBudgetMs) ?? LEGACY_WAIT_MS);

/** How long a running task whose cancel was requested may keep the queue. */
export const HUNG_RELEASE_MS = 10_000;

/** The clock and timers the queue uses; tests pass fakes. */
export interface QueueTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
  now(): number;
}

const REAL_TIMERS: QueueTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

export interface RunOptions {
  /** How long the relay waits for this call. */
  waitBudgetMs?: number;
  /** When the relay stops waiting (see dispatchDeadline). Replaces `waitBudgetMs`. */
  deadlineAt?: number;
  /** The plugin runs the call as a job: a read then keeps its start deadline too. */
  tracked?: boolean;
  /** The request's params: a few tools are a read or a write by their `action`. */
  params?: Record<string, unknown>;
  /** The relay keeps the call as a job too, and takes it back if its socket drops. */
  relayJob?: boolean;
}

interface Call extends Blocker {
  joinedAt: number;
  /** A call still waiting then never starts, even if its timer is late. */
  giveUpAt: number;
  start: () => void;
  reject: (error: Error) => void;
  /** Gives up while waiting; once running and cancelled, releases the queue if the task hangs. */
  timer?: unknown;
}

/**
 * Runs editing requests one at a time, in arrival order: two scripts interleaving their awaits
 * would tangle each other's writes. Reads run at once. `onQueued` hears each waiting task's
 * position (1 = next, with the task it waits behind) whenever it moves, and 0 when it starts.
 */
export class EditQueue {
  private current: Call | undefined;
  private readonly waiting: Call[] = [];

  constructor(
    private readonly onQueued: (requestId: string, position: number, behind?: Blocker) => void,
    private readonly timers: QueueTimers = REAL_TIMERS,
    /** Hears a hung task's release, before the next task starts. */
    private readonly onRelease: (requestId: string) => void = () => {}
  ) {}

  get length(): number {
    return this.waiting.length;
  }

  run<T>(
    requestId: string,
    type: string,
    task: () => Promise<T>,
    { waitBudgetMs, deadlineAt, tracked, params, relayJob }: RunOptions = {}
  ): Promise<T> {
    const editing = isEditingRequest(type, params);
    const joinedAt = this.timers.now();
    const deadline =
      num(deadlineAt) ?? (isNumber(waitBudgetMs) && editing ? joinedAt + waitBudgetMs : Infinity);
    const giveUpAt = startDeadline(deadline);
    if ((editing || tracked) && joinedAt >= giveUpAt) {
      return Promise.reject(new NotStartedError(ARRIVED_LATE_MESSAGE));
    }
    if (!editing) return Promise.resolve().then(task);
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        this.current = call;
        // `then(task)` turns a synchronous throw into a rejection, so the queue always moves on.
        void Promise.resolve()
          .then(task)
          .then(resolve, reject)
          .finally(() => this.leave(call));
      };
      const call: Call = {
        requestId,
        type: publicToolName(type),
        relayJob: relayJob === true,
        joinedAt,
        giveUpAt,
        start,
        reject,
      };
      if (!this.current && this.waiting.length === 0) return start();
      if (giveUpAt < Infinity) {
        call.timer = this.timers.set(() => this.giveUp(call), giveUpAt - joinedAt);
      }
      this.waiting.push(call);
      this.report(this.waiting.length - 1);
    });
  }

  /** Drops a waiting task, which then rejects. A running task cannot be removed. */
  remove(requestId: string): boolean {
    return this.drop((call) => call.requestId === requestId, CANCELLED_BEFORE_START);
  }

  /** The relay socket went away: the calls it does not take back have failed for their caller. */
  dropOrphans(): void {
    while (this.drop((call) => !call.relayJob, ORPHANED_MESSAGE));
  }

  /**
   * A cancel was requested for the running task. If it hasn't finished HUNG_RELEASE_MS later,
   * the next task starts anyway, unless `canRelease` then says no (a script running without
   * the guard could still write anywhere).
   */
  cancelRequested(requestId: string, canRelease: () => boolean = () => true): void {
    const running = this.current;
    if (running?.requestId !== requestId || running.timer !== undefined) return;
    running.timer = this.timers.set(() => {
      if (this.current !== running || !canRelease()) return;
      this.onRelease(requestId);
      this.leave(running);
    }, HUNG_RELEASE_MS);
  }

  private clear(call: Call): void {
    if (call.timer !== undefined) this.timers.clear(call.timer);
    call.timer = undefined;
  }

  /** Never starts a call that waited too long: the relay has given up on it, or is about to. */
  private giveUp(call: Call, behind = this.current ?? call): void {
    const message = notRunMessage(behind, this.timers.now() - call.joinedAt);
    this.drop((other) => other === call, message);
  }

  private drop(match: (call: Call) => boolean, message: string): boolean {
    const index = this.waiting.findIndex(match);
    if (index < 0) return false;
    const [dropped] = this.waiting.splice(index, 1);
    this.clear(dropped);
    dropped.reject(new NotStartedError(message));
    this.report(index);
    return true;
  }

  /** The running task finished or was released, once: the next one starts. */
  private leave(finished: Call): void {
    this.clear(finished);
    if (this.current !== finished) return;
    this.current = undefined;
    while (this.waiting.length > 0 && this.timers.now() >= this.waiting[0].giveUpAt) {
      this.giveUp(this.waiting[0], finished);
    }
    const next = this.waiting.shift();
    if (!next) return;
    this.clear(next);
    this.onQueued(next.requestId, 0);
    // Started first, so the tasks still waiting hear it as the one they wait behind.
    next.start();
    this.report(0);
  }

  /** Tells each task from `from` on its new position. */
  private report(from: number): void {
    if (!this.current) return;
    const { requestId, type, relayJob } = this.current;
    this.waiting.slice(from).forEach((call, i) => {
      this.onQueued(call.requestId, from + i + 1, { requestId, type, relayJob });
    });
  }
}

/**
 * The tasks the queue released while still running, and what each must undo at that moment. A
 * released task's late finish then skips its closing undo commit and reports its change record
 * as unreliable: the next job's edits are mixed in.
 */
export class ReleasedJobs {
  private readonly released = new Set<string>();
  private readonly hooks = new Map<string, Set<() => void>>();

  /** Runs `fn` if `requestId` is released. Returns the function that cancels it. */
  atRelease(requestId: string, fn: () => void): () => void {
    const hooks = this.hooks.get(requestId) ?? new Set();
    this.hooks.set(requestId, hooks.add(fn));
    return () => void hooks.delete(fn);
  }

  release(requestId: string): void {
    const hooks = this.hooks.get(requestId) ?? [];
    this.hooks.delete(requestId);
    this.released.add(requestId);
    for (const fn of hooks) {
      try {
        fn();
      } catch {
        // Cleanup is best effort: the queue moves on regardless.
      }
    }
  }

  isReleased(requestId: string): boolean {
    return this.released.has(requestId);
  }

  /** The other released tasks still running: asked when a task starts, all that can overlap it. */
  othersRunning(requestId: string): string[] {
    return [...this.released].filter((id) => id !== requestId);
  }

  /** The task's answer is out: nothing about it needs remembering. */
  forget(requestId: string): void {
    this.released.delete(requestId);
    this.hooks.delete(requestId);
  }
}
