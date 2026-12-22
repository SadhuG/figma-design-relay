import { CancelledError, type RelayScriptApi } from "./script-guard";
import { fail, isRecord, messageOf, reasonOf } from "./util";

/** Plugin-data key prefix on `figma.root`, one entry per saved helper. */
export const HELPER_KEY_PREFIX = "relayHelper:";

/** Longest helper source, in characters. Mirrored by the server's Zod schema. */
export const MAX_HELPER_CHARS = 50_000;

/** Most helpers one run_script call may use. Mirrored by the server's Zod schema. */
export const MAX_USE = 5;

/** A helper's name: lower-case words joined by hyphens, 40 characters at most. */
export const HELPER_NAME = /^[a-z][a-z0-9-]{0,39}$/;

/** The slice of `figma.root` the store needs. */
export interface HelperRoot {
  getPluginData(key: string): string;
  setPluginData(key: string, value: string): void;
  getPluginDataKeys(): string[];
}

export interface HelperSource {
  name: string;
  code: string;
}

export interface HelperSummary {
  name: string;
  characters: number;
  /** The first line, so an agent can tell helpers apart without loading each one. */
  preview: string;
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

/** Every saved helper, by name. */
export const listHelpers = (root: HelperRoot): HelperSummary[] =>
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

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** Words that cannot be a parameter name: reserved and strict-mode words, plus the runner's own. */
const RESERVED_WORDS =
  "break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public await arguments eval figma relay __relayFigma __relayApi".split(
    " "
  );

/** The extra parameters a script gets from its helpers' exports. */
export const helperParams = (
  helpers: Array<{ name: string; exports: Record<string, unknown> }>
): { names: string[]; values: unknown[] } => {
  const owners = new Map<string, string>();
  const values: unknown[] = [];
  for (const { name, exports } of helpers) {
    for (const [key, value] of Object.entries(exports)) {
      if (!IDENTIFIER.test(key) || RESERVED_WORDS.includes(key)) {
        fail(
          `helper "${name}" exports "${key}", which cannot be a script parameter. Export plain identifiers that are not JavaScript reserved words, figma or relay.`
        );
      }
      if (owners.has(key)) {
        fail(`Helpers "${owners.get(key)}" and "${name}" both export "${key}". Rename one export.`);
      }
      owners.set(key, name);
      values.push(value);
    }
  }
  return { names: [...owners.keys()], values };
};

/** The parameters a script or helper reads its scoped names from. */
export const PARAMETERS = { figma: "__relayFigma", relay: "__relayApi" } as const;

/**
 * How each scoped name reaches a script: a binding in the body's own scope, because `var figma`
 * may legally redeclare a parameter and would drop the guard unseen. All on the first line, so
 * line numbers don't move.
 */
export const BINDINGS = {
  figma: "const figma = __relayFigma;",
  relay: "let relay = __relayApi;",
} as const;

/** The sourceURL prefix that marks a helper's compiled source in stack frames. */
const SOURCE_TAG = "relay-helper-";

/**
 * The helper and line an error was thrown in: the topmost stack frame that names one of `names`.
 * The frame decides, not the error's type: a SyntaxError thrown at run time (JSON.parse) has one.
 */
export const helperAt = (
  error: unknown,
  names: readonly string[]
): { name: string; line: number } | undefined => {
  const stack = isRecord(error) && error.stack;
  if (typeof stack !== "string") return undefined;
  for (const frame of stack.split("\n").filter((line) => /^\s*at /.test(line))) {
    for (const name of names) {
      // The tag is followed by the line, so "guard" never matches a "guard-two" frame.
      const match = new RegExp(String.raw`${SOURCE_TAG}${name}:(\d+)(?::\d+)?\)?\s*$`).exec(frame);
      if (!match) continue;
      // The wrapper puts the helper's first line on line 2.
      const line = Number(match[1]) - 1;
      return line >= 1 ? { name, line } : undefined;
    }
  }
  return undefined;
};

/** An error thrown in another realm is no `Error` here, but still has a name and a message. */
const describeError = (error: unknown): string =>
  isRecord(error) && "message" in error
    ? `${String(error.name ?? "Error")}: ${String(error.message)}`
    : String(error);

export type HelperOutcome =
  | { ok: true; names: string[]; values: unknown[] }
  /** `cancelled`: the guard stopped the helper on a cancel, and what ran before it remains. */
  | { ok: false; error: string; cancelled?: true };

/**
 * Runs each helper in order as an async function with the script's own (guarded) `figma` and
 * `relay`, and gathers their exports. A failure names the helper and, when known, the line.
 */
export const evaluateHelpers = async (
  helpers: readonly HelperSource[],
  evaluate: (source: string) => unknown,
  figma: unknown,
  relay: RelayScriptApi
): Promise<HelperOutcome> => {
  const results: Array<{ name: string; exports: Record<string, unknown> }> = [];
  for (const { name, code } of helpers) {
    // A cancel that came while the last helper ran: the script runner asks again, and ends the job.
    if (results.length > 0 && relay.cancelled()) break;
    try {
      const factory = evaluate(
        `(async (${PARAMETERS.figma}, ${PARAMETERS.relay}) => { ${BINDINGS.figma} ${BINDINGS.relay}\n${code}\n})\n//# sourceURL=${SOURCE_TAG}${name}`
      );
      if (typeof factory !== "function") {
        return { ok: false, error: `helper "${name}" did not compile to a function.` };
      }
      const exported = (await factory(figma, relay)) as unknown;
      if (!isRecord(exported) || Array.isArray(exported)) {
        return {
          ok: false,
          error: `helper "${name}" must return an object whose keys are the names a script receives, e.g. return { slugify }.`,
        };
      }
      // Copied here, so a getter that throws is blamed on this helper.
      results.push({ name, exports: { ...exported } });
    } catch (error) {
      const at = helperAt(error, [name]);
      return {
        ok: false,
        error: `helper "${name}"${at ? ` line ${at.line}` : ""}: ${describeError(error)}`,
        ...(error instanceof CancelledError ? { cancelled: true } : {}),
      };
    }
  }
  try {
    return { ok: true, ...helperParams(results) };
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
};
