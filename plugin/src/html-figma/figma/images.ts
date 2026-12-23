import { newRetrySpend, retryTransient, type RetryLimits } from "../../main/retry";
import { NotStartedError } from "../../main/edit-queue";
import { isRecord, messageOf, str } from "../../main/util";

/**
 * The most an import may wait, in total, retrying image uploads on Figma's connection blips:
 * twenty failing images would otherwise outlast the relay's 3-minute timeout.
 */
const RETRY_BUDGET_MS = 20_000;

/**
 * An import's cutoff, by the wall clock from the request's arrival, for STARTING another Figma
 * step. The relay stops waiting at 180 s (`REQUEST_TIMEOUT_MS` in `server/src/bridge.ts`, kept in
 * step by `import-deadline.test.ts`); the 30 s between covers a typical Figma call already in
 * flight (about 10 s) and the reply. A synchronous step in flight finishes, so nothing is orphaned.
 */
export const HTML_IMPORT_DEADLINE_MS = 150_000;
const LIMIT = `${HTML_IMPORT_DEADLINE_MS / 1000} s`;

/** Longest upload error kept for the notes. */
const MAX_UPLOAD_ERROR = 160;

/** What an import throws for work it does not start because its deadline has passed. */
class ImportDeadlineError extends Error {
  constructor() {
    super(
      `Not started: the ${LIMIT} import deadline has passed (the relay would stop waiting soon after).`
    );
    this.name = "ImportDeadlineError";
  }
}

type Paint = Record<string, unknown>;
const isImage = (fill: unknown): fill is Paint => isRecord(fill) && fill.type === "IMAGE";

/** The bytes an IMAGE fill carries inline: html-figma's `intArr`, or `bytesBase64`. */
const inlineBytes = ({ intArr, bytesBase64 }: Paint): Uint8Array | undefined => {
  try {
    if (Array.isArray(intArr)) return new Uint8Array(intArr as number[]);
    if (typeof bytesBase64 === "string") return figma.base64Decode(bytesBase64);
  } catch (err) {
    console.warn("Image bytes could not be decoded:", err);
  }
  return undefined;
};

/** One HTML import: its deadline, its retry budget, its image uploads, and what they cost. */
export class HtmlImport implements RetryLimits {
  /** Retries spent on every upload, including uploads that never succeeded. */
  imageRetries = 0;
  /** IMAGE fills removed because they had no bytes, or their upload failed. */
  imagesDropped = 0;
  /** Figma's reason for the first failed upload, cut short, for the result's notes. */
  firstUploadError?: string;
  /** Uploads that failed on Figma's connection error after every attempt allowed. */
  failedImages = 0;
  /** The most attempts one of those uploads made. */
  attempts = 0;
  /** Some retry was skipped: its wait did not fit the budget, or would have passed the deadline. */
  budgetSpent = false;
  retrySkippedForTime = false;
  /** The deadline passed and the import stopped early: later layers were skipped. */
  stoppedAtDeadline = false;
  readonly budget = { remainingMs: RETRY_BUDGET_MS };
  readonly deadline: { at: number; now: () => number };
  sleep?: RetryLimits["sleep"];
  /** Each table entry's upload, made once per import. */
  private readonly uploads = new Map<string, Promise<string | undefined>>();

  /**
   * @param latest - When the import's relay gives up; the deadline is never later.
   * @param images - The relay's image table (ref → base64); an entry is freed once uploaded.
   */
  constructor(
    latest = Infinity,
    private readonly images: Record<string, string> = {},
    now: () => number = Date.now
  ) {
    this.deadline = { at: Math.min(now() + HTML_IMPORT_DEADLINE_MS, latest), now };
  }

  /** True once the deadline has passed; it also marks the import as stopped. */
  deadlinePassed(): boolean {
    this.stoppedAtDeadline ||= this.deadline.now() >= this.deadline.at;
    return this.stoppedAtDeadline;
  }

  /** Called right before every canvas change, with no await between the check and the change. */
  checkDeadline(): void {
    if (this.deadlinePassed()) throw new ImportDeadlineError();
  }

  /**
   * Starts a Figma wait if the deadline allows it and races it against the deadline. When the
   * deadline comes first, this rejects at once and a late result is never used.
   */
  async step<T>(start: () => Promise<T>): Promise<T> {
    this.checkDeadline();
    const wait = start();
    // A rejection that arrives after the race is decided is expected, not an unhandled error.
    wait.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expiry = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        this.stoppedAtDeadline = true;
        reject(new ImportDeadlineError());
      }, this.deadline.at - this.deadline.now());
    });
    return Promise.race([wait, expiry]).finally(() => clearTimeout(timer));
  }

  /** Finds the import's parent through `find`; past the deadline the import never started. */
  async prepare<P>(find: (step: HtmlImport["step"]) => Promise<P>): Promise<P> {
    try {
      const parent = await find((start) => this.step(start));
      this.checkDeadline();
      return parent;
    } catch (error) {
      if (!(error instanceof ImportDeadlineError)) throw error;
      throw new NotStartedError(
        `import_html_layers never started: its ${LIMIT} deadline passed while it waited in the queue or its parent was looked up, so nothing was created. Retry, or import into a parent on the current page.`
      );
    }
  }

  /** Uploads bytes, retrying Figma's transient error; undefined when the upload fails. */
  private async upload(bytes: Uint8Array | undefined): Promise<string | undefined> {
    if (!bytes) return undefined;
    const spend = newRetrySpend();
    try {
      return await retryTransient(
        async () => {
          this.checkDeadline();
          // Figma's connection error surfaces on the size round trip, not on createImage.
          const image = figma.createImage(bytes);
          await this.step(() => image.getSizeAsync());
          return image.hash;
        },
        spend,
        this
      );
    } catch (err) {
      if (spend.exhausted) {
        this.failedImages++;
        this.attempts = Math.max(this.attempts, spend.attempts);
      }
      this.budgetSpent ||= spend.budgetSpent === true;
      this.retrySkippedForTime ||= spend.deadlineHit === true;
      if (err instanceof ImportDeadlineError) throw err;
      console.warn("Image upload failed:", err);
      const message = messageOf(err);
      this.firstUploadError ??=
        message.length > MAX_UPLOAD_ERROR ? `${message.slice(0, MAX_UPLOAD_ERROR - 1)}…` : message;
      return undefined;
    } finally {
      this.imageRetries += spend.retries;
    }
  }

  /** A table entry's hash, uploaded the first time any fill asks for it. */
  private tableHash(ref: string): Promise<string | undefined> | undefined {
    if (!this.uploads.has(ref) && Object.prototype.hasOwnProperty.call(this.images, ref)) {
      const upload = this.upload(inlineBytes({ bytesBase64: this.images[ref] }));
      this.uploads.set(ref, upload);
      delete this.images[ref];
    }
    return this.uploads.get(ref);
  }

  /**
   * Uploads a layer's IMAGE fills and swaps their bytes for Figma image hashes. A fill still
   * without a hash (no bytes, a missing ref, a failed upload) is dropped and counted: Figma
   * refuses the whole list over one bad image paint. Every fill finishes before this settles, so
   * the counts are final when the caller reports the layer.
   * @throws When the deadline passed.
   */
  async processImages(layer: { fills?: unknown }): Promise<void> {
    if (!Array.isArray(layer.fills)) return;
    const fills = layer.fills as unknown[];
    const settled = await Promise.allSettled(
      fills.filter(isImage).map(async (fill) => {
        const ref = fill.relayImageRef;
        const hash = typeof ref === "string" ? this.tableHash(ref) : this.upload(inlineBytes(fill));
        // Figma rejects a paint with keys it doesn't know.
        for (const key of ["relayImageRef", "intArr", "bytesBase64", "url"]) delete fill[key];
        fill.imageHash = (await hash) ?? fill.imageHash;
      })
    );
    for (const result of settled) if (result.status === "rejected") throw result.reason;

    const kept = fills.filter((fill) => !isImage(fill) || Boolean(str(fill.imageHash)));
    if (kept.length === fills.length) return;
    layer.fills = kept;
    this.imagesDropped += fills.length - kept.length;
  }

  /** The warning for an import where some layers did not render, with what the uploads cost. */
  partialWarning(failed: number, expected: number, nodeId: string): string {
    const { failedImages, attempts } = this;
    const one = failedImages === 1;
    // `attempts` is the most any one failed upload made; others may have made fewer.
    const tries = `${one ? "" : "up to "}${attempts} attempt${one && attempts === 1 ? "" : "s"}`;
    return [
      `Partial import: ${failed} of ${expected} layers failed to render (see the plugin console for per-layer errors).`,
      this.stoppedAtDeadline
        ? `Stopped at the ${LIMIT} import deadline: ${expected - failed} of ${expected} layers created; re-run on a smaller fragment.`
        : this.retrySkippedForTime &&
          `Some uploads were not retried because a retry would have run past the ${LIMIT} import deadline.`,
      failedImages > 0 &&
        `${failedImages} image upload${one ? "" : "s"} failed after ${tries} on Figma's connection error, so ${one ? "that image is" : "those images are"} missing.`,
      failedImages > 0 &&
        this.budgetSpent &&
        `Some retries were skipped because what was left of the import's ${RETRY_BUDGET_MS / 1000} s retry budget could not cover them.`,
      `Delete node ${nodeId} and retry if completeness matters.`,
    ]
      .filter(Boolean)
      .join(" ");
  }
}
