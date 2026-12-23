/** Progress for long layer-tree reads, which the panel shows as "Syncing layers". */
import { compact, isNumber, num, str } from "./util";

export type Countable = { visible?: boolean; children?: readonly Countable[] };

/** How many nodes `serializeNode` will visit; it stops at `ceiling`, being only for a progress bar. */
export function countNodes(
  roots: readonly Countable[],
  maxDepth = Infinity,
  ceiling = Infinity
): number {
  let count = 0;
  const visit = (nodes: readonly Countable[], depth: number): void => {
    for (const node of nodes) {
      if (count >= ceiling) return;
      if (depth > 0 && node.visible === false) continue;
      count++;
      if (node.children && depth < maxDepth) visit(node.children, depth + 1);
    }
  };
  visit(roots, 0);
  return count;
}

/** The panel needs no more than five updates a second. */
export const PROGRESS_INTERVAL_MS = 200;
/** The fewest steps let through between pauses, so a slow walk still moves. */
export const MIN_BATCH = 50;
/** A longer pause means Figma's tab is throttled in the background: the walk stops pausing. */
export const SLOW_PAUSE_MS = 1000;

/**
 * Returns a tick to call at each serializer checkpoint (a step). Every interval the reporter posts
 * the percent done and opens a pause: ticks then return a promise the step must await, so the main
 * thread yields and Figma delivers the message, which a walk of resolved promises never lets it.
 *
 * Steps parked on a pause resume together, before any has done its work, so no clock can stop them:
 * each pause lets through a batch, as many steps as the last cycle managed per interval. A cycle
 * ends when the pause's timer fires, once the batch's work is done.
 */
export function progressReporter(
  total: number,
  post: (percent: number) => void,
  now: () => number,
  wait: (resume: () => void) => void = (resume) => setTimeout(resume, 0)
): () => Promise<void> | undefined {
  let done = 0;
  let lastPercent = -1;
  let cycleStart = now();
  /** Posts keep their own clock: a pause can open early, when a batch runs out. */
  let lastPostAt = cycleStart;
  let admitted = 0;
  let budget = Infinity;
  let pause: Promise<void> | null = null;
  let throttled = false;

  const openPause = () => {
    const percent = Math.min(100, Math.floor((done / total) * 100));
    const pausedAt = now();
    if (percent !== lastPercent && pausedAt - lastPostAt >= PROGRESS_INTERVAL_MS) {
      lastPercent = percent;
      lastPostAt = pausedAt;
      post(percent);
    }
    let end = () => {};
    pause = new Promise<void>((resolve) => (end = resolve));
    wait(() => {
      // The pause's own delay is not work: the budget is based on the time before it opened.
      const took = Math.max(1, pausedAt - cycleStart);
      cycleStart = now();
      if (cycleStart - pausedAt > SLOW_PAUSE_MS) throttled = true;
      budget = Math.max(MIN_BATCH, Math.floor((admitted * PROGRESS_INTERVAL_MS) / took));
      admitted = 0;
      pause = null;
      end();
    });
  };
  /** The pause to wait for now, opened first when it is due. */
  const due = () => {
    const spent = budget <= 0 || now() - cycleStart >= PROGRESS_INTERVAL_MS;
    if (!pause && total > 0 && !throttled && spent) openPause();
    return pause;
  };
  const admit = () => {
    done++;
    admitted++;
    budget--;
  };
  const waitTurn = async () => {
    do await pause;
    while (due());
    admit();
  };
  return () => (due() ? waitTurn() : void admit());
}

/** What a script's `relay.progress` sends, plus a percent when it knows the total. */
interface ScriptProgress {
  done?: number;
  total?: number;
  percent?: number;
  note?: string;
}

/**
 * The function behind a script's `relay.progress`. It posts at most once per interval and always
 * keeps the latest value: a call inside the interval is held and posted when the interval ends.
 */
export function scriptProgress(
  post: (progress: ScriptProgress) => void,
  now: () => number = Date.now,
  schedule: (fn: () => void, ms: number) => void = (fn, ms) => void setTimeout(fn, ms)
): (done: unknown, total?: unknown, note?: unknown) => void {
  let lastPostAt = -Infinity;
  let held: ScriptProgress | null = null;
  let scheduled = false;
  // A timer can fire late, after an immediate post, so it checks the spacing again.
  const flush = () => {
    if (!held) return;
    const left = lastPostAt + PROGRESS_INTERVAL_MS - now();
    if (left > 0) {
      const late = () => {
        scheduled = false;
        flush();
      };
      if (!scheduled) schedule(late, left);
      scheduled = true;
      return;
    }
    lastPostAt = now();
    post(held);
    held = null;
  };
  return (done, total, note) => {
    if (!isNumber(done)) return;
    const all = num(total);
    const percent =
      all && all > 0 ? Math.max(0, Math.min(100, Math.floor((done / all) * 100))) : undefined;
    held = compact({ done, total: all, percent, note: str(note)?.slice(0, 200) });
    flush();
  };
}
