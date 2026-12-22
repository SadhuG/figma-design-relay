import { fail } from "./util";

/** The code the server looks for: a cached image hash that Figma no longer knows. */
export const IMAGE_MISSING = "image-missing" as const;

class ImageMissingError extends Error {
  readonly code = IMAGE_MISSING;
}

/** The response `code` an error was thrown with, if it is the one this file throws. */
export const errorCode = (error: unknown): typeof IMAGE_MISSING | undefined =>
  error instanceof ImageMissingError ? error.code : undefined;

/** The image behind a hash, or an error telling the server to send the bytes. Edits nothing. */
export function imageFromHash<I>(getImageByHash: (hash: string) => I | null, hash: string): I {
  const image = getImageByHash(hash);
  if (image) return image;
  throw new ImageMissingError(
    `${IMAGE_MISSING}: Figma has no image with hash ${hash}. Send the image bytes again.`
  );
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

/** The node's fills with the paint appended, or the paint alone with `replaceFills`. */
export function nextImageFills<P>(
  node: FillTarget,
  paint: P,
  replaceFills: boolean,
  mixed: unknown
): unknown[] {
  const where = `Node ${node.id} (${node.type})`;
  if (!("fills" in node)) {
    fail(
      `${where} can't take an image fill. Pass a layer that has fills (a frame, rectangle, ellipse, vector or text), or leave out targetNodeId to create a new image rectangle.`
    );
  }
  if (replaceFills) return [paint];
  if (node.fills !== mixed && Array.isArray(node.fills)) return [...node.fills, paint];
  return fail(`${where} has mixed fills. Pass replaceFills: true to replace them with the image.`);
}

/** Refuses a bad target before `getImage` runs, so nothing is uploaded for it. */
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
