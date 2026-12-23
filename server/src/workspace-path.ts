import type { Stats } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

/** Checks a path component boundary, including Windows drive and case rules. */
export function isInsideWorkspace(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === "ENOENT";

/** Resolve links in existing ancestors before a caller creates or reads anything. */
export async function resolveWorkspacePath(
  root: string,
  input: string,
  label: string,
  advice = "Choose a path inside the workspace."
): Promise<string> {
  const base = await realpath(root);
  const target = path.resolve(base, input);
  const check = (candidate: string) => {
    if (isInsideWorkspace(base, candidate)) return;
    throw new Error(
      `${label} resolves outside the MCP server working directory (${base}). ${advice}`
    );
  };
  check(target);
  for (let ancestor = target; ; ancestor = path.dirname(ancestor)) {
    try {
      check(await realpath(ancestor));
      return target;
    } catch (err) {
      if (!isMissing(err) || path.dirname(ancestor) === ancestor) throw err;
      // ENOENT can also mean a dangling link, which a write would follow out unchecked.
      const entry = await lstat(ancestor).catch((statError) => {
        if (!isMissing(statError)) throw statError;
      });
      if (entry?.isSymbolicLink()) {
        throw new Error(
          `${label} contains an unresolved symbolic link. Choose a path inside the workspace without dangling links.`
        );
      }
    }
  }
}

/** The filesystem calls a bounded read makes, so tests can stand in for a file. */
export interface WorkspaceFs {
  realpath(target: string): Promise<string>;
  stat(target: string): Promise<Stats>;
  open(target: string): Promise<{
    stat(): Promise<Stats>;
    read(
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number | null
    ): Promise<{ bytesRead: number }>;
    close(): Promise<void>;
  }>;
}

/** The caller's words for each refusal. */
export interface ReadRefusals {
  outside(root: string): string;
  notFound: string;
  notFile: string;
  tooBig(size: number): string;
  changed(when: "opened" | "read"): string;
}

/**
 * Read a workspace file of at most `maxBytes` through one descriptor. Links are resolved and
 * checked before the open, and the file's identity against the path after the open and after the
 * read, so a file or folder swapped, or grown, in between is refused. (Node has no openat, so a
 * swap and swap-back around the read itself can't be ruled out.) With `headBytes`, only that many
 * bytes from the start are read; `size` is the whole file's.
 */
export async function readWorkspaceFile(
  root: string,
  input: string,
  options: {
    maxBytes: number;
    refusals: ReadRefusals;
    headBytes?: number;
    fs?: WorkspaceFs;
  }
): Promise<{ bytes: Uint8Array; size: number }> {
  const { maxBytes, refusals, headBytes = Infinity, fs = fsPromises } = options;
  const base = await fs.realpath(path.resolve(root));
  const lexical = path.resolve(base, input);
  const orRefuse = <T>(work: Promise<T>, message: string): Promise<T> =>
    work.catch(() => {
      throw new Error(message);
    });
  const contained = (candidate: string): string => {
    if (!isInsideWorkspace(base, candidate)) throw new Error(refusals.outside(base));
    return candidate;
  };
  const checked = (info: Stats): Stats => {
    if (!info.isFile()) throw new Error(refusals.notFile);
    if (info.size > maxBytes) throw new Error(refusals.tooBig(info.size));
    return info;
  };
  contained(lexical);
  const real = contained(await orRefuse(fs.realpath(lexical), refusals.notFound));
  checked(await orRefuse(fs.stat(real), refusals.notFound));
  const file = await orRefuse(fs.open(real), refusals.notFile);
  try {
    const opened = checked(await file.stat());
    const unchanged = async (when: "opened" | "read") => {
      const changed = refusals.changed(when);
      const now = contained(await orRefuse(fs.realpath(lexical), changed));
      const info = await orRefuse(fs.stat(now), changed);
      const same = info.dev === opened.dev && info.ino === opened.ino;
      if (!same || info.size !== opened.size || info.mtimeMs !== opened.mtimeMs) {
        throw new Error(changed);
      }
    };
    await unchanged("opened");
    // One byte past the reported size tells a file that grew.
    const buffer = new Uint8Array(Math.min(opened.size + 1, headBytes));
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await file.read(buffer, filled, buffer.length - filled, null);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    if (filled > opened.size) throw new Error(refusals.changed("read"));
    await unchanged("read");
    return { bytes: buffer.subarray(0, filled), size: opened.size };
  } finally {
    await file.close();
  }
}
