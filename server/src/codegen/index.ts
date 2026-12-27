import { toCss } from "./css.js";
import { toReact, type CodegenOptions } from "./react.js";
import type { SerializedNode } from "./tokens.js";

export type CodeFormat = "react" | "html" | "css" | "json";

/** The React output with the four things HTML writes differently. */
export const toHtml = (node: SerializedNode, options?: CodegenOptions): string =>
  toReact(node, options)
    .replace(/className=/g, "class=")
    .replace(/style=\{\{\s*([a-zA-Z]+):\s*"([^"]*)"\s*\}\}/g, 'style="$1: $2"')
    .replace(/^(\s*)<(?!img\b)([A-Za-z][\w.:-]*)([^>\n]*?)\s*\/>$/gm, "$1<$2$3></$2>")
    .replace(/\{\/\*\s*(.*?)\s*\*\/\}/g, "<!-- $1 -->");

/** A tree as reference code in the requested format. */
export function generateCode(
  node: SerializedNode,
  format: CodeFormat,
  options?: CodegenOptions
): string {
  switch (format) {
    case "react":
      return toReact(node, options);
    case "html":
      return toHtml(node, options);
    case "css":
      return toCss(node);
    case "json":
      return JSON.stringify(node, null, 2);
    default:
      throw new Error(`Unsupported format "${format}". Supported formats: react, html, css, json.`);
  }
}
