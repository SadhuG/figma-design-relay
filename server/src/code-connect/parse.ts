import path from "node:path";

export interface Mapping {
  /** As written in code, e.g. `Button` or `Icons.Search`. */
  component: string;
  fileKey: string;
  nodeId: string;
  /** Workspace-relative path of the file declaring the mapping. */
  source: string;
  /** Workspace-relative for a relative import, else as written; absent when not imported. */
  importPath?: string;
  /** Prop names in the options object, in source order. */
  props: string[];
}

export interface ParseResult {
  mappings: Mapping[];
  /** One message per call the scanner could not read: unsaid, its component reads as unmapped. */
  errors: string[];
}

/** The file key and colon-form node id in a Figma URL, or null when it names no node. */
export function parseFigmaUrl(url: string): { fileKey: string; nodeId: string } | null {
  if (!URL.canParse(url)) return null;
  const { hostname, pathname, searchParams } = new URL(url);
  const fileKey = /^\/(?:design|file|board|slides)\/([A-Za-z0-9]+)/.exec(pathname)?.[1];
  const nodeId = searchParams.get("node-id")?.replace(/-/g, ":") ?? "";
  if (!fileKey || !/(^|\.)figma\.com$/.test(hostname) || !/^\d+:\d+$/.test(nodeId)) return null;
  return { fileKey, nodeId };
}

export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether `text` holds `name` as a whole identifier. */
export const identifier = (name: string): string =>
  String.raw`(?:^|[^\w$])${escapeRegExp(name)}(?:[^\w$]|$)`;

const LITERALS = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|(["'`])((?:\\[\s\S]|(?!\1)[^\\])*)(\1?)/g;

/** Blank out comments and string contents, so a scan sees only structure at the same indices. */
const maskLiterals = (source: string): string => {
  const blank = (text: string) => text.replace(/[^\n]/g, " ");
  return source.replace(LITERALS, (all, quote?: string, body = "", close = "") =>
    quote ? quote + blank(body) + close : blank(all)
  );
};

type Span = [from: number, to: number];

/** From an opening bracket: the index of its match (or -1), and the spans between its commas. */
function readBrackets(mask: string, open: number): { close: number; items: Span[] } {
  const items: Span[] = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < mask.length; i++) {
    if ("([{".includes(mask[i])) depth++;
    else if (")]}".includes(mask[i])) {
      if (--depth === 0) return { close: i, items: [...items, [start, i]] };
    } else if (mask[i] === "," && depth === 1) {
      items.push([start, i]);
      start = i + 1;
    }
  }
  return { close: -1, items };
}

/** The names in `props: { ... }` inside the options object. */
function readProps(source: string, mask: string, [from, to]: Span): string[] {
  const key = mask.slice(from, to).search(/\bprops\s*:/);
  const brace = key === -1 ? -1 : mask.indexOf("{", from + key);
  if (brace === -1 || brace >= to) return [];
  const { close, items } = readBrackets(mask, brace);
  if (close === -1) return [];
  return items.flatMap(([start, end]) => {
    const colon = mask.slice(start, end).indexOf(":");
    const name = colon === -1 ? "" : source.slice(start, start + colon).trim();
    const quoted = /^(["'])(.*)\1$/.exec(name);
    if (quoted) return [quoted[2]];
    return /^[A-Za-z_$][\w$]*$/.test(name) ? [name] : [];
  });
}

/** Where the component (`Icons` for `Icons.Search`) is imported from. */
function readImportPath(source: string, mask: string, component: string, file: string) {
  const named = new RegExp(identifier(component.split(".")[0]));
  for (const match of source.matchAll(/\bimport\s+([^;]*?)\s+from\s+["']([^"']+)["']/g)) {
    const [, names, specifier] = match;
    if (mask[match.index] !== "i" || !named.test(names)) continue;
    if (!specifier.startsWith(".")) return specifier;
    return path.posix.join(path.posix.dirname(file), specifier);
  }
  return undefined;
}

/** `figma.connect(` or `figma.connect<Props>(`. */
const CALL = /\bfigma\s*\.\s*connect\s*(?:<[^()]*?>\s*)?\(/g;

/** Drop comments without tracking strings, so the count can't be fooled the way the mask can. */
const stripComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

/** Every `figma.connect(...)` mapping in one Code Connect file. */
export function parseCodeConnect(source: string, file: string): ParseResult {
  const mask = maskLiterals(source);
  const mappings: Mapping[] = [];
  const errors: string[] = [];
  let seen = 0;
  let resume = 0;
  for (const match of mask.matchAll(CALL)) {
    if (match.index < resume) continue;
    seen++;
    const at = `${file}:${source.slice(0, match.index).split("\n").length}`;
    const { close, items } = readBrackets(mask, match.index + match[0].length - 1);
    if (close === -1) {
      errors.push(
        `${at} — unterminated figma.connect(...) call; the rest of the file was not read. An apostrophe in JSX text (Don't) is the usual cause — write it as &apos;.`
      );
      return { mappings, errors };
    }
    const [component = "", urlText = ""] = items.map(([from, to]) => source.slice(from, to).trim());
    const url = /["'`]([^"'`]+)["'`]/.exec(urlText)?.[1];
    if (!component || !url) {
      errors.push(
        `${at} — could not read the component and URL arguments; expected figma.connect(Component, "https://figma.com/design/...?node-id=1-2", { ... })`
      );
      continue;
    }
    const target = parseFigmaUrl(url);
    if (!target) {
      errors.push(`${at} — "${url}" is not a Figma node URL`);
      continue;
    }
    const importPath = readImportPath(source, mask, component, file);
    mappings.push({
      component,
      ...target,
      source: file,
      props: items[2] ? readProps(source, mask, items[2]) : [],
      ...(importPath && { importPath }),
    });
    resume = close;
  }
  // A quote inside a regex literal or JSX text opens a phantom string that hides later calls.
  const expected = stripComments(source).match(CALL)?.length ?? 0;
  if (expected > seen) {
    errors.push(
      `${file} — ${expected - seen} of ${expected} figma.connect calls could not be located and are missing from the mappings. A quote inside a regex literal or JSX text (Don't) usually causes this — write it as &apos; or move the regex out of the file.`
    );
  }
  return { mappings, errors };
}
