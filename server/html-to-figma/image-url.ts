// The relay's own module (not upstream): which address an <img> layer's image fill gets.

/** A `<picture>`'s `<source>`, as its attributes read. */
export interface PictureSource {
  srcset: string;
  type: string;
  media: string;
}

export interface ShownImage {
  src: string;
  /** The image the browser chose from `src`, `srcset` and the picture's sources; "" until it has. */
  currentSrc: string;
  /** What relative addresses in a srcset start from. */
  baseURI: string;
  /** The parent `<picture>`'s sources, in order; none for a plain `<img>`. */
  sources: PictureSource[];
}

// Figma's image fills take neither, and the relay leaves both out of an import.
const REFUSED_TYPE = /^image\/(avif|svg\+xml)\b/i;
const REFUSED_URL = /^data:image\/(avif|svg\+xml)\b|^(?!data:)[^?#]*\.(avif|svg)([?#]|$)/i;

/** A srcset's addresses, made absolute, with the largest (by its `w` or `x` descriptor) last. */
function candidates(srcset: string, baseURI: string): string[] {
  const found: { url: string; size: number }[] = [];
  for (const [, url, size] of srcset.matchAll(/(\S*[^,\s])(?:\s+([^,]*))?(?:,|$)/g)) {
    try {
      found.push({ url: new URL(url, baseURI).href, size: parseFloat(size) || 1 });
    } catch {
      // Not an address: the browser skips it too.
    }
  }
  return found.sort((a, b) => a.size - b.size).map(({ url }) => url);
}

/**
 * The image the browser shows for an `<img>`, which in a `<picture>` or with a `srcset` is often
 * not its `src`. When that is an AVIF or SVG file, the page's own alternative instead: the next
 * source for this window size in another format, else `src`. `matches` is `matchMedia`.
 */
export function shownImageUrl(img: ShownImage, matches: (media: string) => boolean): string {
  const shown = img.currentSrc || img.src;
  const fitting = img.sources.filter(({ media }) => !media || matches(media));
  const usable = (url: string) => !!url && !REFUSED_URL.test(url);
  const chosen = fitting.find(({ srcset }) => candidates(srcset, img.baseURI).includes(shown));
  if (usable(shown) && !REFUSED_TYPE.test(chosen?.type ?? "")) return shown;

  for (const { srcset, type } of fitting) {
    if (REFUSED_TYPE.test(type)) continue;
    const url = candidates(srcset, img.baseURI).filter(usable).pop();
    if (url) return url;
  }
  return usable(img.src) ? img.src : shown;
}
