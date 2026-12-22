import { CancelledError, type RelayScriptApi } from "./script-guard";

/** Plugin-data key prefix on `figma.root`, one entry per saved helper. */
export const HELPER_KEY_PREFIX = "relayHelper:";

/** Longest helper source, in characters. Mirrored by the server's Zod schema. */
export const MAX_HELPER_CHARS = 50_000;

/** Most helpers one run_script call may use. Mirrored by the server's Zod schema. */
export const MAX_USE = 5;

/** A helper's name: lower-case words joined by hyphens, 40 characters at most. */
export const HELPER_NAME = /^[a-z][a-z0-9-]{0,39}$/;

/** The slice of `figma.root` the store needs, so Bun can test it. */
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

const checkName = (name: unknown): string => {
  if (typeof name !== "string" || !HELPER_NAME.test(name)) {
    throw new Error(
      `Helper name ${JSON.stringify(name)} is not allowed: use lower-case letters, digits and hyphens, starting with a letter, 40 characters at most.`
    );
  }
  return name;
};

/** Saves (or replaces) a helper in the file's plugin data. */
export const saveHelper = (root: HelperRoot, name: unknown, code: unknown): { saved: string } => {
  const checked = checkName(name);
  if (typeof code !== "string" || code.trim() === "") {
    throw new Error("script_helpers save requires a non-empty `code` string.");
  }
  if (code.length > MAX_HELPER_CHARS) {
    throw new Error(
      `Helper code is ${code.length} characters; the limit is ${MAX_HELPER_CHARS}. Split it into smaller helpers.`
    );
  }
  try {
    root.setPluginData(HELPER_KEY_PREFIX + checked, code);
  } catch (error) {
    // Figma's limit is per entry (100 kB), not per file, and its own message says why it failed.
    const reason = error instanceof Error ? error.message.trim().replace(/[.\s]+$/, "") : "";
    throw new Error(
      `${reason === "" ? "Saving the helper failed" : reason}. Figma stores at most 100 kB per helper; shorten this helper (non-ASCII characters take more room) or split it.`
    );
  }
  return { saved: checked };
};

/** Removes a helper; says whether one was there. */
export const deleteHelper = (root: HelperRoot, name: unknown): { deleted: boolean } => {
  const checked = checkName(name);
  const key = HELPER_KEY_PREFIX + checked;
  const existed = root.getPluginData(key) !== "";
  if (existed) root.setPluginData(key, "");
  return { deleted: existed };
};

/** Every saved helper, by name. */
export const listHelpers = (root: HelperRoot): HelperSummary[] =>
  root
    .getPluginDataKeys()
    .filter((key) => key.startsWith(HELPER_KEY_PREFIX))
    .map((key) => key.slice(HELPER_KEY_PREFIX.length))
    .sort()
    .map((name) => {
      const code = root.getPluginData(HELPER_KEY_PREFIX + name);
      return {
        name,
        characters: code.length,
        preview: (code.split("\n").find((line) => line.trim() !== "") ?? "").trim().slice(0, 120),
      };
    })
    .filter((helper) => helper.characters > 0);

/** The sources of the named helpers, each once; refuses an unknown name or more than MAX_USE. */
export const loadHelpers = (root: HelperRoot, names: readonly string[]): HelperSource[] => {
  const unique = [...new Set(names)];
  if (unique.length > MAX_USE) {
    throw new Error(`run_script's use takes at most ${MAX_USE} helpers; got ${unique.length}.`);
  }
  return unique.map((name) => {
    const code = HELPER_NAME.test(name) ? root.getPluginData(HELPER_KEY_PREFIX + name) : "";
    if (code === "") {
      throw new Error(
        `No helper named "${name}" in this file. Call script_helpers with action list.`
      );
    }
    return { name, code };
  });
};

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** Words that cannot be a parameter name: reserved and strict-mode words, plus the runner's own. */
const RESERVED_WORDS = new Set(
  (
    "break case catch class const continue debugger default delete do else enum export extends " +
    "false finally for function if import in instanceof new null return super switch this throw " +
    "true try typeof var void while with yield let static implements interface package private " +
    "protected public await arguments eval figma relay __relayFigma __relayApi"
  ).split(" ")
);

/**
 * The extra parameters a script gets from its helpers' exports.
 * @throws When two helpers export the same name (naming both), or a name cannot be a parameter.
 */
export const helperParams = (
  helpers: Array<{ name: string; exports: Record<string, unknown> }>
): { names: string[]; values: unknown[] } => {
  const names: string[] = [];
  const values: unknown[] = [];
  const owner = new Map<string, string>();
  for (const helper of helpers) {
    for (const [key, value] of Object.entries(helper.exports)) {
      if (!IDENTIFIER.test(key) || RESERVED_WORDS.has(key)) {
        throw new Error(
          `helper "${helper.name}" exports "${key}", which cannot be a script parameter. Export plain identifiers that are not JavaScript reserved words, figma or relay.`
        );
      }
      const first = owner.get(key);
      if (first !== undefined) {
        throw new Error(
          `Helpers "${first}" and "${helper.name}" both export "${key}". Rename one export.`
        );
      }
      owner.set(key, helper.name);
      names.push(key);
      values.push(value);
    }
  }
  return { names, values };
};

/**
 * How each scoped name reaches a script or helper: a binding in the body's own scope, not a parameter,
 * because `var figma` may legally redeclare a parameter and would drop the guard unseen. As
 * `const`, assigning to figma fails too. All on the first line, so line numbers don't move.
 */
export const BINDINGS = {
  figma: "const figma = __relayFigma;",
  relay: "let relay = __relayApi;",
} as const;
/** The parameters those bindings read. */
export const PARAMETERS = { figma: "__relayFigma", relay: "__relayApi" } as const;

/** The sourceURL prefix that marks a helper's compiled source in stack frames. */
const SOURCE_TAG = "relay-helper-";

/**
 * The helper and helper-source line an error was thrown in: the topmost stack frame that names
 * one of `names`' source tags. A runner or script frame never names one.
 */
export const helperAt = (
  error: unknown,
  names: readonly string[]
): { name: string; line: number } | undefined => {
  // The tagged frame decides, not the error's type: a SyntaxError a helper throws at run time
  // (JSON.parse) has one; a compile error in the wrapper has none.
  const stack = (error as { stack?: unknown } | null)?.stack;
  if (typeof stack !== "string") return undefined;
  for (const frame of stack.split("\n")) {
    if (!/^\s*at /.test(frame)) continue;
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

/** The helper-source line an error came from, when a frame names this helper's source tag. */
export const helperLine = (error: unknown, name: string): number | undefined =>
  helperAt(error, [name])?.line;

const describeError = (error: unknown): string =>
  error instanceof Error
    ? `${error.name}: ${error.message}`
    : error && typeof error === "object" && "message" in error
      ? `${String((error as { name?: unknown }).name ?? "Error")}: ${String((error as { message: unknown }).message)}`
      : String(error);

export type HelperOutcome =
  | { ok: true; names: string[]; values: unknown[] }
  | {
      ok: false;
      error: string;
      /** The guard stopped the helper on a cancel: what ran before it remains. */
      cancelled?: true;
    };

/**
 * Runs each helper as an async function with the script's own (guarded) `figma` and `relay`
 * bound in its scope, in order, and gathers their exports. A failure names the helper and, when the
 * engine's stack gives one, the line.
 */
export const evaluateHelpers = async (
  helpers: readonly HelperSource[],
  evaluate: (source: string) => unknown,
  figma: unknown,
  relay: RelayScriptApi
): Promise<HelperOutcome> => {
  const results: Array<{ name: string; exports: Record<string, unknown> }> = [];
  for (const helper of helpers) {
    // A cancel that came while the last helper ran: the next one never starts. The script runner
    // asks again once this returns, and ends the job as cancelled.
    if (results.length > 0 && relay.cancelled()) break;
    try {
      const factory = evaluate(
        `(async (${PARAMETERS.figma}, ${PARAMETERS.relay}) => { ${BINDINGS.figma} ${BINDINGS.relay}\n${helper.code}\n})\n//# sourceURL=${SOURCE_TAG}${helper.name}`
      );
      if (typeof factory !== "function") {
        return { ok: false, error: `helper "${helper.name}" did not compile to a function.` };
      }
      const exported = await (factory as (...a: unknown[]) => Promise<unknown>)(figma, relay);
      if (exported === null || typeof exported !== "object" || Array.isArray(exported)) {
        return {
          ok: false,
          error: `helper "${helper.name}" must return an object whose keys are the names a script receives, e.g. return { slugify }.`,
        };
      }
      // Read every export here, so a getter that throws is blamed on this helper.
      const exports = Object.fromEntries(Object.entries(exported as Record<string, unknown>));
      results.push({ name: helper.name, exports });
    } catch (error) {
      const line = helperLine(error, helper.name);
      return {
        ok: false,
        error: `helper "${helper.name}"${line === undefined ? "" : ` line ${line}`}: ${describeError(error)}`,
        ...(error instanceof CancelledError ? { cancelled: true as const } : {}),
      };
    }
  }
  try {
    return { ok: true, ...helperParams(results) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
};
