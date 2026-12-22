/**
 * What an editing job created and removed (R-JOB-06).
 *
 * Figma delivers no `nodechange` or `documentchange` events for a plugin's own edits, so the
 * record diffs node ids: one snapshot of each touched page before the job and one after. Ids
 * only, no properties, so "changed" layers cannot be listed.
 */

export const CHANGE_ID_LIMIT = 2000;
/** A page with more nodes than this is skipped: its snapshot would cost too much. */
export const PAGE_NODE_LIMIT = 50_000;
/** Together, the two snapshots take longer than this and the note says how long. */
const SLOW_SNAPSHOT_MS = 2000;
/** Ids shown in a failure's error text. */
const ERROR_ID_LIMIT = 20;

export interface ChangeRecord {
  created: string[];
  changed: string[];
  removed: string[];
  counts: { created: number; changed: number | null; removed: number };
  truncated: boolean;
  /**
   * An earlier job the queue released was still running beside this one: some of the ids may be
   * that job's, and its edits share this job's undo step.
   */
  unreliable?: true;
  overlapped?: true;
  /**
   * Ids are listed while some page of the file was not compared, or only from part-way through
   * the job. A moved layer keeps its id, so `created` may hold an existing layer moved in from
   * such a page, and `removed` one moved away.
   */
  mayIncludeMoved?: true;
  /**
   * The lists may lack layers, also when they are empty: some page was not compared, or only
   * from part-way through the job. A script can edit a page without making it current, and
   * nothing tells the plugin that it did.
   */
  mayBeIncomplete?: true;
  /** Absent when nothing was created, removed, skipped or missed and the snapshots were quick. */
  note?: string;
}

/** What a job released from the queue while still running reports instead of ids. */
export interface UnreliableChanges {
  unreliable: true;
  /** It was not released itself, but ran beside a job that was. */
  overlapped?: true;
  note: string;
}

/** Said of a job that ran while `released`, earlier jobs the queue moved on from, still ran. */
export const overlapNote = (released: readonly string[]): string =>
  `An earlier job the queue had released was still running beside this one (${released.join(", ")}): ` +
  "some of these layers may be its, and its edits may share this job's undo step, so inspect " +
  "the file before undoing. Relaunch the plugin to end a script that never finishes.";

export const RELEASED_NOTE =
  "This job was released from the queue while still running; its changes can't be told apart from the next job's.";

/** The same on a failure's one line of changes; the full note is in its record. */
const OVERLAP_ERROR_NOTE =
  "Unreliable: an earlier job the queue had released was still running and may have edited the " +
  "file too; inspect the file before undoing or re-running.";

/** Why an id in a record is not proof a layer was made or deleted (see `mayIncludeMoved`). */
const MOVED_NOTE =
  "Not every page was compared from the start, so a created id may be an existing layer moved in from another " +
  "page, and a removed id one moved away: check a layer (get_node) before deleting or remaking it.";

/** Why a record's lists may lack layers (see `mayBeIncomplete`). */
const INCOMPLETE_NOTE =
  "Layers may be missing from these lists: not every page was compared from the start. If the job " +
  "touched another page, inspect it.";

export interface SkippedPage {
  pageId: string;
  reason: "too-large" | "unreadable";
}

export interface DiffOptions {
  limit?: number;
  skipped?: SkippedPage[];
  elapsedMs?: number;
  /** Extra sentences for the note (a page-following failure, say). */
  notes?: string[];
  /** Some page was not compared from the start: ids may be missing, or be moved layers. */
  uncompared?: boolean;
}

const BASE_NOTE =
  "Figma doesn't report which existing layers a plugin changed; only created and removed " +
  "layers are listed. Edits by other people during the job may be included. Only the start " +
  "page, the pages made current during the job and the page of an import's parent are " +
  "compared; layers made on any other page are not listed.";

const buildNote = (opts: DiffOptions, moved: boolean): string => {
  const parts = [BASE_NOTE];
  if (moved) parts.push(MOVED_NOTE);
  if (opts.uncompared) parts.push(INCOMPLETE_NOTE);
  parts.push(...(opts.notes ?? []));
  for (const skip of opts.skipped ?? []) {
    parts.push(
      skip.reason === "too-large"
        ? `Page ${skip.pageId} has more than ${PAGE_NODE_LIMIT.toLocaleString("en-US")} nodes and was skipped.`
        : `Page ${skip.pageId} could not be read and was skipped.`
    );
  }
  if (opts.elapsedMs !== undefined && opts.elapsedMs > SLOW_SNAPSHOT_MS) {
    parts.push(`Taking the two snapshots took ${(opts.elapsedMs / 1000).toFixed(1)} s.`);
  }
  return parts.join(" ");
};

/** Compares the node ids of every page present in both maps. */
export const diffSnapshots = (
  before: Map<string, Set<string>>,
  after: Map<string, Set<string>>,
  opts: DiffOptions = {}
): ChangeRecord => {
  const limit = opts.limit ?? CHANGE_ID_LIMIT;
  const created: string[] = [];
  const removed: string[] = [];
  let createdCount = 0;
  let removedCount = 0;
  const push = (list: string[], id: string): void => {
    if (list.length < limit) list.push(id);
  };
  // Compared as one scope: the ids of every page snapshotted both before and after, together.
  // A layer moved from one of those pages to another is in both unions, so it is neither
  // created nor removed; one moved to a page outside that scope still reads as removed, and one
  // moved in from there as created (mayIncludeMoved).
  const wasAll = new Set<string>();
  const nowAll = new Set<string>();
  for (const [pageId, was] of before) {
    const now = after.get(pageId);
    if (!now) continue;
    for (const id of was) wasAll.add(id);
    for (const id of now) nowAll.add(id);
  }
  for (const id of nowAll) {
    if (wasAll.has(id)) continue;
    createdCount += 1;
    push(created, id);
  }
  for (const id of wasAll) {
    if (nowAll.has(id)) continue;
    removedCount += 1;
    push(removed, id);
  }
  // Nothing to explain when nothing changed, nothing was skipped and the snapshots were quick.
  const quiet =
    createdCount === 0 &&
    removedCount === 0 &&
    !opts.uncompared &&
    (opts.skipped ?? []).length === 0 &&
    (opts.notes ?? []).length === 0 &&
    (opts.elapsedMs ?? 0) <= SLOW_SNAPSHOT_MS;
  const moved = opts.uncompared === true && createdCount + removedCount > 0;
  return {
    created,
    changed: [],
    removed,
    counts: { created: createdCount, changed: null, removed: removedCount },
    truncated: createdCount > created.length || removedCount > removed.length,
    ...(moved ? { mayIncludeMoved: true as const } : {}),
    ...(opts.uncompared ? { mayBeIncomplete: true as const } : {}),
    ...(quiet ? {} : { note: buildNote(opts, moved) }),
  };
};

/** The part of a page the tracker needs. */
export interface SnapshotPage {
  id: string;
}

/** A node `snapshotPage` can walk: an id, and children when it has any. */
export interface WalkNode {
  id: string;
  children?: ReadonlyArray<WalkNode>;
}

/** The part of a PageNode `snapshotPage` reads. */
export interface FindablePage extends SnapshotPage {
  loadAsync(): Promise<void>;
  children: ReadonlyArray<WalkNode>;
}

/**
 * The node ids of a page, or null past the node limit. A depth-first walk of `children` that
 * stops at the first node over the limit, so an oversized page never pays for a full walk.
 *
 * `host` is `figma`: with its `skipInvisibleInstanceChildren` on, `children` leaves out hidden
 * layers inside instances. A script that turned it on would seem to have removed them, so the walk
 * turns it off and puts it back before anything else runs.
 */
export const snapshotPage = async (
  page: FindablePage,
  host?: { skipInvisibleInstanceChildren: boolean }
): Promise<Set<string> | null> => {
  await page.loadAsync();
  if (!host?.skipInvisibleInstanceChildren) return walkIds(page);
  host.skipInvisibleInstanceChildren = false;
  try {
    return walkIds(page);
  } finally {
    host.skipInvisibleInstanceChildren = true;
  }
};

const walkIds = (page: FindablePage): Set<string> | null => {
  const ids = new Set<string>();
  const stack: WalkNode[] = [...page.children].reverse();
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    ids.add(node.id);
    if (ids.size > PAGE_NODE_LIMIT) return null;
    const kids = node.children;
    if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }
  return ids;
};

export interface TrackerDeps {
  /** The node ids of a page, or null when it is too large to snapshot. May throw. */
  snapshot: (page: SnapshotPage) => Promise<Set<string> | null>;
  now?: () => number;
  /** True for a page deleted during the job: its layers then count as removed. */
  isRemoved?: (page: SnapshotPage) => boolean;
  /** The ids of all the file's pages now. May throw: then some page counts as not compared. */
  pageIds?: () => readonly string[];
}

/** Takes the before and after snapshots of every page a job touches. */
export class ChangeTracker {
  private readonly pages = new Map<string, SnapshotPage>();
  private readonly before = new Map<string, Set<string>>();
  private readonly skipped: SkippedPage[] = [];
  /** Each page's first snapshot, taken or in progress. */
  private readonly baselines = new Map<string, Promise<void>>();
  /** First snapshots still being taken: `finish` waits for them. */
  private readonly visiting = new Set<Promise<void>>();
  private readonly notes: string[] = [];
  /** Every page the file had when the job began or ended; undefined once they can't be read. */
  private allPages: Set<string> | undefined = new Set();
  /** The pages it had when the job began. */
  private readonly firstPages = new Set<string>();
  /** The work began: a page first snapshotted from here on may already have lost a layer. */
  private working = false;
  /** Some page the file began with (or may have) was first snapshotted after the work began. */
  private lateBaseline = false;
  private overlapped = false;
  private elapsed = 0;
  private readonly now: () => number;

  constructor(private readonly deps: TrackerDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Snapshots the start page; call before the job runs. */
  begin(page: SnapshotPage): Promise<void> {
    this.notePages();
    for (const id of this.allPages ?? []) this.firstPages.add(id);
    return this.add(page);
  }

  /** Remembers the file's pages: a layer can have come from, or gone to, any of them. */
  private notePages(): void {
    try {
      for (const id of this.deps.pageIds?.() ?? []) this.allPages?.add(id);
    } catch {
      this.allPages = undefined;
    }
  }

  /** Adds a sentence to the record's note. */
  addNote(note: string): void {
    this.notes.push(note);
  }

  /** The released jobs still running as this one starts: its record can't be told from theirs. */
  markOverlapped(released: readonly string[]): void {
    if (released.length === 0) return;
    this.overlapped = true;
    this.notes.push(overlapNote(released));
  }

  /**
   * A page the job switched to: snapshotted the first time it is reached. `untouched`: the
   * caller has edited nothing yet (an import finding its parent's page), so that snapshot shows
   * the page as the job found it. A page the file did not have when the job began was made
   * during it, so all its layers are new, those added before this visit included.
   */
  visit(page: SnapshotPage, { untouched = false } = {}): Promise<void> {
    if (this.working && !untouched && !this.baselines.has(page.id)) {
      if (this.firstPages.size > 0 && !this.firstPages.has(page.id)) {
        this.pages.set(page.id, page);
        this.before.set(page.id, new Set());
        this.baselines.set(page.id, Promise.resolve());
      } else {
        this.lateBaseline = true;
      }
    }
    const visit = this.add(page);
    this.visiting.add(visit);
    void visit.finally(() => this.visiting.delete(visit));
    return visit;
  }

  private async take(page: SnapshotPage): Promise<Set<string> | null | "failed"> {
    const started = this.now();
    try {
      return await this.deps.snapshot(page);
    } catch {
      return "failed";
    } finally {
      this.elapsed += this.now() - started;
    }
  }

  /**
   * A page's first snapshot, once per page: a later visit gets the same promise, so the guard's
   * switch to a page a manual switch already reached waits for its baseline rather than run on.
   */
  private add(page: SnapshotPage): Promise<void> {
    const known = this.baselines.get(page.id);
    if (known) return known;
    const baseline = this.addFirst(page);
    this.baselines.set(page.id, baseline);
    return baseline;
  }

  private async addFirst(page: SnapshotPage): Promise<void> {
    this.pages.set(page.id, page);
    const ids = await this.take(page);
    if (ids === null || ids === "failed") {
      this.skipped.push({ pageId: page.id, reason: ids === null ? "too-large" : "unreadable" });
      return;
    }
    this.before.set(page.id, ids);
  }

  /**
   * Resolves once every page reached so far has its first snapshot, including pages reached
   * while waiting: the job must not start before a page made current meanwhile has its
   * baseline, or what it adds there reads as already present. The work begins after this.
   */
  async ready(): Promise<void> {
    while (this.visiting.size > 0) await Promise.all(this.visiting);
    this.working = true;
  }

  /** Snapshots every touched page again and diffs against the first snapshots. */
  async finish(): Promise<ChangeRecord> {
    await Promise.all(this.visiting);
    const after = new Map<string, Set<string>>();
    for (const [id, page] of this.pages) {
      if (!this.before.has(id)) continue;
      let ids = await this.take(page);
      if (ids === "failed" && this.deps.isRemoved?.(page)) ids = new Set();
      if (ids === null || ids === "failed") {
        this.skipped.push({ pageId: id, reason: ids === null ? "too-large" : "unreadable" });
        this.before.delete(id);
        continue;
      }
      after.set(id, ids);
    }
    this.notePages();
    const record = diffSnapshots(this.before, after, {
      uncompared:
        this.lateBaseline ||
        this.skipped.length > 0 ||
        !this.allPages ||
        [...this.allPages].some((id) => !after.has(id)),
      skipped: this.skipped,
      elapsedMs: this.elapsed,
      notes: this.notes,
    });
    return this.overlapped ? { ...record, unreliable: true, overlapped: true } : record;
  }
}

/** The part of `figma` that reports page switches. */
export interface PageSwitchSource {
  readonly currentPage: SnapshotPage;
  on(type: "currentpagechange", callback: () => void): void;
  off(type: "currentpagechange", callback: () => void): void;
}

/**
 * Adds every page made current while the job runs, including switches outside the script's
 * guard (by hand, or the panel's "show nodes"). Returns the function that stops listening.
 */
export const followPageSwitches = (
  source: PageSwitchSource,
  tracker: ChangeTracker
): (() => void) => {
  const onSwitch = (): void => {
    void tracker.visit(source.currentPage);
  };
  source.on("currentpagechange", onSwitch);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    source.off("currentpagechange", onSwitch);
  };
};

interface ResponseLike {
  data?: unknown;
  error?: string;
  /** A failure's change record; the relay keeps it on the job for get_job. */
  changes?: ChangeRecord | UnreliableChanges;
}

/**
 * Marks a released job's changes as unreliable: no ids, on a success's `data.changes` (object
 * data only) or a failure's `changes`, and no `Changes:` line in the error text. With
 * `overlapped`, the released jobs it ran beside instead: a job with no record to give.
 */
export const attachUnreliable = <T extends ResponseLike>(
  response: T,
  overlapped: readonly string[] = []
): T => {
  const changes: UnreliableChanges =
    overlapped.length > 0
      ? { unreliable: true, overlapped: true, note: overlapNote(overlapped) }
      : { unreliable: true, note: RELEASED_NOTE };
  if (response.error !== undefined) {
    // The caller of a failed job sees only its text, so the doubt goes there too.
    const doubt = overlapped.length > 0 ? OVERLAP_ERROR_NOTE : RELEASED_NOTE;
    return { ...response, error: `${response.error}\n${doubt}`, changes };
  }
  const { data } = response;
  if (typeof data === "object" && data !== null && !Array.isArray(data)) {
    return { ...response, data: { ...(data as Record<string, unknown>), changes } };
  }
  return response;
};

/**
 * Adds the record to a response. A success gains `data.changes`, but only when `data` is an
 * object (R-X-01). A failure gains the whole record as `changes` (each list capped at
 * CHANGE_ID_LIMIT), plus one line of error text with the counts and the first 20 ids, and on it
 * the doubt that they may be moved layers or lack some (that line comes with no ids too). A record marked unreliable says so there too.
 * A relay that keeps no jobs (`relayKeepsJob` false) has no get_job to name.
 */
export const attachChanges = <T extends ResponseLike>(
  response: T,
  record: ChangeRecord,
  relayKeepsJob = true
): T => {
  if (response.error !== undefined) {
    const withRecord: T = { ...response, changes: record };
    const { created, removed } = record.counts;
    const doubt = record.overlapped ? `\n${OVERLAP_ERROR_NOTE}` : "";
    const missing = record.mayBeIncomplete ? `. ${INCOMPLETE_NOTE}` : "";
    if (created === 0 && removed === 0) {
      if (missing) {
        return {
          ...withRecord,
          error: `${response.error}\nChanges: created 0, removed 0${missing}${doubt}`,
        };
      }
      return { ...withRecord, error: `${response.error}${doubt}` };
    }
    const ids = [...record.created, ...record.removed].slice(0, ERROR_ID_LIMIT).join(", ");
    return {
      ...withRecord,
      error: `${response.error}\nChanges: created ${created}, removed ${removed} (ids: ${ids})${relayKeepsJob ? " (full list: get_job)" : ""}${record.mayIncludeMoved ? `. ${MOVED_NOTE}` : ""}${missing}${doubt}`,
    };
  }
  const { data } = response;
  if (typeof data === "object" && data !== null && !Array.isArray(data)) {
    return { ...response, data: { ...(data as Record<string, unknown>), changes: record } };
  }
  return response;
};
