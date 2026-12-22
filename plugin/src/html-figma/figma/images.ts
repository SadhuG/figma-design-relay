import {
  newRetrySpend,
  retryTransient,
  uploadImage,
  type Deadline,
  type RetryBudget,
} from "../../main/retry";
import { NotStartedError, PREPARED_TOO_LATE_MESSAGE } from "../../main/edit-queue";

/**
 * The most an HTML import may wait, in total, retrying image uploads on Figma's connection
 * blips. Each image could otherwise wait 2 s then 5 s, so twenty failing images would wait
 * longer than the relay's 3-minute timeout while the plugin went on creating layers.
 */
export const HTML_IMPORT_RETRY_BUDGET_MS = 20_000;

/**
 * An HTML import's cutoff, by the wall clock, for starting another Figma step, counting the
 * time spent inside Figma's own calls (parent lookup, createImage, getSizeAsync, fonts), which a
 * retry budget cannot see. The relay stops waiting at 180 s (`REQUEST_TIMEOUT_MS` in
 * `server/src/bridge.ts`) without telling the plugin; the cutoff sits 30 s under it, room that
 * covers a typical Figma call already in flight (about 10 s) and the reply.
 * `server/src/import-deadline.test.ts` keeps the two in step.
 *
 * The clock starts when the plugin receives the request, so the relay's timer has already run
 * for the request's trip from the relay to the plugin. On localhost that takes milliseconds; the
 * 30 s margin covers it as well, alongside a typical in-flight call and the reply's trip back.
 *
 * The invariant: 150 s is the cutoff for STARTING any new Figma step. A synchronous step
 * already in flight (a create with its own setup and append, no await) finishes, so nothing is
 * orphaned on the page. The 30 s margin to `REQUEST_TIMEOUT_MS` covers normal in-flight steps;
 * it cannot bound one, since a synchronous Figma call cannot be interrupted.
 */
export const HTML_IMPORT_DEADLINE_MS = 150_000;

/** One import's shared state for image fills; the caller reads the counts afterwards. */
export interface RetryTally {
  /** Retries spent on every upload, including uploads that never succeeded. */
  imageRetries: number;
  /** IMAGE fills removed because they had no bytes, or their upload failed. */
  imagesDropped?: number;
  /** The relay's image table (ref → base64), taken off the root layer before the walk. */
  relayImages?: Record<string, string>;
  /** Each ref's upload, made once per import: the hash, or undefined if it failed. */
  relayImageHashes?: Map<string, Promise<string | undefined>>;
  /** Figma's reason for the first failed upload, cut short, for the result's notes. */
  firstUploadError?: string;
  /** Uploads that still failed on Figma's connection error after every attempt allowed. */
  failedImages?: number;
  /** The most attempts one of those uploads made. */
  attempts?: number;
  /** The import's shared retry wait, spent across all its layers. */
  budget?: RetryBudget;
  /**
   * True once some retry was skipped because its wait did not fit in what was left of the
   * budget. Not every later retry: a shorter wait may still fit. (A wait that would end past the
   * deadline is skipped too; that is `retrySkippedForTime`.)
   */
  budgetSpent?: boolean;
  /** The import's wall-clock deadline: after it, no upload starts and no node is created. */
  deadline?: Deadline;
  /** True once the deadline passed and the import stopped early: later layers were skipped. */
  stoppedAtDeadline?: boolean;
  /**
   * True when an upload's retry was skipped because its wait would have ended past the
   * deadline. Not a stop: layers after it can still render.
   */
  retrySkippedForTime?: boolean;
  /** How retry waits sleep; real timers unless a test simulates the clock. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The tally for one HTML import: no retries yet, the whole retry budget, and its deadline, never
 * later than `latest` (when a relay that would time the call out must have its answer).
 */
export const newImportTally = (now: () => number = Date.now, latest = Infinity): RetryTally => ({
  imageRetries: 0,
  budget: { remainingMs: HTML_IMPORT_RETRY_BUDGET_MS },
  deadline: { at: Math.min(now() + HTML_IMPORT_DEADLINE_MS, latest), now },
});

/** What the import throws for work it does not start because its deadline has passed. */
export class ImportDeadlineError extends Error {
  constructor() {
    super(
      `Not started: the ${HTML_IMPORT_DEADLINE_MS / 1000} s import deadline has passed (the relay would stop waiting soon after).`
    );
    this.name = "ImportDeadlineError";
  }
}

/** True once the import's deadline has passed; it also marks the import as stopped. */
export function deadlinePassed(tally?: RetryTally): boolean {
  const deadline = tally?.deadline;
  if (!deadline || deadline.now() < deadline.at) return false;
  tally.stoppedAtDeadline = true;
  return true;
}

/**
 * Throws `ImportDeadlineError` once the import's deadline has passed. Called immediately before
 * every canvas change in the import (create, append, property writes), with no await between the
 * check and the changes it guards.
 */
export function checkDeadline(tally?: RetryTally): void {
  if (deadlinePassed(tally)) throw new ImportDeadlineError();
}

/**
 * Races a Figma wait against the import's deadline. When the deadline comes first, this
 * rejects at once with `ImportDeadlineError` and the Figma promise is abandoned: whatever it
 * settles with later is discarded, never used to change the canvas, so the call can answer by
 * the deadline instead of waiting on Figma. Without a deadline, the promise is returned as is.
 * (The deadline is the cutoff for starting any new Figma step; a synchronous step already in
 * flight finishes, so nothing is orphaned. See `HTML_IMPORT_DEADLINE_MS` for the margin.)
 */
export function raceDeadline<T>(promise: Promise<T>, tally?: RetryTally): Promise<T> {
  const deadline = tally?.deadline;
  if (!deadline) return promise;
  // A rejection that arrives after the race is decided is expected, not an unhandled error.
  promise.catch(() => {});
  const remaining = deadline.at - deadline.now();
  if (remaining <= 0) {
    tally.stoppedAtDeadline = true;
    return Promise.reject(new ImportDeadlineError());
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      tally.stoppedAtDeadline = true;
      reject(new ImportDeadlineError());
    }, remaining);
  });
  return Promise.race([promise, expiry]).finally(() => clearTimeout(timer));
}

/** The node an import's parent may be: something that can hold children, possibly a page. */
export interface ImportParent {
  type: string;
  appendChild(child: never): void;
  loadAsync?: () => Promise<void>;
  parent?: unknown;
}

/** The page a node is on, itself when it is one; undefined for a node on no page. */
function owningPage(node: unknown): unknown {
  let current = node as { type?: string; parent?: unknown } | null | undefined;
  while (current && current.type !== "PAGE") current = current.parent as typeof current;
  return current ?? undefined;
}

/**
 * Finds an import's parent under its deadline. The node lookup and, for a page, the page load
 * (`documentAccess: "dynamic-page"` keeps a page's children out of reach until it is loaded)
 * are raced separately, and the load is never started once the deadline has passed: a page that
 * arrives late is not loaded after the import has answered.
 * @param parentId - The parent's node id.
 * @param lookups - Figma's node lookup and the check that a node can hold children. `visitPage`
 *   is given the parent's page before anything is created there: the change record takes the
 *   page's first snapshot then, or the import's layers would go unlisted. It is raced too.
 * @param tally - The import's tally, carrying its deadline.
 * @throws When the parent cannot hold children, or the deadline passed.
 */
export async function findImportParent<P extends ImportParent>(
  parentId: string,
  lookups: {
    getNodeByIdAsync: (id: string) => Promise<unknown>;
    supportsChildren: (node: never) => boolean;
    visitPage?: (page: unknown) => Promise<void> | undefined;
  },
  tally: RetryTally
): Promise<P> {
  // No Figma step starts after the deadline, the lookup included.
  checkDeadline(tally);
  const parent = (await raceDeadline(lookups.getNodeByIdAsync(parentId), tally)) as P | null;
  if (!parent || parent.type === "DOCUMENT" || !lookups.supportsChildren(parent as never)) {
    throw new Error(`Parent does not support children: ${parentId}`);
  }
  if (parent.type === "PAGE" && parent.loadAsync) {
    checkDeadline(tally);
    await raceDeadline(parent.loadAsync(), tally);
  }
  const page = lookups.visitPage && owningPage(parent);
  if (page) {
    checkDeadline(tally);
    await raceDeadline(Promise.resolve(lookups.visitPage!(page)), tally);
  }
  return parent;
}

/**
 * Creates an import's wrapper frame only once its parent is found and the deadline still
 * allows it. The parent lookup can wait on a page loading; it is raced against the deadline
 * started when the request arrived, and if that passes first nothing is created. The wrapper is
 * created, appended and placed together after one deadline check, with no await in between.
 * @param tally - The import's tally, carrying its deadline.
 * @param findParent - Looks up the parent, or resolves undefined when none was given.
 * @param createWrapper - Creates the wrapper (on the current page) and sets it up.
 * @param placeWrapper - Positions the wrapper once it is in its parent.
 * @param mayStart - Asked right before the wrapper is created: false once the relay has (nearly)
 *   given up on the job (its 60-minute cap), however much of the import's own time is left.
 * @throws `NotStartedError` when either deadline passed during the lookup: nothing was created.
 */
export async function placeImportWrapper<W, P extends { appendChild(child: W): void }>(
  tally: RetryTally,
  findParent: () => Promise<P | undefined>,
  createWrapper: () => W,
  placeWrapper?: (wrapper: W) => void,
  mayStart: () => boolean = () => true
): Promise<W> {
  const neverStarted = (): Error =>
    new NotStartedError(
      `import_html_layers never started: its ${HTML_IMPORT_DEADLINE_MS / 1000} s deadline passed while it waited in the queue or its parent was looked up, so nothing was created. Retry, or import into a parent on the current page.`
    );
  let parent: P | undefined;
  try {
    parent = await raceDeadline(findParent(), tally);
  } catch (error) {
    if (error instanceof ImportDeadlineError) throw neverStarted();
    throw error;
  }
  if (deadlinePassed(tally)) throw neverStarted();
  if (!mayStart()) throw new NotStartedError(PREPARED_TOO_LATE_MESSAGE);
  const wrapper = createWrapper();
  parent?.appendChild(wrapper);
  placeWrapper?.(wrapper);
  return wrapper;
}

/**
 * The warning `import_html_layers` returns when some layers did not render: how many, and how
 * many image uploads gave up after Figma's connection blips, with the attempts each made.
 */
export function partialImportWarning(
  failed: number,
  expected: number,
  nodeId: string,
  tally: RetryTally
): string {
  // A wait the budget could not cover was skipped; a later, shorter one may still have fitted.
  const budget = tally.budgetSpent
    ? ` Some retries were skipped because what was left of the import's ` +
      `${HTML_IMPORT_RETRY_BUDGET_MS / 1000} s retry budget could not cover them.`
    : "";
  // `attempts` is the most any one failed upload made; others may have made fewer.
  const failedCount = tally.failedImages ?? 0;
  const attempts =
    failedCount === 1
      ? `${tally.attempts ?? "several"} attempt${tally.attempts === 1 ? "" : "s"}`
      : `up to ${tally.attempts ?? "several"} attempts`;
  const images =
    failedCount > 0
      ? ` ${failedCount} image upload${failedCount === 1 ? "" : "s"} failed after ${attempts} ` +
        `on Figma's connection error, so ` +
        `${failedCount === 1 ? "that image is" : "those images are"} missing.${budget}`
      : "";
  // The deadline is the import's real limit: it counts the time inside Figma's own calls.
  // A stop skipped every layer after it; a skipped retry only cost its own upload.
  const deadline = tally.stoppedAtDeadline
    ? ` Stopped at the ${HTML_IMPORT_DEADLINE_MS / 1000} s import deadline: ` +
      `${expected - failed} of ${expected} layers created; re-run on a smaller fragment.`
    : tally.retrySkippedForTime
      ? ` Some uploads were not retried because a retry would have run past the ` +
        `${HTML_IMPORT_DEADLINE_MS / 1000} s import deadline.`
      : "";
  return (
    `Partial import: ${failed} of ${expected} layers failed to render (see the plugin console ` +
    `for per-layer errors).${deadline}${images} Delete node ${nodeId} and retry if ` +
    `completeness matters.`
  );
}

/** Longest upload error kept for the notes. */
const MAX_UPLOAD_ERROR = 160;

type Paint = Record<string, unknown>;
type RetryOpts = Parameters<typeof retryTransient>[1];

/** The bytes an IMAGE fill carries inline: html-figma's `intArr`, or `bytesBase64`. */
function inlineBytes(fill: Paint): Uint8Array | undefined {
  try {
    if (Array.isArray(fill.intArr)) return new Uint8Array(fill.intArr as number[]);
    if (typeof fill.bytesBase64 === "string") return figma.base64Decode(fill.bytesBase64);
  } catch (err) {
    console.warn("Image bytes could not be decoded:", err);
  }
  return undefined;
}

/**
 * Uploads bytes, retrying Figma's transient error within the import's shared retry budget and its
 * deadline; undefined when the upload fails, with the failure counted on `tally`.
 * @throws `ImportDeadlineError` once the import's deadline has passed: the layer isn't made.
 */
async function upload(
  bytes: Uint8Array | undefined,
  tally: RetryTally | undefined,
  retryOpts: RetryOpts
): Promise<string | undefined> {
  if (!bytes) return undefined;
  const spend = newRetrySpend();
  try {
    // create_image's upload step: the blip can surface on the getSizeAsync round trip as well as
    // on createImage, so both are retried together. Each Figma call checks the import's deadline
    // first, the size round trip is raced against it (a late answer is dropped), and no retry
    // wait may end past it.
    const { value, retries } = await retryTransient(
      () =>
        uploadImage(
          (b) => figma.createImage(b),
          bytes,
          () => checkDeadline(tally),
          (wait) => raceDeadline(wait, tally)
        ),
      {
        ...retryOpts,
        sleep: retryOpts?.sleep ?? tally?.sleep,
        spend,
        budget: tally?.budget,
        deadline: tally?.deadline,
      }
    );
    if (tally) tally.imageRetries += retries;
    return value.image.hash;
  } catch (err) {
    if (tally) {
      tally.imageRetries += spend.retries;
      if (spend.exhausted) {
        tally.failedImages = (tally.failedImages ?? 0) + 1;
        tally.attempts = Math.max(tally.attempts ?? 0, spend.attempts);
      }
      if (spend.budgetSpent) tally.budgetSpent = true;
      // Skipping a retry for lack of time is not a stop: later layers can still render.
      if (spend.deadlineHit) tally.retrySkippedForTime = true;
    }
    if (err instanceof ImportDeadlineError) throw err;
    console.warn("Image upload failed:", err);
    if (tally && tally.firstUploadError === undefined) {
      const message = err instanceof Error ? err.message : String(err);
      tally.firstUploadError =
        message.length > MAX_UPLOAD_ERROR ? `${message.slice(0, MAX_UPLOAD_ERROR - 1)}…` : message;
    }
    return undefined;
  }
}

/**
 * A table entry's hash, uploading it the first time any fill asks for it. Once the upload
 * settles the entry's bytes are freed: the cached hash serves every later fill.
 */
function relayImageHash(
  ref: string,
  tally: RetryTally | undefined,
  retryOpts: RetryOpts
): Promise<string | undefined> {
  if (!tally) return Promise.resolve(undefined);
  const cached = tally.relayImageHashes?.get(ref);
  if (cached) return cached;
  const table = tally.relayImages;
  const base64 = table && Object.prototype.hasOwnProperty.call(table, ref) ? table[ref] : undefined;
  if (typeof base64 !== "string") return Promise.resolve(undefined);
  tally.relayImageHashes ??= new Map();
  const hash = upload(inlineBytes({ bytesBase64: base64 }), tally, retryOpts).finally(() => {
    if (table) delete table[ref];
  });
  tally.relayImageHashes.set(ref, hash);
  return hash;
}

const hasHash = (fill: Paint) => typeof fill.imageHash === "string" && fill.imageHash.length > 0;

/**
 * Upload a layer's IMAGE fills and swap their bytes for Figma image hashes. Local edit to
 * vendored code: it takes the relay's `relayImageRef` into `tally.relayImages` (each ref
 * uploaded once per import) as well as inline `intArr` or `bytesBase64`, runs for any layer
 * type, and drops every IMAGE fill still without a hash (no bytes, a missing ref, or a failed
 * upload) so the layer's other fills survive: Figma refuses the whole fills list over one bad
 * image paint, which left the default fill behind. Dropped fills are counted on
 * `tally.imagesDropped`. Every fill finishes, retries included, before this settles, so
 * `tally` is final when the caller reports the layer.
 * @throws `ImportDeadlineError` when the import's deadline passed.
 */
export async function processImages(layer: object, tally?: RetryTally, retryOpts?: RetryOpts) {
  const holder = layer as { fills?: unknown };
  if (!Array.isArray(holder.fills)) return;
  const fills = holder.fills as unknown[];
  const isImage = (fill: unknown): fill is Paint =>
    !!fill && typeof fill === "object" && (fill as Paint).type === "IMAGE";

  const settled = await Promise.allSettled(
    fills.filter(isImage).map(async (fill) => {
      const ref = fill.relayImageRef;
      const hash =
        typeof ref === "string"
          ? relayImageHash(ref, tally, retryOpts)
          : upload(inlineBytes(fill), tally, retryOpts);
      // Figma rejects a paint with keys it doesn't know.
      delete fill.relayImageRef;
      delete fill.intArr;
      delete fill.bytesBase64;
      delete fill.url;
      const value = await hash;
      if (value !== undefined) fill.imageHash = value;
    })
  );
  const failed = settled.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;

  const kept = fills.filter((fill) => !isImage(fill) || hasHash(fill));
  const dropped = fills.length - kept.length;
  if (dropped > 0) {
    holder.fills = kept;
    if (tally) tally.imagesDropped = (tally.imagesDropped ?? 0) + dropped;
  }
}
