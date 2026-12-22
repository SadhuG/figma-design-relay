/**
 * Telling a plugin that is older than the relay (it refused a request type it does not know)
 * from a tool that failed with similar words. Used by the bridge for its own plugins and by a
 * follower for answers through the leader, which may itself be older.
 */
import { RUN_SCRIPT_FONTS } from "./types.js";

/** What an older plugin answers for a tool it does not know. */
const UNKNOWN_REQUEST = "Unknown request type";

export const OLD_PLUGIN_ADVICE =
  "This file's relay plugin is older than the relay server. Relaunch it in Figma; list_files shows its version.";

/**
 * Request types a plugin from before 0.13.0 does not have (cancel_job came with 0.14.0). A reply without an error `code` comes
 * from such a plugin (or through such a leader), so its refusal text is trusted only for these:
 * for any other type (a `run_script` that throws those words, say) it is the tool's own error.
 * Add a new request type here when an older plugin cannot know it.
 */
export const TYPES_OLDER_PLUGINS_LACK = new Set([
  "check_layout",
  "list_fonts",
  "cancel_job",
  RUN_SCRIPT_FONTS,
]);

/**
 * True when the plugin refused the request type itself, so it is older than the relay. A plugin
 * from 0.13.0 on says so with `code: "unknown-request-type"`, and its code decides; with no code,
 * only the dispatcher's text for a type an older plugin lacks counts.
 */
export function isOlderPluginRefusal(
  error: string,
  code: string | undefined,
  type: string
): boolean {
  if (code !== undefined) return code === "unknown-request-type";
  return TYPES_OLDER_PLUGINS_LACK.has(type) && isDispatcherRefusal(error, type);
}

/** The error with the relaunch advice added when it is an older plugin's refusal, once. */
export function withOlderPluginAdvice(
  error: string,
  code: string | undefined,
  type: string
): string {
  if (!isOlderPluginRefusal(error, code, type) || error.includes(OLD_PLUGIN_ADVICE)) return error;
  // "Unknown request type: list_fonts" has no full stop of its own.
  const sentence = /[.!?]$/.test(error.trimEnd()) ? "" : ".";
  return `${error.trimEnd()}${sentence} ${OLD_PLUGIN_ADVICE}`;
}

/**
 * True when the error is the plugin dispatcher's own refusal of this request type
 * ("Unknown request type: check_layout", perhaps with a full stop or a hint after it), not any
 * error that happens to contain the phrase, such as a font of that name.
 */
function isDispatcherRefusal(error: string, type: string): boolean {
  const text = error.trim();
  const refusal = `${UNKNOWN_REQUEST}: ${type}`;
  if (!text.startsWith(refusal)) return false;
  const rest = text.slice(refusal.length);
  return rest === "" || /^[.\s]/.test(rest);
}
