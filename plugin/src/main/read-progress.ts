// Progress for long layer-tree reads, shown in the panel as Board 10's
// "05 Syncing layers". The serializer calls the reporter once per node; the
// total comes from a cheap synchronous walk that mirrors what it will visit.

export type Countable = { visible?: boolean; children?: readonly Countable[] };

/**
 * How many nodes `serializeNode` will visit for these roots: each root, then visible children
 * only, and no children below a node at `maxDepth`. With a `ceiling` the walk stops once it has
 * counted that many, so a huge page is not walked in full only to size a progress bar.
 */
export function countNodes(
  roots: readonly Countable[],
  maxDepth?: number,
  ceiling?: number
): number {
  let count = 0;
  const full = () => ceiling !== undefined && count >= ceiling;
  const visit = (node: Countable, depth: number): void => {
    count++;
    if (node.children && (maxDepth === undefined || depth < maxDepth)) {
      for (const child of node.children) {
        if (full()) return;
        if (child.visible !== false) visit(child, depth + 1);
      }
    }
  };
  for (const root of roots) {
    if (full()) break;
    visit(root, 0);
  }
  return count;
}

/** The panel needs no more than five updates a second. */
export const PROGRESS_INTERVAL_MS = 200;

/** The fewest steps let through between pauses, so a slow walk still moves. */
export const MIN_BATCH = 50;

/**
 * A pause that takes longer than this means Figma's tab is throttled (in the background, timers
 * can fire about once a minute). The reporter then stops pausing for the rest of the walk, which
 * finishes at full speed with no more progress posts.
 */
export const SLOW_PAUSE_MS = 1000;

/**
 * Returns a tick to call at each serializer checkpoint (a step). A step counts as done once it is
 * let through. Every interval the reporter posts the percent done (when that changed, and never
 * more than once per interval) and opens a pause: ticks then return a promise the step must await
 * before doing its work, which lets the main thread yield so Figma can deliver the message. A walk
 * of resolved promises never yields by itself, and its messages would otherwise all arrive with
 * the response.
 *
 * Steps parked on a pause resume together, before any of them has done its work, so a clock
 * can't tell when to stop them. Instead each pause lets through a batch: as many steps as the
 * last cycle got through per interval (at least MIN_BATCH). A cycle ends when the pause's timer
 * fires, which happens only once the batch's work is done.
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

  const mustPause = () =>
    total > 0 && !throttled && (budget <= 0 || now() - cycleStart >= PROGRESS_INTERVAL_MS);
  const checkpoint = () => {
    const percent = Math.min(100, Math.floor((done / total) * 100));
    const at = now();
    if (percent !== lastPercent && at - lastPostAt >= PROGRESS_INTERVAL_MS) {
      lastPercent = percent;
      lastPostAt = at;
      post(percent);
    }
    let end = () => {};
    pause = new Promise<void>((resolve) => (end = resolve));
    const pausedAt = now();
    wait(() => {
      const at = now();
      // The pause's own delay is not work: the budget is based on the time before it opened.
      const took = Math.max(1, pausedAt - cycleStart);
      if (at - pausedAt > SLOW_PAUSE_MS) throttled = true;
      budget = Math.max(MIN_BATCH, Math.floor((admitted * PROGRESS_INTERVAL_MS) / took));
      cycleStart = at;
      admitted = 0;
      pause = null;
      end();
    });
  };
  const admit = () => {
    done++;
    admitted++;
    budget--;
  };
  const waitTurn = async () => {
    while (pause) {
      await pause;
      if (!pause && mustPause()) checkpoint();
    }
    admit();
  };

  return () => {
    if (!pause && mustPause()) checkpoint();
    if (pause) return waitTurn();
    admit();
    return undefined;
  };
}

/** What a script's `relay.progress` sends: the numbers it gave, plus a percent when it knows the total. */
export interface ScriptProgress {
  done?: number;
  total?: number;
  percent?: number;
  note?: string;
}

/**
 * The function behind a script's `relay.progress(done, total?, note?)`. It posts at most once per
 * PROGRESS_INTERVAL_MS and always keeps the latest value: a call inside the interval is held and
 * posted when the interval ends. A final value may be lost if the script ends first. A call whose
 * `done` is not finite is ignored, as is a `total` that is not.
 */
export function scriptProgress(
  post: (progress: ScriptProgress) => void,
  now: () => number = Date.now,
  schedule: (fn: () => void, ms: number) => void = (fn, ms) => void setTimeout(fn, ms)
): (done: unknown, total?: unknown, note?: unknown) => void {
  let lastPostAt = -Infinity;
  let held: ScriptProgress | null = null;
  let timerSet = false;
  const flush = () => {
    if (!held) return;
    const out = held;
    held = null;
    lastPostAt = now();
    post(out);
  };
  // A timer can fire late (Figma was busy in the script) after an immediate post: re-check
  // the spacing, and wait out the rest of the interval rather than post too soon.
  const onTimer = () => {
    timerSet = false;
    if (!held) return;
    const wait = lastPostAt + PROGRESS_INTERVAL_MS - now();
    if (wait > 0) {
      timerSet = true;
      schedule(onTimer, wait);
      return;
    }
    flush();
  };
  return (done, total, note) => {
    if (typeof done !== "number" || !Number.isFinite(done)) return;
    const progress: ScriptProgress = { done };
    if (typeof total === "number" && Number.isFinite(total)) progress.total = total;
    if (progress.total !== undefined && progress.total > 0) {
      progress.percent = Math.max(0, Math.min(100, Math.floor((done / progress.total) * 100)));
    }
    if (typeof note === "string") progress.note = note.slice(0, 200);
    held = progress;
    const wait = lastPostAt + PROGRESS_INTERVAL_MS - now();
    if (wait <= 0) flush();
    else if (!timerSet) {
      timerSet = true;
      schedule(onTimer, wait);
    }
  };
}
