import { LOOPBACK_HOST } from "./types.js";
import type { HtmlImageReport } from "./html-images.js";

type Skipped = { feature: string; count: number };

/**
 * Adds what the relay knows to an import_html_layers result: the images it could not load merge
 * into the plugin's `skipped` list (same feature name, counts added); its reasons become
 * `notes`; and JSON the relay's serializer did not make gets a `note` saying how to export one
 * that reports skipped CSS. A result with nothing to add comes back unchanged.
 */
export function addHtmlImportReport(
  data: unknown,
  images: HtmlImageReport,
  opts: { relaySerializer: boolean; port: number }
): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const result = data as Record<string, unknown>;
  const counts = new Map<string, number>();
  const add = (feature: string, count: number) =>
    counts.set(feature, (counts.get(feature) ?? 0) + count);
  if (Array.isArray(result.skipped)) {
    for (const entry of result.skipped as Skipped[]) {
      if (entry && typeof entry.feature === "string" && entry.count > 0) {
        add(entry.feature, entry.count);
      }
    }
  }
  for (const [feature, count] of Object.entries(images.skipped)) if (count > 0) add(feature, count);

  const out: Record<string, unknown> = { ...result };
  if (counts.size > 0) {
    out.skipped = [...counts]
      .map(([feature, count]) => ({ feature, count }))
      .sort((a, b) => b.count - a.count || a.feature.localeCompare(b.feature));
  }
  if (images.notes.length > 0) out.notes = images.notes;
  if (!opts.relaySerializer) {
    out.note = `Made without the relay's serializer, so CSS it skipped isn't reported. Load http://${LOOPBACK_HOST}:${opts.port}/html-to-figma.js in the page and export with htmlFigma.htmlToFigmaAsync('body') instead.`;
  }
  return out;
}
