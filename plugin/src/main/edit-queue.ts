import { isEditingRequest } from "./undo";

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
}

/** What an untracked call that gave up in the queue rejects with. */
export const notRunMessage = (blocker: Blocker, waitedMs: number): string =>
  `Not run: it waited behind job ${blocker.requestId} (${blocker.type}) for ${Math.round(
    waitedMs / 1000
  )} s and never started. Nothing was changed. Retry once that job finishes (get_job).`;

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
  /** The give-up timer, for a call with a wait budget. */
  giveUp?: unknown;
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
    if (!isEditingRequest(type)) return Promise.resolve().then(task);
    return new Promise<T>((resolve, reject) => {
      const start = (): void => {
        const running: Running = { requestId, type };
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
            this.next();
          });
      };
      if (!this.current && this.waiting.length === 0) {
        start();
        return;
      }
      const waiting: Waiting = { requestId, type, start, reject };
      const budget = options.waitBudgetMs;
      if (typeof budget === "number" && Number.isFinite(budget)) {
        const joinedAt = this.timers.now();
        waiting.giveUp = this.timers.set(
          () => this.giveUp(waiting, joinedAt),
          Math.max(0, budget - QUEUE_GIVE_UP_MARGIN_MS)
        );
      }
      this.waiting.push(waiting);
      this.onQueued(requestId, this.waiting.length, this.blocker());
    });
  }

  /** Drops a waiting task, which then rejects. A running task cannot be removed. */
  remove(requestId: string): boolean {
    const index = this.waiting.findIndex((w) => w.requestId === requestId);
    if (index < 0) return false;
    this.drop(index, new Error(CANCELLED_BEFORE_START));
    return true;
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
      this.next();
    }, HUNG_RELEASE_MS);
  }

  private blocker(): Blocker | undefined {
    return this.current && { requestId: this.current.requestId, type: this.current.type };
  }

  /** A call whose wait budget is nearly spent never starts: the relay is about to give up. */
  private giveUp(waiting: Waiting, joinedAt: number): void {
    const index = this.waiting.indexOf(waiting);
    if (index < 0) return;
    // A task is always running while others wait; the fallback only keeps the types honest.
    const blocker = this.blocker() ?? { requestId: "unknown", type: "an editing call" };
    this.drop(index, new Error(notRunMessage(blocker, this.timers.now() - joinedAt)));
  }

  private drop(index: number, err: Error): void {
    const [removed] = this.waiting.splice(index, 1);
    if (removed.giveUp !== undefined) this.timers.clear(removed.giveUp);
    removed.reject(err);
    this.report(index);
  }

  private next(): void {
    const head = this.waiting.shift();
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

  /** The task's answer is out: nothing about it needs remembering. */
  forget(requestId: string): void {
    this.released.delete(requestId);
    this.hooks.delete(requestId);
  }
}
