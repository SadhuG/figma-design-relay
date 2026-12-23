import { MAX_SVG_BYTES } from "./schema.js";
import { readWorkspaceFile, type WorkspaceFs } from "./workspace-path.js";

const TOO_LARGE = `SVG source exceeds the ${MAX_SVG_BYTES} byte bridge limit. Simplify or split the SVG and retry.`;

const PROLOG_TOKENS = /"[^"]*"|'[^']*'|<!--[\s\S]*?-->|<!--|["'[\]>]/g;

/** The end of a DOCTYPE, whose quoted values, comments and subset may hold a ">"; or -1. */
function doctypeEnd(text: string): number {
  let depth = 0;
  for (const { 0: token, index } of text.matchAll(PROLOG_TOKENS)) {
    if (token === "[") depth++;
    else if (token === "]") depth--;
    else if (token === ">" && depth === 0) return index + 1;
    if (depth < 0 || token === '"' || token === "'" || token === "<!--") return -1;
  }
  return -1;
}

/** The text after what may come before a root element; "" when that never ends. */
export function afterProlog(source: string): string {
  let rest = source.replace(/^\uFEFF/, "").trimStart();
  for (;;) {
    let end: number;
    if (rest.startsWith("<!--")) end = rest.indexOf("-->", 4) + 3;
    else if (rest.startsWith("<?")) end = rest.indexOf("?>", 2) + 2;
    else if (/^<!doctype/i.test(rest)) end = doctypeEnd(rest);
    else return rest;
    if (end < 4) return "";
    rest = rest.slice(end).trimStart();
  }
}

/**
 * create_svg's source: inline markup, or a file inside the working directory. Only a cheap check
 * for a clear error; Figma's importer is the parser. URLs are never fetched.
 */
export async function loadSvgSource(
  source: string,
  workspaceRoot: string,
  fs?: WorkspaceFs
): Promise<string> {
  let svgText = source;
  // File paths never start with "<".
  if (!/^\uFEFF?\s*</.test(source)) {
    if (/^\s*(?:[a-z][a-z0-9+.-]*:\/\/|data:)/i.test(source)) {
      throw new Error(
        "create_svg takes SVG markup or a workspace file path; URLs and data URIs are not fetched. Save the SVG inside the MCP server working directory, or pass its markup."
      );
    }
    const { bytes } = await readWorkspaceFile(workspaceRoot, source, {
      maxBytes: MAX_SVG_BYTES,
      fs,
      refusals: {
        outside: (root) =>
          `SVG source must be inside the MCP server working directory (${root}). Copy the file into the workspace and pass a path relative to it.`,
        notFound: `SVG source not found: ${source}. Pass a path relative to the MCP server working directory, or the SVG markup itself.`,
        notFile: `SVG source is not a readable regular file: ${source}`,
        tooBig: () => TOO_LARGE,
        changed: (when) => `SVG source changed while it was being ${when}: ${source}`,
      },
    });
    svgText = new TextDecoder("utf-8").decode(bytes);
  }
  if (Buffer.byteLength(svgText, "utf8") > MAX_SVG_BYTES) throw new Error(TOO_LARGE);
  if (!/^<svg[\s/>]/.test(afterProlog(svgText))) {
    throw new Error(
      "SVG source must begin with an <svg> element (after an optional XML declaration, comments or DOCTYPE)."
    );
  }
  return svgText;
}
