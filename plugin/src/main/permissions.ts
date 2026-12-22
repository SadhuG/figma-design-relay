/**
 * Turns Figma's refusals into messages an agent can act on: a raw "Missing permission" gets the
 * same call retried; naming the permission, the plan and the next step stops that.
 */
import { fail, messageOf } from "./util";

const MANIFEST_PERMISSION = { teamLibrary: "teamlibrary", currentUser: "currentuser" };

/** The permission-gated API surfaces this plugin touches. */
export type GatedApi = keyof typeof MANIFEST_PERMISSION;

/** Whether Figma refused a call for a manifest permission, for the account's plan, or for neither. */
export const classifyApiError = (error: unknown): "permission" | "plan" | null => {
  const text = messageOf(error);
  // Figma's refusal names the manifest and the permission. Requiring that keeps out "you do not
  // have permission to access this library", a sharing problem the manifest cannot fix.
  if (/permission/i.test(text) && /manifest|currentuser|teamlibrary/i.test(text)) {
    return "permission";
  }
  return /\b(organization|enterprise|plans?)\b/i.test(text) ? "plan" : null;
};

/** A thrown value as an actionable message; an unrelated error keeps its own words. */
export const describeApiError = (error: unknown, api: GatedApi): string => {
  const text = messageOf(error);
  const permission = MANIFEST_PERMISSION[api];
  switch (classifyApiError(error)) {
    case "permission":
      return `Figma refused the ${api} call because the plugin does not have the "${permission}" permission. Add it to the "permissions" array in plugin/manifest.json, rebuild the plugin, and relaunch it from Figma's Development menu.`;
    case "plan":
      return `Figma refused the ${api} call because it is not available on this account's plan (Figma said: "${text}"). Team library APIs need the "${permission}" permission and a Figma plan that includes team libraries. Every other relay tool still works; open the library file itself with the plugin to read its contents.`;
    default:
      return error instanceof Error && error.name !== "Error" ? `${error.name}: ${text}` : text;
  }
};

/**
 * Runs a permission-gated call and rethrows with an actionable message. An error that is neither
 * a permission nor a plan refusal gets `nextStep` appended, having none of its own.
 */
export const withPermissionContext = async <T>(
  api: GatedApi,
  call: () => Promise<T>,
  nextStep?: string
): Promise<T> => {
  try {
    return await call();
  } catch (error) {
    const message = describeApiError(error, api);
    const known = !nextStep || classifyApiError(error);
    return fail(known ? message : `${message.replace(/[.\s]+$/, "")}. ${nextStep}`);
  }
};
