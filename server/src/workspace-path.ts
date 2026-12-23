import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, mkdir, open, realpath, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";

/** Checks a path component boundary, including Windows drive and case rules. */
export function isInsideWorkspace(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Resolve links in existing ancestors before a caller creates or reads anything. */
export async function resolveWorkspacePath(
  root: string,
  input: string,
  label: string
): Promise<string> {
  const base = await realpath(root);
  const target = path.resolve(base, input);
  const check = (candidate: string) => {
    if (!isInsideWorkspace(base, candidate)) {
      throw new Error(
        `${label} resolves outside the MCP server working directory (${base}). Choose a path inside the workspace.`
      );
    }
  };
  check(target);
  let ancestor = target;
  for (;;) {
    try {
      check(await realpath(ancestor));
      return target;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      // ENOENT can also mean a dangling link. Do not walk past a link whose
      // destination cannot be validated; writes would otherwise follow it.
      const entry = await lstat(ancestor).catch((statError: NodeJS.ErrnoException) => {
        if (statError.code !== "ENOENT") throw statError;
        return null;
      });
      if (entry?.isSymbolicLink()) {
        throw new Error(
          `${label} contains an unresolved symbolic link. Choose a path inside the workspace without dangling links.`
        );
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw err;
      ancestor = parent;
    }
  }
}

/**
 * Compares filesystem identities rather than path strings. Node exposes the
 * device and inode/file-index values through Stats on both POSIX and Windows.
 */
export function isSameFile(opened: Stats, current: Stats): boolean {
  return opened.dev === current.dev && opened.ino === current.ino;
}

/**
 * Writes a file inside `root`, replacing one already there and keeping its permissions. The
 * bytes land in a new temporary file beside it first, so a failed write leaves the old file
 * whole, and the rename swaps the name itself, so a link at the destination is replaced, never
 * written through.
 *
 * The temporary file is opened empty, and gets its bytes only once the open file itself proves
 * to be the one inside `root`. A folder swapped for an outside link before that is refused; one
 * swapped after it has no temporary file to rename, so the rename fails.
 */
export async function replaceWorkspaceFile(
  root: string,
  outputPath: string,
  bytes: Uint8Array
): Promise<void> {
  const existing = await stat(outputPath).catch(() => undefined);
  if (existing?.isDirectory()) {
    throw new Error(
      `outputPath must name a file, such as out/result.png; ${outputPath} is a folder.`
    );
  }
  const folder = path.dirname(outputPath);
  await mkdir(folder, { recursive: true });
  // Not named after the target, whose name may already be as long as the filesystem allows.
  const temp = path.join(folder, `.relay-${randomUUID()}.tmp`);
  const mode = existing && existing.mode & 0o777;
  try {
    const file = await open(temp, "wx", mode);
    try {
      const real = await realpath(temp);
      if (
        !isInsideWorkspace(await realpath(root), real) ||
        !isSameFile(await file.stat(), await stat(real))
      ) {
        throw new Error(
          `outputPath now resolves outside the MCP server working directory (${root}). Choose a path inside the workspace.`
        );
      }
      await file.writeFile(bytes);
      // The process's umask may have narrowed the mode given to open.
      if (mode !== undefined) await file.chmod(mode);
    } finally {
      await file.close();
    }
    await rename(temp, outputPath);
  } catch (err) {
    await unlink(temp).catch(() => {});
    throw err;
  }
}
