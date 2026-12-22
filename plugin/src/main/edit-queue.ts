import { publicToolName } from "./jobs";
import { isEditingRequest } from "./undo";

/** The answer code that marks a call the plugin refused before its work began. */
export const NOT_STARTED_CODE = "not-started";

/**
 * A refusal to start a call: it never began its work, so nothing was changed. Its answer carries
 * NOT_STARTED_CODE, which the relay trusts over the words (a script can throw any text).
 */
export class NotStartedError extends Error {}

/** What a task removed from the queue rejects with. */
export const CANCELLED_BEFORE_START = "Cancelled before it started. Nothing was changed.";

/**
 * How long before the relay stops waiting an untracked editing call still in the queue gives up.
 * The relay would otherwise time out, and the call would run later as a duplicate of a retry.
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

/**
 * What a call answers when it left the queue in time but its preparation (the change record's
 * opening snapshot, font loading) used up the rest: its own work never started.
 */
export const PREPARED_TOO_LATE_MESSAGE =
  "Not run: the relay's deadline passed while Figma prepared the call (its snapshot or fonts), so its work never started. Nothing was changed. Check the file, then retry.";

/** What a call dropped from the queue with its relay socket rejects with (nobody hears it). */
export const ORPHANED_MESSAGE =
  "Not run: the relay connection that sent it closed while it waited. Nothing was changed.";

/** The time from which a call with this deadline may no longer start its work. */
export const startDeadline = (deadlineAt: number): number => deadlineAt - QUEUE_GIVE_UP_MARGIN_MS;

/**
 * How long a relay that sends neither `deadlineAt` nor `waitBudgetMs` (0.13 and older) waits:
 * its 180 s request timeout. Counted from receipt, so such a call gives up 170 s after it
 * reached the plugin.
 */
export const LEGACY_WAIT_MS = 180_000;

/**
 * When the relay stops waiting for a call, on this machine's clock: its `deadlineAt` (epoch
 * ms, stamped when it sent the call), else its `waitBudgetMs`, else LEGACY_WAIT_MS, counted
 * from receipt. Receipt is the panel's `panelReceivedAt` when it stamped one (the hop into the
 * sandbox can wait on a busy Figma), else `receivedAt`, the sandbox's own. Without the relay's
 * stamp (0.13 and older) nothing says how long the call took to reach the panel, so those
 * relays get no send-time guarantee: only a bound from the panel's receipt.
 */
export const dispatchDeadline = (
  request: { deadlineAt?: unknown; waitBudgetMs?: unknown; panelReceivedAt?: unknown },
  receivedAt: number
): number => {
  const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  if (finite(request.deadlineAt)) return request.deadlineAt;
  // A stamp from the future can't be a receipt: fall back to the sandbox's.
  const from =
    finite(request.panelReceivedAt) && request.panelReceivedAt <= receivedAt
      ? request.panelReceivedAt
      : receivedAt;
  return from + (finite(request.waitBudgetMs) ? request.waitBudgetMs : LEGACY_WAIT_MS);
};

/** Stands in for a blocker the queue no longer knows (it never should). */
const UNKNOWN_BLOCKER: Blocker = { requestId: "unknown", type: "unknown" };

/**
 * How long a running task whose cancel was requested may keep the queue. Past it, the next task
 * starts: the script's guard already refuses its further figma calls.
 */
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
  /**
   * How long the relay waits for this call. A waiting task still queued
   * QUEUE_GIVE_UP_MARGIN_MS before then is dropped and rejects with `notRunMessage`.
   */
  waitBudgetMs?: number;
  /**
   * When the relay stops waiting, on the queue's clock (see dispatchDeadline). Replaces
   * `waitBudgetMs`. A call not started QUEUE_GIVE_UP_MARGIN_MS before it never starts, even
   * with nothing ahead of it.
   */
  deadlineAt?: number;
  /** The plugin runs the call as a job: a read then keeps its start deadline too. */
  tracked?: boolean;
  /** The request's params: a few tools are a read or a write by their `action`. */
  params?: Record<string, unknown>;
  /**
   * The relay keeps the call as a job too (0.14 and later). It takes the call back if its socket
   * drops, so the call keeps its place in line, and tasks behind it can point to get_job.
   */
  relayJob?: boolean;
}

interface Running extends Blocker {
  /** Set once a cancel was requested: releases the queue if the task hangs. */
  releaseTimer?: unknown;
  /** The queue moved on without it; its late finish must not start another task. */
  released?: boolean;
}

interface Waiting {
  requestId: string;
  type: string;
  start: () => void;
  reject: (err: Error) => void;
  joinedAt: number;
  /** The give-up timer, for a call with a wait budget. */
  giveUp?: unknown;
  /** When that timer is due: a call still waiting then never starts, even if the timer is late. */
  giveUpAt?: number;
  relayJob: boolean;
}

/**
 * Runs editing requests one at a time, in arrival order: two scripts interleaving their awaits
 * would tangle each other's writes in one file. Reads run at once. `onQueued` hears each
 * waiting task's position (1 = next) as it joins and as it moves up, and 0 when it starts;
 * a waiting task also hears which task runs now, the one it waits behind.
 */
export class EditQueue {
  /** The editing task running now. */
  private current: Running | undefined;
  private readonly waiting: Waiting[] = [];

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
    options: RunOptions = {}
  ): Promise<T> {
    if (!isEditingRequest(type, options.params)) {
      // Reads skip the queue. A tracked one (a search over every page) is a job, though: past its
      // start deadline the relay has given up on it, so it never begins.
      const readDeadline =
        options.tracked === true &&
        typeof options.deadlineAt === "number" &&
        Number.isFinite(options.deadlineAt)
          ? startDeadline(options.deadlineAt)
          : undefined;
      if (readDeadline !== undefined && this.timers.now() >= readDeadline) {
        return Promise.reject(new NotStartedError(ARRIVED_LATE_MESSAGE));
      }
      return Promise.resolve().then(task);
    }
    return new Promise<T>((resolve, reject) => {
      const start = (): void => {
        const running: Running = { requestId, type, relayJob: options.relayJob === true };
        this.current = running;
        // `then(task)` turns a synchronous throw into a rejection, so the queue always moves on.
        // The chain ends in a settled promise, so a task that rejects after being released is
        // still handled (by `reject`), never an unhandled rejection.
        Promise.resolve()
          .then(task)
          .then(resolve, reject)
          .finally(() => {
            if (running.releaseTimer !== undefined) this.timers.clear(running.releaseTimer);
            // Released while hung: the queue already moved on.
            if (running.released) return;
            this.current = undefined;
            this.next(running);
          });
      };
      const joinedAt = this.timers.now();
      const budget = options.waitBudgetMs;
      const deadline =
        typeof options.deadlineAt === "number" && Number.isFinite(options.deadlineAt)
          ? options.deadlineAt
          : typeof budget === "number" && Number.isFinite(budget)
            ? joinedAt + budget
            : undefined;
      const giveUpAt = deadline === undefined ? undefined : startDeadline(deadline);
      // Arrived with its deadline (nearly) spent: the relay has given up, or is about to.
      if (giveUpAt !== undefined && joinedAt >= giveUpAt) {
        reject(new NotStartedError(ARRIVED_LATE_MESSAGE));
        return;
      }
      if (!this.current && this.waiting.length === 0) {
        start();
        return;
      }
      const waiting: Waiting = {
        requestId,
        type,
        start,
        reject,
        joinedAt,
        relayJob: options.relayJob === true,
      };
      if (giveUpAt !== undefined) {
        waiting.giveUpAt = giveUpAt;
        waiting.giveUp = this.timers.set(() => this.giveUp(waiting), giveUpAt - joinedAt);
      }
      this.waiting.push(waiting);
      this.onQueued(requestId, this.waiting.length, this.blocker());
    });
  }

  /** Drops a waiting task, which then rejects. A running task cannot be removed. */
  remove(requestId: string): boolean {
    const index = this.waiting.findIndex((w) => w.requestId === requestId);
    if (index < 0) return false;
    this.drop(index, new NotStartedError(CANCELLED_BEFORE_START));
    return true;
  }

  /**
   * The relay socket went away: every waiting call it brought, except those the relay takes back,
   * has already failed for its caller and must never start. The running one is left alone.
   */
  dropOrphans(): void {
    for (let i = this.waiting.length - 1; i >= 0; i--) {
      if (!this.waiting[i].relayJob) this.drop(i, new NotStartedError(ORPHANED_MESSAGE));
    }
  }

  /**
   * A cancel was requested for the running task. If it hasn't finished HUNG_RELEASE_MS later,
   * the next task starts anyway, unless `canRelease` then says no (a script running without
   * the guard could still write anywhere). Anything else (a waiting or unknown id) is ignored.
   */
  cancelRequested(requestId: string, canRelease: () => boolean = () => true): void {
    const running = this.current;
    if (!running || running.requestId !== requestId || running.releaseTimer !== undefined) return;
    running.releaseTimer = this.timers.set(() => {
      if (this.current !== running || !canRelease()) return;
      running.released = true;
      this.current = undefined;
      this.onRelease(running.requestId);
      this.next(running);
    }, HUNG_RELEASE_MS);
  }

  private blocker(): Blocker | undefined {
    const { current } = this;
    return (
      current && {
        requestId: current.requestId,
        type: publicToolName(current.type),
        relayJob: current.relayJob,
      }
    );
  }

  /** A call whose wait budget is nearly spent never starts: the relay is about to give up. */
  private giveUp(waiting: Waiting): void {
    const index = this.waiting.indexOf(waiting);
    if (index < 0) return;
    // A task is always running while others wait; the fallback only keeps the types honest.
    const blocker = this.blocker() ?? UNKNOWN_BLOCKER;
    this.drop(
      index,
      new NotStartedError(notRunMessage(blocker, this.timers.now() - waiting.joinedAt))
    );
  }

  private drop(index: number, err: Error): void {
    const [removed] = this.waiting.splice(index, 1);
    if (removed.giveUp !== undefined) this.timers.clear(removed.giveUp);
    removed.reject(err);
    this.report(index);
  }

  /** Starts the next task once `previous` (finished or released) is out of the way. */
  private next(previous?: Blocker): void {
    let head = this.waiting.shift();
    // A call already past its give-up time (the main thread was busy past its timer) never
    // starts late: the relay has given up on it, or is about to.
    while (head && head.giveUpAt !== undefined && this.timers.now() >= head.giveUpAt) {
      if (head.giveUp !== undefined) this.timers.clear(head.giveUp);
      const waited = this.timers.now() - head.joinedAt;
      head.reject(new NotStartedError(notRunMessage(previous ?? UNKNOWN_BLOCKER, waited)));
      head = this.waiting.shift();
    }
    if (!head) return;
    if (head.giveUp !== undefined) this.timers.clear(head.giveUp);
    this.onQueued(head.requestId, 0);
    // Started first, so the tasks still waiting hear the head as the one they wait behind.
    head.start();
    this.report(0);
  }

  /** Tells each task from `from` on its new position. */
  private report(from: number): void {
    for (let i = from; i < this.waiting.length; i++) {
      this.onQueued(this.waiting[i].requestId, i + 1, this.blocker());
    }
  }
}

/**
 * The tasks the queue released while still running, and what each must undo at that moment
 * (stop following page switches, give up the active tracker). A released task's late finish
 * then skips its closing undo commit and reports its change record as unreliable: the next
 * job's edits are mixed in.
 */
export class ReleasedJobs {
  private readonly released = new Set<string>();
  private readonly hooks = new Map<string, Set<() => void>>();

  /** Runs `fn` if `requestId` is released. Returns the function that cancels it. */
  atRelease(requestId: string, fn: () => void): () => void {
    let set = this.hooks.get(requestId);
    if (!set) {
      set = new Set();
      this.hooks.set(requestId, set);
    }
    set.add(fn);
    return () => {
      this.hooks.get(requestId)?.delete(fn);
    };
  }

  release(requestId: string): void {
    this.released.add(requestId);
    const set = this.hooks.get(requestId);
    this.hooks.delete(requestId);
    for (const fn of set ?? []) {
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

  /**
   * The released tasks other than `requestId` that still run. Asked when a task starts, this is
   * every one that can overlap it: a later release could only be of that task itself.
   */
  othersRunning(requestId: string): string[] {
    return [...this.released].filter((id) => id !== requestId);
  }

  /** The task's answer is out: nothing about it needs remembering. */
  forget(requestId: string): void {
    this.released.delete(requestId);
    this.hooks.delete(requestId);
  }
}
