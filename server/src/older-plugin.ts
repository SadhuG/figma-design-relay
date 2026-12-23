/** Telling a plugin older than the relay from a tool that failed with similar words. */
import { RUN_SCRIPT_FONTS } from "./types.js";

export const OLD_PLUGIN_ADVICE =
  "This file's relay plugin is older than the relay server. Relaunch it in Figma; list_files shows its version.";

/**
 * Request types a plugin from before error codes (0.13.0) may not have. Its refusal text counts
 * only for these: for any other type (a script throwing those words) it is the tool's own error.
 * Add a new request type here when an older plugin cannot know it.
 */
export const TYPES_OLDER_PLUGINS_LACK = new Set([
  "check_layout",
  "list_fonts",
  "cancel_job",
  RUN_SCRIPT_FONTS,
]);

/** Whether the plugin's dispatcher refused the type itself. Its code decides when it sends one. */
export function isOlderPluginRefusal(
  error: string,
  code: string | undefined,
  type: string
): boolean {
  if (code !== undefined) return code === "unknown-request-type";
  const refusal = `Unknown request type: ${type}`;
  const text = error.trim();
  return (
    TYPES_OLDER_PLUGINS_LACK.has(type) &&
    text.startsWith(refusal) &&
    /^([.\s]|$)/.test(text.slice(refusal.length))
  );
}

/** The error with the relaunch advice added when it is an older plugin's refusal, once. */
export function withOlderPluginAdvice(
  error: string,
  code: string | undefined,
  type: string
): string {
  if (!isOlderPluginRefusal(error, code, type) || error.includes(OLD_PLUGIN_ADVICE)) return error;
  const text = error.trimEnd();
  return `${text}${/[.!?]$/.test(text) ? "" : "."} ${OLD_PLUGIN_ADVICE}`;
}
