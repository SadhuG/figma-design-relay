/**
 * Plain next steps for Figma errors agents keep tripping over (R-GUIDE-03). Figma's own text is
 * always kept; the hint is appended under it. Added in the plugin, where the message starts, so
 * the leader and its followers show the same text.
 */

/** What the relay has learned about this file's plan (see plan-limits.ts). */
export interface KnownLimits {
  variableModesPerCollection?: number;
}

export interface ErrorHint {
  match: RegExp;
  hint: (m: RegExpMatchArray, limits?: KnownLimits) => string;
}

const modes = (n: number): string => `${n} mode${n === 1 ? "" : "s"}`;

export const ERROR_HINTS: ReadonlyArray<ErrorHint> = [
  {
    match: /object is not extensible/,
    hint: () =>
      "That property does not exist on this layer type; check node.type (text has no padding).",
  },
  {
    match: /Limited to (\d+) modes? only/,
    hint: (m, limits) =>
      limits?.variableModesPerCollection
        ? `This file's Figma plan allows ${modes(limits.variableModesPerCollection)} per collection (remembered; whoami reports it). Use a second collection, or upgrade.`
        : `The file's Figma plan allows ${modes(Number(m[1]))} per collection. Use a second collection, or upgrade.`,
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
    hint: (m) =>
      `Load ${m[1]} before editing: pass the fonts in run_script's \`fonts\` list so they load before the script runs, or call await figma.loadFontAsync({ family: "<family>", style: "<style>" }) and load every font the script uses once with Promise.all.`,
  },
];

const MARKER = "Next step:";

/** Appends the first matching row's hint to the message; unknown or already-hinted text is returned as is. */
export function withHint(message: string, limits?: KnownLimits): string {
  if (message.includes(MARKER)) return message;
  for (const row of ERROR_HINTS) {
    const m = message.match(row.match);
    if (m) return `${message}\n\n${MARKER} ${row.hint(m, limits)}`;
  }
  return message;
}
