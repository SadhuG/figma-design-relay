import { LOOPBACK_HOST } from "./types.js";
import type { HtmlImageReport } from "./html-images.js";

/** The relay's half of an import's report, sent to the plugin, which merges it into its result. */
export interface RelayReport {
  /** Counts by feature, e.g. images the relay could not load. */
  skipped?: Record<string, number>;
  notes?: string[];
  note?: string;
}

/**
 * What the server knows about an import: the images it could not load (and why), and, for JSON
 * the relay's serializer did not make, how to export one that reports skipped CSS. It travels in
 * the request, not the response, because the plugin builds the result and a tracked job's answer
 * is read later through get_job. A plugin from before this ignores it and loses the report.
 * Returns undefined when there is nothing to say.
 */
export function buildRelayReport(
  images: HtmlImageReport,
  opts: { relaySerializer: boolean; port: number }
): RelayReport | undefined {
  const report: RelayReport = {};
  const skipped = Object.fromEntries(Object.entries(images.skipped).filter(([, n]) => n > 0));
  if (Object.keys(skipped).length > 0) report.skipped = skipped;
  if (images.notes.length > 0) report.notes = images.notes;
  if (!opts.relaySerializer) {
    report.note = `Made without the relay's serializer, so CSS it skipped isn't reported. Load http://${LOOPBACK_HOST}:${opts.port}/html-to-figma.js in the page and export with htmlFigma.htmlToFigmaAsync('body') instead.`;
  }
  return Object.keys(report).length > 0 ? report : undefined;
}
