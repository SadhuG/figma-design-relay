/**
 * What an editing job created and removed (R-JOB-06). Figma delivers no change events for a
 * plugin's own edits, so the record diffs the node ids of each touched page before and after.
 */
import { isRecord } from "./util";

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
  /** An earlier job the queue released still ran beside this one: some ids may be that job's. */
  unreliable?: true;
  overlapped?: true;
  /** Some page was not compared from the start: a listed id may be a layer moved in or away. */
  mayIncludeMoved?: true;
  /** Likewise: layers may be missing from the lists, also when they are empty. */
  mayBeIncomplete?: true;
  /** Absent when nothing was created, removed, skipped or missed and the snapshots were quick. */
  note?: string;
}

/** What a job released from the queue while still running reports instead of ids. */
export type UnreliableChanges = { unreliable: true; overlapped?: true; note: string };

/** Said of a job that ran while `released`, earlier jobs the queue moved on from, still ran. */
export const overlapNote = (released: readonly string[]): string =>
  `An earlier job the queue had released was still running beside this one (${released.join(", ")}): some of these layers may be its, and its edits may share this job's undo step, so inspect the file before undoing. Relaunch the plugin to end a script that never finishes.`;

export const RELEASED_NOTE =
  "This job was released from the queue while still running; its changes can't be told apart from the next job's.";

/** The same on a failure's one line of changes; the full note is in its record. */
const OVERLAP_ERROR_NOTE =
  "Unreliable: an earlier job the queue had released was still running and may have edited the file too; inspect the file before undoing or re-running.";

const MOVED_NOTE =
  "Not every page was compared from the start, so a created id may be an existing layer moved in from another page, and a removed id one moved away: check a layer (get_node) before deleting or remaking it.";

const INCOMPLETE_NOTE =
  "Layers may be missing from these lists: not every page was compared from the start. If the job touched another page, inspect it.";

const BASE_NOTE =
  "Figma doesn't report which existing layers a plugin changed; only created and removed layers are listed. Edits by other people during the job may be included. Only the start page, the pages made current during the job and the page of an import's parent are compared; layers made on any other page are not listed.";

interface SkippedPage {
  pageId: string;
  reason: "too-large" | "unreadable";
}

interface DiffOptions {
  limit?: number;
  skipped?: SkippedPage[];
  elapsedMs?: number;
  /** Extra sentences for the note. */
  notes?: string[];
  /** Some page was not compared from the start: ids may be missing, or be moved layers. */
  uncompared?: boolean;
}

/** Compares the node ids of every page present in both maps. */
export const diffSnapshots = (
  before: Map<string, Set<string>>,
  after: Map<string, Set<string>>,
  { limit = CHANGE_ID_LIMIT, skipped = [], elapsedMs = 0, notes = [], uncompared }: DiffOptions = {}
): ChangeRecord => {
  // The pages count as one scope, so a layer moved between two of them is neither made nor removed.
  const pages = [...before.keys()].filter((pageId) => after.has(pageId));
  const idsOf = (ids: Map<string, Set<string>>) =>
    new Set(pages.flatMap((pageId) => [...ids.get(pageId)!]));
  const [was, now] = [idsOf(before), idsOf(after)];
  const created = [...now].filter((id) => !was.has(id));
  const removed = [...was].filter((id) => !now.has(id));
  const changed = created.length + removed.length > 0;
  const extra = [
    ...(uncompared ? [...(changed ? [MOVED_NOTE] : []), INCOMPLETE_NOTE] : []),
    ...notes,
    ...skipped.map(({ pageId, reason }) =>
      reason === "too-large"
        ? `Page ${pageId} has more than ${PAGE_NODE_LIMIT.toLocaleString("en-US")} nodes and was skipped.`
        : `Page ${pageId} could not be read and was skipped.`
    ),
    ...(elapsedMs > SLOW_SNAPSHOT_MS
      ? [`Taking the two snapshots took ${(elapsedMs / 1000).toFixed(1)} s.`]
      : []),
  ];
  return {
    created: created.slice(0, limit),
    changed: [],
    removed: removed.slice(0, limit),
    counts: { created: created.length, changed: null, removed: removed.length },
    truncated: created.length > limit || removed.length > limit,
    ...(uncompared && changed ? { mayIncludeMoved: true } : {}),
    ...(uncompared ? { mayBeIncomplete: true } : {}),
    ...(changed || extra.length > 0 ? { note: [BASE_NOTE, ...extra].join(" ") } : {}),
  };
};

/** Depth first, stopping at the first node over the limit: no full walk of an oversized page. */
const walkIds = (page: PageNode): Set<string> | null => {
  const ids = new Set<string>();
  const stack: SceneNode[] = [...page.children].reverse();
  for (let node = stack.pop(); node; node = stack.pop()) {
    ids.add(node.id);
    if (ids.size > PAGE_NODE_LIMIT) return null;
    // Read once: Figma builds the list on every read.
    const { children } = node as Partial<FrameNode>;
    if (children) for (const child of [...children].reverse()) stack.push(child);
  }
  return ids;
};

/**
 * The node ids of a page, or null past the node limit. `host` is `figma`: a script that turned on
 * its `skipInvisibleInstanceChildren` would seem to have removed the hidden layers inside
 * instances, so the walk turns it off meanwhile.
 */
export const snapshotPage = async (
  page: PageNode,
  host?: { skipInvisibleInstanceChildren?: boolean }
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

export interface TrackerDeps {
  /** The node ids of a page, or null when it is too large to snapshot. May throw. */
  snapshot: (page: PageNode) => Promise<Set<string> | null>;
  now?: () => number;
  /** The ids of all the file's pages now. May throw: then some page counts as not compared. */
  pageIds?: () => readonly string[];
}

/** A page the job reached, with its first snapshot once `ready`: null when it was not taken. */
interface Reached {
  page: PageNode;
  ids: Set<string> | null;
  ready?: Promise<void>;
}

/** Takes the before and after snapshots of every page a job touches. */
export class ChangeTracker {
  private readonly pages = new Map<string, Reached>();
  private readonly skipped: SkippedPage[] = [];
  private readonly notes: string[] = [];
  /** Every page the file had when the job began or ended; undefined once they can't be read. */
  private allPages: Set<string> | undefined = new Set();
  private firstPages: readonly string[] = [];
  /** The work began: a page first snapshotted from here on may already have lost a layer. */
  private working = false;
  private lateBaseline = false;
  private overlapped = false;
  private elapsedMs = 0;

  constructor(private readonly deps: TrackerDeps) {}

  /**
   * Snapshots the start page; call before the job runs. Resolves once every page reached so far
   * has its first snapshot, those reached while waiting included: what the job adds before that
   * would read as already present. The work begins after.
   */
  async begin(page: PageNode): Promise<void> {
    this.notePages();
    this.firstPages = [...(this.allPages ?? [])];
    void this.baseline(page);
    await this.settled();
    this.working = true;
  }

  private async settled(): Promise<void> {
    for (let known = 0; known < this.pages.size;) {
      known = this.pages.size;
      await Promise.all([...this.pages.values()].map(({ ready }) => ready));
    }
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
    this.addNote(overlapNote(released));
  }

  /**
   * A page the job switched to, snapshotted the first time it is reached. `untouched`: the caller
   * has edited nothing yet. A page made during the job has only new layers, whenever it is reached.
   */
  async visit(page: PageNode, { untouched = false } = {}): Promise<void> {
    if (this.working && !untouched && !this.pages.has(page.id)) {
      if (this.firstPages.length > 0 && !this.firstPages.includes(page.id)) {
        this.pages.set(page.id, { page, ids: new Set() });
      } else {
        this.lateBaseline = true;
      }
    }
    await this.baseline(page);
  }

  /** A page's ids now, or null once it is noted as skipped. */
  private async take(page: PageNode, isLast = false): Promise<Set<string> | null> {
    const now = this.deps.now ?? Date.now;
    const started = now();
    let reason: SkippedPage["reason"] = "too-large";
    let ids: Set<string> | null = null;
    try {
      ids = await this.deps.snapshot(page);
    } catch {
      reason = "unreadable";
      // The layers of a page deleted during the job count as removed.
      if (isLast && page.removed) ids = new Set();
    }
    this.elapsedMs += now() - started;
    if (!ids) this.skipped.push({ pageId: page.id, reason });
    return ids;
  }

  /** Once per page: a later visit gets the same promise, and so waits for it too. */
  private baseline(page: PageNode): Promise<void> | undefined {
    const known = this.pages.get(page.id);
    if (known) return known.ready;
    const entry: Reached = { page, ids: null };
    entry.ready = this.take(page).then((ids) => void (entry.ids = ids));
    this.pages.set(page.id, entry);
    return entry.ready;
  }

  /** Snapshots every touched page again and diffs against the first snapshots. */
  async finish(): Promise<ChangeRecord> {
    await this.settled();
    const before = new Map<string, Set<string>>();
    const after = new Map<string, Set<string>>();
    for (const [id, { page, ids: first }] of this.pages) {
      const last = first && (await this.take(page, true));
      if (first && last) {
        before.set(id, first);
        after.set(id, last);
      }
    }
    this.notePages();
    const { skipped, elapsedMs, notes } = this;
    const missed = !this.allPages || [...this.allPages].some((id) => !after.has(id));
    const uncompared = this.lateBaseline || skipped.length > 0 || missed;
    const record = diffSnapshots(before, after, { uncompared, skipped, elapsedMs, notes });
    return this.overlapped ? { ...record, unreliable: true, overlapped: true } : record;
  }
}

/**
 * Adds every page made current while the job runs, including switches outside the script's
 * guard (by hand, or the panel's "show nodes"). Returns the function that stops listening.
 */
export const followPageSwitches = (
  source: Pick<PluginAPI, "currentPage" | "on" | "off">,
  tracker: ChangeTracker
): (() => void) => {
  const onSwitch = () => void tracker.visit(source.currentPage);
  source.on("currentpagechange", onSwitch);
  return () => source.off("currentpagechange", onSwitch);
};

interface ResponseLike {
  data?: unknown;
  error?: string;
  /** A failure's change record; the relay keeps it on the job for get_job. */
  changes?: ChangeRecord | UnreliableChanges;
}

/** On a success's `data.changes`, for object data only, or beside a failure and in its text. */
const attach = <T extends ResponseLike>(
  response: T,
  changes: ChangeRecord | UnreliableChanges,
  errorLines: string
): T => {
  const { error, data } = response;
  if (error !== undefined) return { ...response, error: error + errorLines, changes };
  if (!isRecord(data) || Array.isArray(data)) return response;
  return { ...response, data: { ...data, changes } };
};

/**
 * Marks a released job's changes as unreliable: a note, and no ids. With `overlapped`, the
 * released jobs it ran beside instead: a job with no record to give.
 */
export const attachUnreliable = <T extends ResponseLike>(
  response: T,
  overlapped: readonly string[] = []
): T =>
  overlapped.length > 0
    ? attach(
        response,
        { unreliable: true, overlapped: true, note: overlapNote(overlapped) },
        `\n${OVERLAP_ERROR_NOTE}`
      )
    : attach(response, { unreliable: true, note: RELEASED_NOTE }, `\n${RELEASED_NOTE}`);

/**
 * Adds the record to a response. A failure's text gains the counts, the first ids and what makes
 * them doubtful. A relay that keeps no jobs has no get_job to name.
 */
export const attachChanges = <T extends ResponseLike>(
  response: T,
  record: ChangeRecord,
  relayKeepsJob = true
): T => {
  const { created, removed } = record.counts;
  const ids = [...record.created, ...record.removed].slice(0, ERROR_ID_LIMIT).join(", ");
  const list = ids ? ` (ids: ${ids})${relayKeepsJob ? " (full list: get_job)" : ""}` : "";
  const line = `\nChanges: created ${created}, removed ${removed}${list}`;
  const moved = record.mayIncludeMoved ? `. ${MOVED_NOTE}` : "";
  const missing = record.mayBeIncomplete ? `. ${INCOMPLETE_NOTE}` : "";
  const doubt = record.overlapped ? `\n${OVERLAP_ERROR_NOTE}` : "";
  return attach(response, record, (ids || missing ? line + moved + missing : "") + doubt);
};
