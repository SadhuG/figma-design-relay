import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { fetchImageBytes, MAX_IMAGE_BYTES } from "./image-fetch.js";
import { imageRefusals, readWorkspaceFile, resolveWorkspacePath } from "./workspace-path.js";

/** Most image hashes remembered per file; the oldest go first. */
export const MAX_ENTRIES_PER_FILE = 500;

export interface ImageDimensions {
  width: number;
  height: number;
}

/** Set when the relay shrank an upload: what the source was and what Figma received. */
export interface ImageResize {
  originalSize: ImageDimensions;
  finalSize: ImageDimensions;
}

/** One stored upload. `generation` tells two uploads apart even when Figma gave the same hash. */
export interface CacheEntry {
  hash: string;
  resize?: ImageResize;
  generation: number;
}

/**
 * Remembers the image hash Figma gave each uploaded source, per file. A hash can go stale (the
 * file closed, the image was dropped), so a hit is only a hint: the plugin answers
 * `image-missing` and the caller resends.
 */
export class ImageCache {
  private readonly files = new Map<string, Map<string, CacheEntry>>();
  private nextGeneration = 1;

  entry(fileKey: string, key: string): Readonly<CacheEntry> | undefined {
    return this.files.get(fileKey)?.get(key);
  }

  set(fileKey: string, key: string, hash: string, resize?: ImageResize): void {
    const entries = this.files.get(fileKey) ?? new Map<string, CacheEntry>();
    this.files.set(fileKey, entries);
    // Delete first so a refreshed entry counts as the newest.
    entries.delete(key);
    entries.set(key, { hash, ...(resize && { resize }), generation: this.nextGeneration++ });
    if (entries.size > MAX_ENTRIES_PER_FILE) entries.delete(entries.keys().next().value!);
  }

  /** Drop an entry only while it is still that upload: another call may have stored a fresh one. */
  forgetEntry(fileKey: string, key: string, generation: number): void {
    if (this.entry(fileKey, key)?.generation === generation) this.files.get(fileKey)!.delete(key);
  }

  forgetFile(fileKey: string): void {
    this.files.delete(fileKey);
  }
}

/** An image source with its cache key; `load` produces the base64 bytes to upload. */
export interface ResolvedImageSource {
  key: string;
  load: () => Promise<string>;
}

/**
 * Work out a source's cache key. A local path is contained and checked here, before any cache
 * lookup, so one outside the working directory is refused even if it was uploaded before.
 */
export async function resolveImageSource(
  source: string,
  workspaceRoot: string,
  fetchImage: (url: string) => Promise<Uint8Array> = fetchImageBytes
): Promise<ResolvedImageSource> {
  if (/^https?:\/\//i.test(source)) {
    return {
      key: `url:${source}`,
      load: async () => Buffer.from(await fetchImage(source)).toString("base64"),
    };
  }
  const base64 = source.match(/^data:.*?;base64,(.+)$/)?.[1];
  if (base64) {
    const digest = createHash("sha256").update(Buffer.from(base64, "base64")).digest("hex");
    return { key: `data:${digest}`, load: async () => base64 };
  }

  const file = await resolveWorkspacePath(workspaceRoot, source, "image source");
  const info = await stat(file);
  if (!info.isFile()) throw new Error(`Image source is not a regular file: ${source}`);
  const tooBig = () => `Image exceeds ${MAX_IMAGE_BYTES} bytes`;
  if (info.size > MAX_IMAGE_BYTES) throw new Error(tooBig());
  return {
    key: `path:${file}|${info.mtimeMs}|${info.size}`,
    load: async () => {
      const { bytes } = await readWorkspaceFile(workspaceRoot, source, {
        maxBytes: MAX_IMAGE_BYTES,
        refusals: imageRefusals(source, workspaceRoot, "image source", tooBig),
      });
      return Buffer.from(bytes).toString("base64");
    },
  };
}
