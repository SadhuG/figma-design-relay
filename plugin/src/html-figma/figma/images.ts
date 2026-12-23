import {
  newRetrySpend,
  retryTransient,
  uploadImage,
  type Deadline,
  type RetryBudget,
} from "../../main/retry";
import { NotStartedError, PREPARED_TOO_LATE_MESSAGE } from "../../main/edit-queue";
import { isRecord, messageOf } from "../../main/util";

/**
 * The most an import may wait, in total, retrying image uploads on Figma's connection blips:
 * twenty failing images would otherwise outlast the relay's 3-minute timeout.
 */
export const HTML_IMPORT_RETRY_BUDGET_MS = 20_000;

/**
 * An import's cutoff, by the wall clock from the request's arrival, for STARTING another Figma
 * step. The relay stops waiting at 180 s (`REQUEST_TIMEOUT_MS` in `server/src/bridge.ts`, kept in
 * step by `import-deadline.test.ts`); the 30 s between covers a typical Figma call already in
 * flight (about 10 s) and the reply. A synchronous step in flight finishes, so nothing is orphaned.
 */
export const HTML_IMPORT_DEADLINE_MS = 150_000;

/** One import's shared state; the caller reads the counts afterwards. */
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
  budget?: RetryBudget;
  /** Some retry was skipped because its wait did not fit in what was left of the budget. */
  budgetSpent?: boolean;
  /** After it, no upload starts and no node is created. */
  deadline?: Deadline;
  /** The deadline passed and the import stopped early: later layers were skipped. */
  stoppedAtDeadline?: boolean;
  /** Some retry was skipped because its wait would have ended past the deadline. Not a stop. */
  retrySkippedForTime?: boolean;
  /** How retry waits sleep; real timers unless a test simulates the clock. */
  sleep?: (ms: number) => Promise<void>;
}

/** A new import's tally; its deadline is never later than `latest`, when its relay gives up. */
export const newImportTally = (now: () => number = Date.now, latest = Infinity): RetryTally => ({
  imageRetries: 0,
  budget: { remainingMs: HTML_IMPORT_RETRY_BUDGET_MS },
  deadline: { at: Math.min(now() + HTML_IMPORT_DEADLINE_MS, latest), now },
});

/** What the import throws for work it does not start because its deadline has passed. */
export class ImportDeadlineError extends Error {
  name = "ImportDeadlineError";
  constructor() {
    super(
      `Not started: the ${HTML_IMPORT_DEADLINE_MS / 1000} s import deadline has passed (the relay would stop waiting soon after).`
    );
  }
}

/** True once the import's deadline has passed; it also marks the import as stopped. */
export function deadlinePassed(tally?: RetryTally): boolean {
  const deadline = tally?.deadline;
  if (!deadline || deadline.now() < deadline.at) return false;
  tally.stoppedAtDeadline = true;
  return true;
}

/** Called right before every canvas change, with no await between the check and the change. */
export function checkDeadline(tally?: RetryTally): void {
  if (deadlinePassed(tally)) throw new ImportDeadlineError();
}

/**
 * Races a Figma wait against the deadline. When the deadline comes first, this rejects at once and
 * whatever the promise settles with later is discarded, never used to change the canvas.
 */
export async function raceDeadline<T>(promise: Promise<T>, tally?: RetryTally): Promise<T> {
  const deadline = tally?.deadline;
  if (!deadline) return promise;
  // A rejection that arrives after the race is decided is expected, not an unhandled error.
  promise.catch(() => {});
  checkDeadline(tally);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      tally.stoppedAtDeadline = true;
      reject(new ImportDeadlineError());
    }, deadline.at - deadline.now());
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

/**
 * Finds an import's parent, each lookup and page load raced against the deadline and none started
 * after it. `visitPage` is given the parent's page before anything is created there, for the
 * change record's first snapshot.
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
  const step = async <T>(run: () => Promise<T>): Promise<T> => {
    checkDeadline(tally);
    return raceDeadline(run(), tally);
  };
  const parent = (await step(() => lookups.getNodeByIdAsync(parentId))) as P | null;
  if (!parent || parent.type === "DOCUMENT" || !lookups.supportsChildren(parent as never)) {
    throw new Error(`Parent does not support children: ${parentId}`);
  }
  if (parent.type === "PAGE" && parent.loadAsync) await step(() => parent.loadAsync!());
  let page: ImportParent | null | undefined = parent;
  while (page && page.type !== "PAGE") page = page.parent as typeof page;
  if (page && lookups.visitPage) await step(async () => lookups.visitPage!(page));
  return parent;
}

/**
 * Creates an import's wrapper frame once its parent is found, if the deadline still allows it:
 * created, appended and placed in one step, with no await in between.
 * @param mayStart - Asked right before: false once the relay has given up on the job.
 * @throws `NotStartedError` when either deadline passed during the lookup: nothing was created.
 */
export async function placeImportWrapper<W, P extends { appendChild(child: W): void }>(
  tally: RetryTally,
  findParent: () => Promise<P | undefined>,
  createWrapper: () => W,
  placeWrapper?: (wrapper: W) => void,
  mayStart: () => boolean = () => true
): Promise<W> {
  let parent: P | undefined;
  try {
    parent = await raceDeadline(findParent(), tally);
    checkDeadline(tally);
  } catch (error) {
    if (!(error instanceof ImportDeadlineError)) throw error;
    throw new NotStartedError(
      `import_html_layers never started: its ${HTML_IMPORT_DEADLINE_MS / 1000} s deadline passed while it waited in the queue or its parent was looked up, so nothing was created. Retry, or import into a parent on the current page.`
    );
  }
  if (!mayStart()) throw new NotStartedError(PREPARED_TOO_LATE_MESSAGE);
  const wrapper = createWrapper();
  parent?.appendChild(wrapper);
  placeWrapper?.(wrapper);
  return wrapper;
}

/** The warning for an import where some layers did not render, with what the uploads cost. */
export function partialImportWarning(
  failed: number,
  expected: number,
  nodeId: string,
  tally: RetryTally
): string {
  const { failedImages = 0, attempts = "several" } = tally;
  const limit = `${HTML_IMPORT_DEADLINE_MS / 1000} s import deadline`;
  const one = failedImages === 1;
  // `attempts` is the most any one failed upload made; others may have made fewer.
  const tries = `${one ? "" : "up to "}${attempts} attempt${one && attempts === 1 ? "" : "s"}`;
  return [
    `Partial import: ${failed} of ${expected} layers failed to render (see the plugin console for per-layer errors).`,
    tally.stoppedAtDeadline
      ? `Stopped at the ${limit}: ${expected - failed} of ${expected} layers created; re-run on a smaller fragment.`
      : tally.retrySkippedForTime &&
        `Some uploads were not retried because a retry would have run past the ${limit}.`,
    failedImages > 0 &&
      `${failedImages} image upload${one ? "" : "s"} failed after ${tries} on Figma's connection error, so ${one ? "that image is" : "those images are"} missing.`,
    failedImages > 0 &&
      tally.budgetSpent &&
      `Some retries were skipped because what was left of the import's ${HTML_IMPORT_RETRY_BUDGET_MS / 1000} s retry budget could not cover them.`,
    `Delete node ${nodeId} and retry if completeness matters.`,
  ]
    .filter(Boolean)
    .join(" ");
}

/** Longest upload error kept for the notes. */
const MAX_UPLOAD_ERROR = 160;

type Paint = Record<string, unknown>;
type RetryOpts = Parameters<typeof retryTransient>[1];

/** The bytes an IMAGE fill carries inline: html-figma's `intArr`, or `bytesBase64`. */
function inlineBytes({ intArr, bytesBase64 }: Paint): Uint8Array | undefined {
  try {
    if (Array.isArray(intArr)) return new Uint8Array(intArr as number[]);
    if (typeof bytesBase64 === "string") return figma.base64Decode(bytesBase64);
  } catch (err) {
    console.warn("Image bytes could not be decoded:", err);
  }
  return undefined;
}

/**
 * Uploads bytes, retrying Figma's transient error within the import's retry budget and deadline;
 * undefined when the upload fails, with the failure counted on `tally`.
 */
async function upload(
  bytes: Uint8Array | undefined,
  tally: RetryTally = { imageRetries: 0 },
  retryOpts: RetryOpts
): Promise<string | undefined> {
  if (!bytes) return undefined;
  const spend = newRetrySpend();
  const { sleep, budget, deadline } = tally;
  try {
    const { value } = await retryTransient(
      () =>
        uploadImage(
          (b) => figma.createImage(b),
          bytes,
          () => checkDeadline(tally),
          (wait) => raceDeadline(wait, tally)
        ),
      { ...retryOpts, sleep: retryOpts?.sleep ?? sleep, spend, budget, deadline }
    );
    return value.image.hash;
  } catch (err) {
    if (spend.exhausted) {
      tally.failedImages = (tally.failedImages ?? 0) + 1;
      tally.attempts = Math.max(tally.attempts ?? 0, spend.attempts);
    }
    if (spend.budgetSpent) tally.budgetSpent = true;
    if (spend.deadlineHit) tally.retrySkippedForTime = true;
    if (err instanceof ImportDeadlineError) throw err;
    console.warn("Image upload failed:", err);
    const message = messageOf(err);
    tally.firstUploadError ??=
      message.length > MAX_UPLOAD_ERROR ? `${message.slice(0, MAX_UPLOAD_ERROR - 1)}…` : message;
    return undefined;
  } finally {
    tally.imageRetries += spend.retries;
  }
}

/** A table entry's hash, uploaded the first time any fill asks for it; its bytes are then freed. */
function relayImageHash(
  ref: string,
  tally: RetryTally | undefined,
  retryOpts: RetryOpts
): Promise<string | undefined> | undefined {
  const table = tally?.relayImages ?? {};
  const hashes = tally?.relayImageHashes ?? new Map<string, Promise<string | undefined>>();
  const cached = hashes.get(ref);
  if (cached || !tally || !Object.prototype.hasOwnProperty.call(table, ref)) return cached;
  const hash = upload(inlineBytes({ bytesBase64: table[ref] }), tally, retryOpts).finally(() => {
    delete table[ref];
  });
  tally.relayImageHashes = hashes.set(ref, hash);
  return hash;
}

const isImage = (fill: unknown): fill is Paint => isRecord(fill) && fill.type === "IMAGE";

/**
 * Uploads a layer's IMAGE fills and swaps their bytes for Figma image hashes. A fill still
 * without a hash (no bytes, a missing ref, a failed upload) is dropped and counted, so the layer's
 * other fills survive: Figma refuses the whole list over one bad image paint. Every fill finishes
 * before this settles, so `tally` is final when the caller reports the layer.
 * @throws `ImportDeadlineError` when the import's deadline passed.
 */
export async function processImages(layer: object, tally?: RetryTally, retryOpts?: RetryOpts) {
  const holder = layer as { fills?: unknown };
  if (!Array.isArray(holder.fills)) return;
  const fills = holder.fills as unknown[];
  const settled = await Promise.allSettled(
    fills.filter(isImage).map(async (fill) => {
      const ref = fill.relayImageRef;
      const hash =
        typeof ref === "string"
          ? relayImageHash(ref, tally, retryOpts)
          : upload(inlineBytes(fill), tally, retryOpts);
      // Figma rejects a paint with keys it doesn't know.
      for (const key of ["relayImageRef", "intArr", "bytesBase64", "url"]) delete fill[key];
      const value = await hash;
      if (value !== undefined) fill.imageHash = value;
    })
  );
  const failed = settled.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;

  const kept = fills.filter(
    (fill) => !isImage(fill) || (typeof fill.imageHash === "string" && fill.imageHash !== "")
  );
  if (kept.length === fills.length) return;
  holder.fills = kept;
  if (tally) tally.imagesDropped = (tally.imagesDropped ?? 0) + fills.length - kept.length;
}
