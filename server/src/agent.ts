/**
 * The MCP client's own name (`clientInfo.name`), shown in the plugin panel ("Claude Code is
 * working") and used for nothing else. It is untrusted text.
 */

export const AGENT_NAME_MAX = 64;

/** Control, zero-width, direction, separator and other characters that hide or reorder text. */
const HIDDEN_RANGES = [
  [0x0000, 0x001f],
  [0x007f, 0x009f],
  [0x00ad, 0x00ad],
  [0x061c, 0x061c],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x2069],
  [0xfeff, 0xfeff],
];

const isVisible = (char: string): boolean =>
  !HIDDEN_RANGES.some(([from, to]) => char.codePointAt(0)! >= from && char.codePointAt(0)! <= to);

/** A trimmed, visible name of at most AGENT_NAME_MAX characters (code points), or undefined. */
export function cleanAgentName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const visible = Array.from(raw).filter(isVisible).join("").trim();
  return Array.from(visible).slice(0, AGENT_NAME_MAX).join("") || undefined;
}
