import { readdir, realpath } from "node:fs/promises";
import path from "node:path";

const IGNORED_DIRECTORIES = new Set(
  "node_modules .git dist build out .next .turbo coverage".split(" ")
);

/** Far above any project, far below a home folder, where some MCP clients start their servers. */
const MAX_DIRECTORIES = 10_000;

/**
 * Every file under `root` whose name is accepted, as its real path and workspace-relative POSIX
 * path, but never one a link takes outside `root`.
 */
export async function* walkWorkspace(
  root: string,
  accept: (name: string) => boolean,
  maxDirectories = MAX_DIRECTORIES
): AsyncGenerator<{ file: string; relative: string }> {
  const base = await realpath(root);
  let entered = 0;
  async function* walk(dir: string): ReturnType<typeof walkWorkspace> {
    if (++entered > maxDirectories) {
      throw new Error(
        `The MCP server's working directory (${base}) holds more than ${maxDirectories} directories, so it is not a project. Start the server from your project root to use Code Connect.`
      );
    }
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) yield* walk(full);
      } else if (accept(entry.name)) {
        const file = await realpath(full).catch(() => "");
        if (!file.startsWith(base + path.sep)) continue;
        yield { file, relative: path.relative(base, full).split(path.sep).join("/") };
      }
    }
  }
  yield* walk(base);
}

/** Workspace-relative paths of every Code Connect file, sorted. */
export async function discoverCodeConnectFiles(root: string, maxDirectories?: number) {
  const accept = (name: string) => /\.figma\.(ts|tsx|js|jsx)$/.test(name);
  const found: string[] = [];
  for await (const { relative } of walkWorkspace(root, accept, maxDirectories)) {
    found.push(relative);
  }
  return found.sort();
}
