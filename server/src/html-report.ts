import type { HtmlImageReport } from "./html-images.js";
import { LOOPBACK_HOST } from "./types.js";

/**
 * The relay's half of an import's report: the images it could not load (and why), and, for JSON
 * its serializer did not make, how to export one that reports skipped CSS. It travels in the
 * request because the plugin builds the result, which a tracked job answers later. Undefined
 * when there is nothing to say.
 */
export function buildRelayReport(
  { skipped, notes }: HtmlImageReport,
  { relaySerializer, port }: { relaySerializer: boolean; port: number }
) {
  const report = {
    ...(Object.keys(skipped).length > 0 && { skipped }),
    ...(notes.length > 0 && { notes }),
    ...(!relaySerializer && {
      note: `Made without the relay's serializer, so CSS it skipped isn't reported. Load http://${LOOPBACK_HOST}:${port}/html-to-figma.js in the page and export with htmlFigma.htmlToFigmaAsync('body') instead.`,
    }),
  };
  return Object.keys(report).length > 0 ? report : undefined;
}
