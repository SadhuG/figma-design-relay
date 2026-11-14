// The relay's own module (not upstream): fetches image fills inside the page and swaps their url
// for a data URL, so images the relay cannot reach later (same-origin pages behind a login, a
// dev server that has stopped, blob: urls) still arrive. Replaces upstream's processImages.

export interface InlineImageDeps {
  fetch(url: string): Promise<{ ok: boolean; blob(): Promise<Blob> }>;
  readAsDataURL(blob: Blob): Promise<string>;
}

interface ImageFill {
  type: string;
  url?: unknown;
}

interface LayerLike {
  fills?: unknown;
  children?: unknown;
}

const SCHEME = /^([a-z][a-z0-9+.-]*):/i;
const FETCHABLE_SCHEMES = new Set(["http", "https", "blob"]);

/** http(s), blob, protocol-relative and relative urls; not data:, file: or other schemes. */
export function isInlinableUrl(url: string): boolean {
  if (!url) return false;
  const scheme = SCHEME.exec(url);
  return scheme ? FETCHABLE_SCHEMES.has(scheme[1].toLowerCase()) : true;
}

function collectImageFills(root: LayerLike): ImageFill[] {
  const found: ImageFill[] = [];
  const visit = (layer: LayerLike) => {
    if (!layer || typeof layer !== "object") return;
    if (Array.isArray(layer.fills)) {
      for (const fill of layer.fills as ImageFill[]) {
        if (fill && fill.type === "IMAGE" && typeof fill.url === "string") found.push(fill);
      }
    }
    if (Array.isArray(layer.children)) (layer.children as LayerLike[]).forEach(visit);
  };
  visit(root);
  return found;
}

/**
 * Replaces each inlinable IMAGE fill url in the tree with a data URL, fetching each url once.
 * A url whose fetch fails (network, CORS, not ok, unreadable) is left as it was.
 */
export async function inlineImages(
  root: LayerLike,
  deps: InlineImageDeps
): Promise<{ inlined: number; failed: number }> {
  const fills = collectImageFills(root).filter((fill) => isInlinableUrl(fill.url as string));
  const loads = new Map<string, Promise<string | null>>();
  const load = (url: string) => {
    let pending = loads.get(url);
    if (!pending) {
      pending = (async () => {
        try {
          const response = await deps.fetch(url);
          if (!response.ok) return null;
          return await deps.readAsDataURL(await response.blob());
        } catch {
          return null;
        }
      })();
      loads.set(url, pending);
    }
    return pending;
  };

  let inlined = 0;
  let failed = 0;
  await Promise.all(
    fills.map(async (fill) => {
      const dataUrl = await load(fill.url as string);
      if (dataUrl) {
        fill.url = dataUrl;
        inlined++;
      } else {
        failed++;
      }
    })
  );
  return { inlined, failed };
}

type ReaderLike = {
  result: string | ArrayBuffer | null;
  error?: unknown;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  readAsDataURL(blob: Blob): void;
};

/** `FileReader.readAsDataURL` as a promise. */
export function readAsDataURL(
  blob: Blob,
  Reader: new () => ReaderLike = FileReader as unknown as new () => ReaderLike
): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new Reader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("Could not read the image"));
    reader.readAsDataURL(blob);
  });
}

/** The page's own fetch and FileReader. */
export const browserImageDeps = (): InlineImageDeps => ({
  fetch: (url) => fetch(url),
  readAsDataURL: (blob) => readAsDataURL(blob),
});
