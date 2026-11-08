/**
 * Plain next steps for Figma errors agents keep tripping over (R-GUIDE-03). Figma's own text is
 * always kept; the hint is appended under it. Added in the plugin, where the message starts, so
 * the leader and its followers show the same text.
 */

export interface ErrorHint {
  match: RegExp;
  hint: (m: RegExpMatchArray) => string;
}

export const ERROR_HINTS: ReadonlyArray<ErrorHint> = [
  {
    match: /object is not extensible/,
    hint: () =>
      "That property does not exist on this layer type; check node.type (text has no padding).",
  },
  {
    match: /Limited to (\d+) modes? only/,
    hint: (m) =>
      `The file's Figma plan allows ${m[1]} modes per collection. Use a second collection, or upgrade.`,
  },
  {
    match: /Cannot call with documentAccess: dynamic-page/,
    hint: () => "Use the ...Async version named in the message.",
  },
  {
    match: /does not satisfy the allowedDomains/,
    hint: () => "Scripts cannot fetch web images. Call create_image with the URL instead.",
  },
  {
    match: /Image is too large/,
    hint: () =>
      "Figma's limit is 4096 px per side. Resize first, or let create_image downscale it.",
  },
  {
    match: /unloaded font "([^"]+)"/,
    hint: (m) => `Load that font first (figma.loadFontAsync for ${m[1]}), or pass it in fonts.`,
  },
];

const MARKER = "Next step:";

/** Appends the first matching row's hint to the message; unknown or already-hinted text is returned as is. */
export function withHint(message: string): string {
  if (message.includes(MARKER)) return message;
  for (const row of ERROR_HINTS) {
    const m = message.match(row.match);
    if (m) return `${message}\n\n${MARKER} ${row.hint(m)}`;
  }
  return message;
}
