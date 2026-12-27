import { readFile } from "node:fs/promises";
import { walkWorkspace } from "./discover.js";

export interface ExportedComponent {
  name: string;
  /** Workspace-relative POSIX path. */
  source: string;
}

export interface Suggestion {
  component: string;
  source: string;
  /** 0-1; higher is a stronger match. */
  score: number;
  /** Why it was proposed, so it can be rejected on sight. */
  evidence: string;
}

/** `Button/Primary`, `icon button` and `IconButton` in one form. */
const normalise = (name: string): string =>
  name
    .split("/")[0]
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");

/** The likeliest exported components for a Figma component's name, strongest first. */
export function scoreCandidates(figmaName: string, exports: ExportedComponent[]): Suggestion[] {
  const target = normalise(figmaName);
  if (target === "") return [];
  return exports
    .flatMap(({ name, source }) => {
      const own = normalise(name);
      if (!own.startsWith(target) && !target.startsWith(own)) return [];
      const [short, long] = [own.length, target.length].sort((a, b) => a - b);
      const exact = own === target;
      const score = exact ? 1 : 0.5 + (short / long) * 0.4;
      const evidence = `${exact ? "exact name match for" : "name prefix overlap with"} "${figmaName}"`;
      return [{ component: name, source, score, evidence }];
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
}

/** Exported, capitalised identifiers in the workspace's source files. */
export async function findExportedComponents(root: string): Promise<ExportedComponent[]> {
  const accept = (name: string) =>
    /\.(ts|tsx|js|jsx)$/.test(name) && !/\.figma\.|\.test\./.test(name);
  const found: ExportedComponent[] = [];
  for await (const { file, relative } of walkWorkspace(root, accept)) {
    const source = await readFile(file, "utf8").catch(() => "");
    const exported = /export\s+(?:default\s+)?(?:const|function|class)\s+([A-Z][\w$]*)/g;
    for (const [, name] of source.matchAll(exported)) found.push({ name, source: relative });
  }
  return found;
}
