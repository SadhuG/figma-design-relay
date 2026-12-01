import { getImageFills } from "../utils";
import {
  newRetrySpend,
  retryTransient,
  uploadImage,
  type Deadline,
  type RetryBudget,
} from "../../main/retry";

/**
 * The most an HTML import may wait, in total, retrying image uploads on Figma's connection
 * blips. Each image could otherwise wait 2 s then 5 s, so twenty failing images would wait
 * longer than the relay's 3-minute timeout while the plugin went on creating layers.
 */
export const HTML_IMPORT_RETRY_BUDGET_MS = 20_000;

/**
 * The longest an HTML import may run, by the wall clock, counting the time spent inside Figma's
 * own calls (createImage, getSizeAsync), which a retry budget cannot see. The relay stops
 * waiting at 180 s (`REQUEST_TIMEOUT_MS` in `server/src/bridge.ts`) without telling the plugin;
 * this stays well under it, leaving room for one Figma call already in flight (about 10 s) and
 * the reply. `server/src/import-deadline.test.ts` keeps the two in step.
 *
 * The clock starts when the plugin receives the request, so the relay's timer has already run
 * for the request's trip from the relay to the plugin. On localhost that takes milliseconds; the
 * 30 s margin under 180 s covers it, the in-flight Figma call and the reply's trip back.
 */
export const HTML_IMPORT_DEADLINE_MS = 150_000;

export interface RetryTally {
  /** Retries spent on every upload, including uploads that never succeeded. */
  imageRetries: number;
  /** Uploads that still failed on Figma's connection error after every attempt allowed. */
  failedImages?: number;
  /** The most attempts one of those uploads made. */
  attempts?: number;
  /** The import's shared retry wait, spent across all its layers. */
  budget?: RetryBudget;
  /** True once the budget could not afford a retry, so later uploads were not retried. */
  budgetSpent?: boolean;
  /** The import's wall-clock deadline: after it, no upload starts and no node is created. */
  deadline?: Deadline;
  /** True once the deadline passed and the import stopped early. */
  stoppedAtDeadline?: boolean;
  /** How retry waits sleep; real timers unless a test simulates the clock. */
  sleep?: (ms: number) => Promise<void>;
}

/** The tally for one HTML import: no retries yet, the whole retry budget, and its deadline. */
export const newImportTally = (now: () => number = Date.now): RetryTally => ({
  imageRetries: 0,
  budget: { remainingMs: HTML_IMPORT_RETRY_BUDGET_MS },
  deadline: { at: now() + HTML_IMPORT_DEADLINE_MS, now },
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

/** Throws `ImportDeadlineError` once the import's deadline has passed. */
export function checkDeadline(tally?: RetryTally): void {
  if (deadlinePassed(tally)) throw new ImportDeadlineError();
}

/**
 * Creates an import's wrapper frame only once its parent is found and the deadline still
 * allows it. The parent lookup can wait on a page loading, and that time counts against the
 * deadline started when the request arrived; if it has passed, nothing is created.
 * @param tally - The import's tally, carrying its deadline.
 * @param findParent - Looks up the parent, or resolves undefined when none was given.
 * @param createWrapper - Creates the wrapper (on the current page) and sets it up.
 * @throws When the deadline passed during the lookup: the import never started.
 */
export async function placeImportWrapper<W, P extends { appendChild(child: W): void }>(
  tally: RetryTally,
  findParent: () => Promise<P | undefined>,
  createWrapper: () => W
): Promise<W> {
  const parent = await findParent();
  if (deadlinePassed(tally)) {
    throw new Error(
      `import_html_layers never started: its ${HTML_IMPORT_DEADLINE_MS / 1000} s deadline passed while the parent was looked up, so nothing was created. Retry, or import into a parent on the current page.`
    );
  }
  const wrapper = createWrapper();
  parent?.appendChild(wrapper);
  return wrapper;
}

/**
 * Uploads a layer's image fills. Every fill finishes, retries included, before this settles,
 * so `tally` is final when the caller reports the layer; the first failure is then rethrown.
 */
export async function processImages(
  layer: RectangleNode | TextNode,
  tally?: RetryTally,
  retryOpts?: Parameters<typeof retryTransient>[1]
) {
  const images = getImageFills(layer);
  if (!images) return images;
  const settled = await Promise.allSettled(
    images.map(async (image: any) => {
      if (image && image.intArr) {
        const bytes = new Uint8Array(image.intArr);
        const spend = newRetrySpend();
        let hash: string;
        let retries: number;
        try {
          // create_image's upload step: the blip can surface on the getSizeAsync round trip as
          // well as on createImage, so both are retried together. Each Figma call checks the
          // import's deadline first (the time inside those calls counts), and no retry wait may
          // end past it.
          const outcome = await retryTransient(
            () =>
              uploadImage(
                (b) => figma.createImage(b),
                bytes,
                () => checkDeadline(tally)
              ),
            {
              ...retryOpts,
              sleep: retryOpts?.sleep ?? tally?.sleep,
              spend,
              budget: tally?.budget,
              deadline: tally?.deadline,
            }
          );
          hash = outcome.value.image.hash;
          retries = outcome.retries;
        } catch (error) {
          if (tally) {
            tally.imageRetries += spend.retries;
            if (spend.exhausted) {
              tally.failedImages = (tally.failedImages ?? 0) + 1;
              tally.attempts = Math.max(tally.attempts ?? 0, spend.attempts);
            }
            if (spend.budgetSpent) tally.budgetSpent = true;
            if (spend.deadlineHit) tally.stoppedAtDeadline = true;
          }
          throw error;
        }
        if (tally) tally.imageRetries += retries;
        image.imageHash = hash;
        delete image.intArr;
      }
    })
  );
  const failed = settled.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
  return settled;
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
  const budget = tally.budgetSpent
    ? ` The import's ${HTML_IMPORT_RETRY_BUDGET_MS / 1000} s retry budget ran out, so later ` +
      `uploads were not retried.`
    : "";
  const images =
    tally.failedImages && tally.failedImages > 0
      ? ` ${tally.failedImages} image upload${tally.failedImages === 1 ? "" : "s"} failed after ` +
        `${tally.budgetSpent ? "up to " : ""}${tally.attempts ?? "several"} attempts each on ` +
        `Figma's connection error, so ` +
        `${tally.failedImages === 1 ? "its layer is" : "their layers are"} missing.${budget}`
      : "";
  // The deadline is the import's real limit: it counts the time inside Figma's own calls.
  const deadline = tally.stoppedAtDeadline
    ? ` Stopped at the ${HTML_IMPORT_DEADLINE_MS / 1000} s import deadline: ` +
      `${expected - failed} of ${expected} layers created; re-run on a smaller fragment.`
    : "";
  return (
    `Partial import: ${failed} of ${expected} layers failed to render (see the plugin console ` +
    `for per-layer errors).${deadline}${images} Delete node ${nodeId} and retry if ` +
    `completeness matters.`
  );
}
