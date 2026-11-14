// The relay's own module (not upstream).
import { htmlToFigma } from "./browser/html-to-figma";
import { browserImageDeps, inlineImages } from "./inline-images";

export interface HtmlToFigmaAsyncOptions {
  /** Fetch each image fill in the page and embed it as a data URL (default true). */
  inlineImages?: boolean;
}

/**
 * `htmlToFigma`, then (by default) each IMAGE fill's http(s), relative or blob: url is fetched
 * in the page and replaced with a data URL. A url the page can't fetch (CORS, network, not ok)
 * stays as it was, for the relay to try on its side.
 */
export async function htmlToFigmaAsync(
  selector: HTMLElement | string = "body",
  { inlineImages: inline = true }: HtmlToFigmaAsyncOptions = {}
) {
  const root = htmlToFigma(selector);
  if (inline && root && !Array.isArray(root)) {
    await inlineImages(root, browserImageDeps());
  }
  return root;
}
