import { fail, reasonOf } from "./util";

/** Plugin-data key prefix on `figma.root`, one entry per saved helper. */
export const HELPER_KEY_PREFIX = "relayHelper:";

/** Longest helper source, in characters. Mirrored by the server's Zod schema. */
export const MAX_HELPER_CHARS = 50_000;

/** Most helpers one run_script call may use. Mirrored by the server's Zod schema. */
export const MAX_USE = 5;

/** A helper's name: lower-case words joined by hyphens, 40 characters at most. */
export const HELPER_NAME = /^[a-z][a-z0-9-]{0,39}$/;

type HelperRoot = Pick<PluginDataMixin, "getPluginData" | "setPluginData" | "getPluginDataKeys">;

export interface HelperSource {
  name: string;
  code: string;
}

const checkName = (name: unknown): string =>
  typeof name === "string" && HELPER_NAME.test(name)
    ? name
    : fail(
        `Helper name ${JSON.stringify(name)} is not allowed: use lower-case letters, digits and hyphens, starting with a letter, 40 characters at most.`
      );

/** Saves (or replaces) a helper in the file's plugin data. */
export const saveHelper = (root: HelperRoot, name: unknown, code: unknown): { saved: string } => {
  const saved = checkName(name);
  if (typeof code !== "string" || code.trim() === "") {
    return fail("script_helpers save requires a non-empty `code` string.");
  }
  if (code.length > MAX_HELPER_CHARS) {
    fail(
      `Helper code is ${code.length} characters; the limit is ${MAX_HELPER_CHARS}. Split it into smaller helpers.`
    );
  }
  try {
    root.setPluginData(HELPER_KEY_PREFIX + saved, code);
  } catch (error) {
    fail(
      `${reasonOf(error, "Saving the helper failed")}. Figma stores at most 100 kB per helper; shorten this helper (non-ASCII characters take more room) or split it.`
    );
  }
  return { saved };
};

/** Removes a helper; says whether one was there. */
export const deleteHelper = (root: HelperRoot, name: unknown): { deleted: boolean } => {
  const key = HELPER_KEY_PREFIX + checkName(name);
  const deleted = root.getPluginData(key) !== "";
  if (deleted) root.setPluginData(key, "");
  return { deleted };
};

/** Every saved helper, by name, with its first line to tell them apart by. */
export const listHelpers = (root: HelperRoot) =>
  root
    .getPluginDataKeys()
    .filter((key) => key.startsWith(HELPER_KEY_PREFIX))
    .sort()
    .map((key) => ({ name: key.slice(HELPER_KEY_PREFIX.length), code: root.getPluginData(key) }))
    .filter(({ code }) => code !== "")
    .map(({ name, code }) => {
      const first = code.split("\n").find((line) => line.trim() !== "") ?? "";
      return { name, characters: code.length, preview: first.trim().slice(0, 120) };
    });

/** The sources of the named helpers, each once; refuses an unknown name or more than MAX_USE. */
export const loadHelpers = (root: HelperRoot, names: readonly string[]): HelperSource[] => {
  const unique = [...new Set(names)];
  if (unique.length > MAX_USE) {
    fail(`run_script's use takes at most ${MAX_USE} helpers; got ${unique.length}.`);
  }
  return unique.map((name) => {
    const code = HELPER_NAME.test(name) && root.getPluginData(HELPER_KEY_PREFIX + name);
    const missing = `No helper named "${name}" in this file. Call script_helpers with action list.`;
    return { name, code: code || fail(missing) };
  });
};
