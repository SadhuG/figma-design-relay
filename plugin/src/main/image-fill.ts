/** The error text the server looks for: a cached image hash that Figma no longer knows. */
export const IMAGE_MISSING = "image-missing";

/** The image behind a hash, or an `image-missing` error telling the server to send the bytes. */
export function imageFromHash<I>(getImageByHash: (hash: string) => I | null, hash: string): I {
  const image = getImageByHash(hash);
  if (!image) {
    throw new Error(
      `${IMAGE_MISSING}: Figma has no image with hash ${hash}. Send the image bytes again.`
    );
  }
  return image;
}

export interface FillTarget {
  id: string;
  type: string;
  name: string;
  fills?: unknown;
}

/**
 * The fills a node gets once an image paint is added: the paint appended to the existing fills,
 * or alone with `replaceFills`. Refuses a node that has no fills and mixed fills (`mixed` is
 * Figma's `figma.mixed`) that would be overwritten without `replaceFills`.
 */
export function nextImageFills<P>(
  node: FillTarget,
  paint: P,
  replaceFills: boolean,
  mixed: unknown
): unknown[] {
  if (!("fills" in node)) {
    throw new Error(`Node ${node.id} (${node.type}) can't take an image fill.`);
  }
  if (replaceFills) return [paint];
  if (node.fills === mixed || !Array.isArray(node.fills)) {
    throw new Error(
      `Node ${node.id} (${node.type}) has mixed fills. Pass replaceFills: true to replace them with the image.`
    );
  }
  return [...node.fills, paint];
}
