import { isEditingRequest } from "./undo";

/** What a task removed from the queue rejects with. */
export const CANCELLED_BEFORE_START = "Cancelled before it started. Nothing was changed.";

interface Waiting {
  requestId: string;
  start: () => void;
  reject: (err: Error) => void;
}

/**
 * Runs editing requests one at a time, in arrival order: two scripts interleaving their awaits
 * would tangle each other's writes in one file. Reads run at once. `onQueued` hears each
 * waiting task's position (1 = next) as it joins and as it moves up, and 0 when it starts.
 */
export class EditQueue {
  private busy = false;
  private readonly waiting: Waiting[] = [];

  constructor(private readonly onQueued: (requestId: string, position: number) => void) {}

  get length(): number {
    return this.waiting.length;
  }

  run<T>(requestId: string, type: string, task: () => Promise<T>): Promise<T> {
    if (!isEditingRequest(type)) return Promise.resolve().then(task);
    return new Promise<T>((resolve, reject) => {
      const start = (): void => {
        this.busy = true;
        // `then(task)` turns a synchronous throw into a rejection, so the queue always moves on.
        Promise.resolve()
          .then(task)
          .then(resolve, reject)
          .finally(() => {
            this.busy = false;
            this.next();
          });
      };
      if (!this.busy && this.waiting.length === 0) {
        start();
        return;
      }
      this.waiting.push({ requestId, start, reject });
      this.onQueued(requestId, this.waiting.length);
    });
  }

  /** Drops a waiting task, which then rejects. A running task cannot be removed. */
  remove(requestId: string): boolean {
    const index = this.waiting.findIndex((w) => w.requestId === requestId);
    if (index < 0) return false;
    const [removed] = this.waiting.splice(index, 1);
    removed.reject(new Error(CANCELLED_BEFORE_START));
    this.report(index);
    return true;
  }

  private next(): void {
    const head = this.waiting.shift();
    if (!head) return;
    this.onQueued(head.requestId, 0);
    this.report(0);
    head.start();
  }

  /** Tells each task from `from` on its new position. */
  private report(from: number): void {
    for (let i = from; i < this.waiting.length; i++) {
      this.onQueued(this.waiting[i].requestId, i + 1);
    }
  }
}
