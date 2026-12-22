// The relay's own module (not upstream): the text a ::before/::after's computed `content` draws,
// so getBoundingClientRectPseudo can measure a stand-in that holds the same text.

const HEX = /[0-9a-f]/i;
const SPACE = /\s/;

/**
 * The text of a computed `content` value: its quoted strings joined, with CSS escapes decoded.
 * Strings inside a function (`url("…")`, `counter(…, "…")`) and alternative text after a
 * top-level `/` draw nothing here; `counter()`, `attr()`, quotes and images add no text, though
 * the pseudo-element still has a box. `none`, `normal` and `""` give "".
 */
export function pseudoContentText(content: string | undefined): string {
  if (!content) return "";
  let text = "";
  let depth = 0;
  let i = 0;
  while (i < content.length) {
    const ch = content[i];
    if (ch === '"' || ch === "'") {
      const { value, end } = readString(content, i);
      if (depth === 0) text += value;
      i = end;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "/" && depth === 0) break;
    i += 1;
  }
  return text;
}

/** The string opening at `start` (a quote), decoded, and the index just after it. */
function readString(source: string, start: number): { value: string; end: number } {
  const quote = source[start];
  let value = "";
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === quote) return { value, end: i + 1 };
    if (ch !== "\\") {
      value += ch;
      i += 1;
      continue;
    }
    // An escape: up to six hex digits (a code point, then one optional space), or any other
    // character as itself. A backslash before a newline continues the string.
    i += 1;
    if (i >= source.length) break;
    let hex = "";
    while (hex.length < 6 && i < source.length && HEX.test(source[i])) hex += source[i++];
    if (hex) {
      const code = parseInt(hex, 16);
      const valid = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
      value += valid ? String.fromCodePoint(code) : "�";
      if (i < source.length && SPACE.test(source[i])) i += 1;
    } else {
      if (source[i] !== "\n") value += source[i];
      i += 1;
    }
  }
  return { value, end: source.length };
}
