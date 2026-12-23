import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { fetchImageBytes, MAX_IMAGE_BYTES } from "./image-fetch.js";
import { readImageFile } from "./image-source.js";
import { nodeFs } from "./svg.js";
import { resolveWorkspacePath } from "./workspace-path.js";

/** Most image hashes remembered per file; the oldest go first. */
export const MAX_ENTRIES_PER_FILE = 500;

/** Pixel size of an image. */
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

export interface ImageKeyInput {
  path?: string;
  mtimeMs?: number;
  size?: number;
  url?: string;
  bytes?: Uint8Array;
}

/**
 * Remembers the image hash Figma gave each uploaded source, per file, so the same source is
 * uploaded once per file per relay session. A hash can go stale (the file closed, the image was
 * dropped), so a hit is only a hint: the plugin answers `image-missing` and the caller resends.
 */
export class ImageCache {
  private readonly files = new Map<string, Map<string, CacheEntry>>();
  private nextGeneration = 1;

  /** A cache key for a source, computed without uploading anything. */
  key(source: ImageKeyInput): string {
    if (source.path !== undefined) {
      return `path:${source.path}|${source.mtimeMs ?? ""}|${source.size ?? ""}`;
    }
    if (source.url !== undefined) return `url:${source.url}`;
    if (source.bytes !== undefined) {
      return `data:${createHash("sha256").update(source.bytes).digest("hex")}`;
    }
    throw new Error("An image cache key needs a path, a url or bytes");
  }

  get(fileKey: string, key: string): string | undefined {
    return this.files.get(fileKey)?.get(key)?.hash;
  }

  /** The stored upload itself, with its generation, for a compare-and-delete later. */
  entry(fileKey: string, key: string): Readonly<CacheEntry> | undefined {
    return this.files.get(fileKey)?.get(key);
  }

  /** The sizes recorded when the upload was shrunk; absent for an image that fit as it was. */
  resizeOf(fileKey: string, key: string): ImageResize | undefined {
    return this.files.get(fileKey)?.get(key)?.resize;
  }

  set(fileKey: string, key: string, hash: string, resize?: ImageResize): void {
    let entries = this.files.get(fileKey);
    if (!entries) {
      entries = new Map();
      this.files.set(fileKey, entries);
    }
    // Delete first so a refreshed entry counts as the newest.
    entries.delete(key);
    const generation = this.nextGeneration++;
    entries.set(key, resize ? { hash, resize, generation } : { hash, generation });
    while (entries.size > MAX_ENTRIES_PER_FILE) {
      const oldest = entries.keys().next().value as string;
      entries.delete(oldest);
    }
  }

  /**
   * Drop an entry Figma no longer knows, but only while it is still that same upload: a
   * concurrent call may already have stored a fresh one, which must stay, even when Figma gave
   * it the same hash.
   */
  forgetEntry(fileKey: string, key: string, generation: number): void {
    const entries = this.files.get(fileKey);
    if (entries?.get(key)?.generation === generation) entries.delete(key);
  }

  /** Whether any file has an entry. */
  hasEntries(): boolean {
    return this.files.size > 0;
  }

  /** Drop everything remembered for a file, for example when its plugin socket closes. */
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
 * Work out what kind of source this is and its cache key. A local path is contained in the
 * working directory and statted here, before any cache lookup, so a path outside it is refused
 * whether or not it was uploaded before. Nothing is downloaded or read until `load` runs, except
 * a data URI, whose bytes are already in hand.
 */
export async function resolveImageSource(
  source: string,
  workspaceRoot: string,
  cache: ImageCache,
  fetchImage: (url: string) => Promise<Uint8Array> = fetchImageBytes
): Promise<ResolvedImageSource> {
  if (/^https?:\/\//i.test(source)) {
    return {
      key: cache.key({ url: source }),
      load: async () => Buffer.from(await fetchImage(source)).toString("base64"),
    };
  }

  const dataUrlMatch = source.match(/^data:.*?;base64,(.+)$/);
  if (dataUrlMatch) {
    const base64 = dataUrlMatch[1];
    return {
      key: cache.key({ bytes: Buffer.from(base64, "base64") }),
      load: async () => base64,
    };
  }

  const resolvedPath = await resolveWorkspacePath(workspaceRoot, source, "image source");
  const info = await stat(resolvedPath);
  if (!info.isFile()) {
    throw new Error(`Image source is not a regular file: ${source}`);
  }
  if (info.size > MAX_IMAGE_BYTES) {
    throw new Error(`Image exceeds ${MAX_IMAGE_BYTES} bytes`);
  }
  return {
    key: cache.key({ path: resolvedPath, mtimeMs: info.mtimeMs, size: info.size }),
    load: async () => {
      const { bytes } = await readImageFile(
        source,
        workspaceRoot,
        nodeFs,
        undefined,
        "image source"
      );
      if (bytes.length > MAX_IMAGE_BYTES) {
        throw new Error(`Image exceeds ${MAX_IMAGE_BYTES} bytes`);
      }
      return Buffer.from(bytes).toString("base64");
    },
  };
}
