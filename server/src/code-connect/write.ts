import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveWorkspacePath } from "../workspace-path.js";
import { buildCodeConnectIndex } from "./index.js";
import { identifier, parseCodeConnect, parseFigmaUrl } from "./parse.js";

export interface MappingInput {
  component: string;
  /** Relative to the mapping file. */
  importPath: string;
  url: string;
  props: string[];
}

/** `Icons.Search` is imported as `Icons`. */
const importName = (component: string): string => component.split(".")[0];

const importLine = ({ component, importPath }: MappingInput): string =>
  `import { ${importName(component)} } from ${JSON.stringify(importPath)};`;

/** Props are stubbed as strings: a wrong guess is harder to spot than a plain placeholder. */
function renderCall({ component, url, props }: MappingInput): string {
  const stubs = props.map((prop) => {
    const name = JSON.stringify(prop);
    return `    ${/^[A-Za-z_$][\w$]*$/.test(prop) ? prop : name}: figma.string(${name}),\n`;
  });
  const block = stubs.length > 0 ? `  props: {\n${stubs.join("")}  },\n` : "";
  return `figma.connect(${component}, ${JSON.stringify(url)}, {
${block}  example: (props) => <${component} {...props} />,
});
`;
}

export const renderMappingFile = (input: MappingInput): string =>
  `import figma from "@figma/code-connect";\n${importLine(input)}\n\n${renderCall(input)}`;

/**
 * Create a mapping file inside the workspace, or extend one. A node mapped anywhere already is
 * refused, as two mappings make the answer ambiguous, and so is a file with a call the parser
 * can't read, which could hide one.
 */
export async function writeMapping(
  root: string,
  input: MappingInput & { file: string }
): Promise<{ file: string; created: boolean }> {
  const label = `file "${input.file}"`;
  if (!/\.figma\.(tsx|jsx)$/.test(input.file)) {
    throw new Error(
      `${label} must end in .figma.tsx or .figma.jsx — the mapping's example is JSX.`
    );
  }
  const base = await realpath(root);
  const contain = (candidate = input.file) =>
    resolveWorkspacePath(
      base,
      candidate,
      label,
      "Code Connect mappings must live in the workspace so they can be committed."
    );
  const target = path.resolve(base, input.file);
  // A plain write would follow a link, even one to a file that does not exist yet.
  // Its folder is checked first, so that a path outside is never looked at.
  await contain(path.dirname(target));
  if ((await lstat(target).catch(() => undefined))?.isSymbolicLink()) {
    throw new Error(`${label} is a link. Write mappings to a regular file inside the workspace.`);
  }
  await contain();
  const relative = path.relative(base, target).split(path.sep).join("/");

  const wanted = parseFigmaUrl(input.url);
  if (!wanted) throw new Error(`"${input.url}" is not a Figma node URL.`);
  const mapped = (await buildCodeConnectIndex(base)).lookup(wanted.nodeId, wanted.fileKey);
  if (mapped) {
    throw new Error(
      `Node ${wanted.nodeId} is already mapped to ${mapped.component} in ${mapped.source}. Edit that figma.connect call rather than adding a second one.`
    );
  }

  const existing = await readFile(target, "utf8").catch(() => null);
  if (existing === null) {
    await mkdir(path.dirname(target), { recursive: true });
    await contain();
    await writeFile(target, renderMappingFile(input), { flag: "wx" });
    return { file: relative, created: true };
  }
  await contain();
  const { errors } = parseCodeConnect(existing, relative);
  if (errors.length > 0) {
    throw new Error(
      `${relative} has figma.connect calls this server could not read, so a duplicate could go unnoticed. Fix them first:\n${errors.join("\n")}`
    );
  }

  let next = existing.trimEnd();
  const name = identifier(importName(input.component));
  if (!new RegExp(String.raw`\bimport\s[^;]*?${name}[^;]*?\sfrom\s`, "m").test(next)) {
    // After the last import statement, which may span lines; at the top when there is none.
    const last = [...next.matchAll(/^import\s[^;]*?from\s+["'][^"']+["'];?/gm)].at(-1);
    const end = last ? last.index + last[0].length : 0;
    next = last
      ? `${next.slice(0, end)}\n${importLine(input)}${next.slice(end)}`
      : `${importLine(input)}\n${next}`;
  }
  await writeFile(target, `${next}\n\n${renderCall(input)}`);
  return { file: relative, created: false };
}
