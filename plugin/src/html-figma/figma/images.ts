import { getImageFills } from "../utils";
import { newRetrySpend, retryTransient, uploadImage, type RetryBudget } from "../../main/retry";

/**
 * The most an HTML import may wait, in total, retrying image uploads on Figma's connection
 * blips. Each image could otherwise wait 2 s then 5 s, so twenty failing images would wait
 * longer than the relay's 3-minute timeout while the plugin went on creating layers.
 */
export const HTML_IMPORT_RETRY_BUDGET_MS = 20_000;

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
}

/** The tally for one HTML import: no retries yet, and the whole retry budget. */
export const newImportTally = (): RetryTally => ({
  imageRetries: 0,
  budget: { remainingMs: HTML_IMPORT_RETRY_BUDGET_MS },
});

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
          // well as on createImage, so both are retried together.
          const outcome = await retryTransient(
            () => uploadImage((b) => figma.createImage(b), bytes),
            { ...retryOpts, spend, budget: tally?.budget }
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
  return (
    `Partial import: ${failed} of ${expected} layers failed to render (see the plugin console ` +
    `for per-layer errors).${images} Delete node ${nodeId} and retry if completeness matters.`
  );
}
