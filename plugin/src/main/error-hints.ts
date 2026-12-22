/**
 * Plain next steps for Figma errors agents keep tripping over (R-GUIDE-03), appended under
 * Figma's own text. Added here, where the message starts, so every follower shows them too.
 */

/** What the relay has learned about this file's plan (see plan-limits.ts). */
export interface KnownLimits {
  variableModesPerCollection?: number;
}

const modes = (n: number): string => `${n} mode${n === 1 ? "" : "s"}`;

export const ERROR_HINTS: ReadonlyArray<{
  match: RegExp;
  hint: (match: RegExpMatchArray, limits?: KnownLimits) => string;
}> = [
  {
    match: /object is not extensible/,
    hint: () =>
      "That property does not exist on this layer type; check node.type (text has no padding).",
  },
  {
    match: /Limited to (\d+) modes? only/,
    hint: ([, stated], limits) => {
      const known = limits?.variableModesPerCollection;
      return `${known ? "This" : "The"} file's Figma plan allows ${modes(known || Number(stated))} per collection${known ? " (remembered; whoami reports it)" : ""}. Use a second collection, or upgrade.`;
    },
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
      "Figma's limit is 4096 px per side. Resize the image to 4096 px or less on its longest side and call create_image again.",
  },
  {
    match: /unloaded font "([^"]+)"/,
    hint: ([, font]) =>
      `Load ${font} before editing: pass the fonts in run_script's \`fonts\` list so they load before the script runs, or call await figma.loadFontAsync({ family: "<family>", style: "<style>" }) and load every font the script uses once with Promise.all.`,
  },
];

const MARKER = "Next step:";

/** Appends the first matching hint; unknown or already-hinted text is returned as is. */
export function withHint(message: string, limits?: KnownLimits): string {
  if (message.includes(MARKER)) return message;
  for (const { match, hint } of ERROR_HINTS) {
    const found = message.match(match);
    if (found) return `${message}\n\n${MARKER} ${hint(found, limits)}`;
  }
  return message;
}
