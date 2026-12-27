/**
 * Plain next steps for Figma errors agents keep tripping over (R-GUIDE-03), appended under
 * Figma's own text. Added here, where the message starts, so every follower shows them too.
 */
import type { PlanLimitValues } from "./plan-limits";

type Hint = (stated: string, limits: PlanLimitValues) => string;

/** Each error's pattern, and its hint, given what the pattern captured. */
const HINTS: Array<[RegExp, Hint]> = [
  [
    /object is not extensible/,
    () => "That property does not exist on this layer type; check node.type (text has no padding).",
  ],
  [
    /Limited to (\d+) modes? only/,
    (stated, { variableModesPerCollection: known }) => {
      const limit = known || Number(stated);
      return `${known ? "This" : "The"} file's Figma plan allows ${limit} mode${limit === 1 ? "" : "s"} per collection${known ? " (remembered; whoami reports it)" : ""}. Use a second collection, or upgrade.`;
    },
  ],
  [
    /Cannot call with documentAccess: dynamic-page/,
    () => "Use the ...Async version named in the message.",
  ],
  [
    /does not satisfy the allowedDomains/,
    () => "Scripts cannot fetch web images. Call create_image with the URL instead.",
  ],
  [
    /Image is too large/,
    () =>
      "Figma's limit is 4096 px per side. Resize the image to 4096 px or less on its longest side and call create_image again.",
  ],
  [
    /Unable to establish connection to Figma after \d+ seconds/,
    () =>
      "Figma could not reach its own servers for a moment; the code is not the cause. Ask the user to bring the Figma window to the front, or to minimise and restore it if it already is (Figma slows down when it is hidden), and to check their connection. If this was a script, inspect what it already changed, then run it again.",
  ],
  [
    /unloaded font "([^"]+)"/,
    (font) =>
      `Load ${font} before editing: pass the fonts in run_script's \`fonts\` list so they load before the script runs, or call await figma.loadFontAsync({ family: "<family>", style: "<style>" }) and load every font the script uses once with Promise.all.`,
  ],
];

const MARKER = "Next step:";

/** Appends the first matching hint; unknown or already-hinted text is returned as is. */
export const withHint = (message: string, limits: PlanLimitValues = {}): string => {
  if (message.includes(MARKER)) return message;
  for (const [pattern, hint] of HINTS) {
    const found = pattern.exec(message);
    if (found) return `${message}\n\n${MARKER} ${hint(found[1], limits)}`;
  }
  return message;
};
