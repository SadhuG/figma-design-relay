import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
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
 * Writes a file inside `root`, replacing one already there. The bytes land in a new temporary
 * file beside it first, so a failed write leaves the old file whole, and the rename swaps the
 * name itself, so a link at the destination is replaced, never written through.
 *
 * The temporary file's real place is checked before the rename. A folder swapped for an outside
 * link before that check is refused; one swapped after it has no temporary file to rename, so
 * the rename fails. Either way a file outside `root` is not replaced.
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
  const temp = path.join(folder, `.${path.basename(outputPath)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, bytes, { flag: "wx" });
    // Not resolveWorkspacePath: it accepts a path that is missing, and this file must be there.
    if (!isInsideWorkspace(await realpath(root), await realpath(temp))) {
      throw new Error(
        `outputPath now resolves outside the MCP server working directory (${root}). Choose a path inside the workspace.`
      );
    }
    await rename(temp, outputPath);
  } catch (err) {
    await unlink(temp).catch(() => {});
    throw err;
  }
}
