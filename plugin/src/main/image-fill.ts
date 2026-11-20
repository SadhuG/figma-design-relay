/** The error text the server looks for: a cached image hash that Figma no longer knows. */
export const IMAGE_MISSING = "image-missing";

/** Structured codes a response's `code` may carry; the relay acts on these, never on the text. */
const ERROR_CODES: ReadonlySet<string> = new Set([IMAGE_MISSING]);

/** The structured code an error was thrown with (a response's `code`), if it is a known one. */
export function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return error instanceof Error && typeof code === "string" && ERROR_CODES.has(code)
    ? code
    : undefined;
}

/**
 * The image behind a hash, or an error with code `image-missing` telling the server to send the
 * bytes. Thrown before anything is edited.
 */
export function imageFromHash<I>(getImageByHash: (hash: string) => I | null, hash: string): I {
  const image = getImageByHash(hash);
  if (!image) {
    throw Object.assign(
      new Error(
        `${IMAGE_MISSING}: Figma has no image with hash ${hash}. Send the image bytes again.`
      ),
      { code: IMAGE_MISSING }
    );
  }
  return image;
}

/** create_image's refusal of a targetNodeId the file doesn't have. */
export const targetNotFound = (id: string): string =>
  `targetNodeId ${id} not found in this file. Check the id with get_selection or get_metadata, or leave out targetNodeId to create a new image rectangle.`;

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
    throw new Error(
      `Node ${node.id} (${node.type}) can't take an image fill. Pass a layer that has fills (a frame, rectangle, ellipse, vector or text), or leave out targetNodeId to create a new image rectangle.`
    );
  }
  if (replaceFills) return [paint];
  if (node.fills === mixed || !Array.isArray(node.fills)) {
    throw new Error(
      `Node ${node.id} (${node.type}) has mixed fills. Pass replaceFills: true to replace them with the image.`
    );
  }
  return [...node.fills, paint];
}

/**
 * Fill a target node: refuse a bad target before `getImage` runs, so nothing is uploaded for it,
 * then return the image and the fills to assign.
 */
export async function prepareImageFill<I extends { hash: string }>(
  target: FillTarget,
  replaceFills: boolean,
  mixed: unknown,
  scaleMode: "FILL" | "FIT",
  getImage: () => Promise<I>
): Promise<{ image: I; fills: unknown[] }> {
  nextImageFills(target, null, replaceFills, mixed);
  const image = await getImage();
  const paint = { type: "IMAGE", imageHash: image.hash, scaleMode };
  return { image, fills: nextImageFills(target, paint, replaceFills, mixed) };
}
