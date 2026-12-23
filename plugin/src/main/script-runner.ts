import { evalDirect } from "./eval-direct";
import { CANCELLED_BEFORE_START, NotStartedError, PREPARED_TOO_LATE_MESSAGE } from "./edit-queue";
import type { HelperSource } from "./helpers-store";
import { CancelledError, type RelayScriptApi } from "./script-guard";
import { toJsonSafe } from "./script-result";
import { fail, isRecord, nameAndMessage } from "./util";

/** Largest script accepted, in characters. Mirrored by the server's Zod schema. */
export const MAX_SCRIPT_CHARS = 100_000;
/** Largest serialised result returned in full, in characters. */
export const MAX_RESULT_CHARS = 200_000;

/** The note a script gets when it declared its own `figma` and so ran without the guard. */
export const UNGUARDED_NOTE = "This script declares its own figma, so it can't be cancelled.";
/** What a script gets when it was cancelled after its helpers ran, before its own body did. */
export const CANCELLED_AFTER_HELPERS =
  "Cancelled after its helpers ran and before the script itself did. Anything the helpers changed remains.";

/**
 * What a script answers. A failure is thrown instead: a NotStartedError when the body never ran, a
 * CancelledError when the guard stopped it (what ran before it remains).
 */
export type ScriptResult = { ok: true; note?: string; fontWarnings?: string[] } & (
  { value?: unknown } | { truncated: true; valuePreview: string }
);

export interface ScriptScope {
  figma: unknown;
  relay: RelayScriptApi;
  /** Hears, before the body runs, that the script fell back to the unguarded form. */
  onUnguarded?: () => void;
  /** Saved helpers to run first; their exports become extra parameters of the script. */
  helpers?: readonly HelperSource[];
  /** Asked just before anything runs: false when the relay's deadline passed meanwhile. */
  mayStart?: () => boolean;
}

type Evaluate = (source: string) => unknown;
type Factory = (...args: unknown[]) => Promise<unknown>;
type Scoped = "figma" | "relay";

const PARAMETERS = { figma: "__relayFigma", relay: "__relayApi" };

/**
 * How each scoped name reaches a script: a binding in the body's own scope, because `var figma`
 * may legally redeclare a parameter and would drop the guard unseen. All on the first line, so
 * line numbers don't move.
 */
const BINDINGS = { figma: "const figma = __relayFigma;", relay: "let relay = __relayApi;" };

/** The names bound in each form tried, in order. A script with helpers always keeps the guard. */
const HELPER_FORMS: Scoped[][] = [["figma", "relay"], ["figma"]];
const SCOPED_FORMS: Scoped[][] = [...HELPER_FORMS, ["relay"], []];

/** An error in new words, of the same kind: a cancel stays a cancel. */
const reworded = (error: unknown, message: string): Error =>
  error instanceof CancelledError ? new CancelledError(message) : new Error(message);

/**
 * Compiles the script wrapped in an async function, which gives it top-level `await` and
 * `return`, with the scoped names bound in its own scope and its helpers' exports as parameters.
 * Engines word a redeclaration differently, so any SyntaxError tries the next form; a real one
 * fails every form. Compiling runs nothing.
 */
const compile = (
  code: string,
  evaluate: Evaluate,
  forms: Scoped[][],
  extras: string[] = []
): { factory: Factory; names: Scoped[] } => {
  let failure: unknown;
  for (const names of forms) {
    const params = [...names.map((name) => PARAMETERS[name]), ...extras].join(", ");
    const bindings = names.map((name) => ` ${BINDINGS[name]}`).join("");
    try {
      const factory = evaluate(`(async (${params}) => {${bindings}\n${code}\n})`) as Factory;
      if (typeof factory === "function") return { names, factory };
    } catch (error) {
      failure = error;
      if ((error as { name?: unknown } | null)?.name === "SyntaxError") continue;
      return fail(nameAndMessage(error));
    }
    fail("Script did not compile to a callable function.");
  }
  // Its own `figma` is the usual cause of every form failing.
  return forms === HELPER_FORMS && /\b(?:const|let|var|function|class)\s+figma\b/.test(code)
    ? fail("A script that uses helpers can't declare its own figma.")
    : fail(nameAndMessage(failure));
};

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** Words that cannot be a parameter name: reserved and strict-mode words, plus the runner's own. */
const RESERVED_WORDS =
  "break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public await arguments eval figma relay __relayFigma __relayApi".split(
    " "
  );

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

/**
 * Runs each helper in order as an async function with the script's own (guarded) `figma` and
 * `relay`, and gathers their exports, which the script takes as parameters. A failure names the
 * helper and, when known, the line.
 */
const evaluateHelpers = async (
  helpers: readonly HelperSource[],
  evaluate: Evaluate,
  { figma, relay }: ScriptScope
): Promise<Map<string, unknown>> => {
  const results: Array<{ name: string; exports: Record<string, unknown> }> = [];
  for (const { name, code } of helpers) {
    let exports: Record<string, unknown> | undefined;
    try {
      const factory = evaluate(
        `(async (${PARAMETERS.figma}, ${PARAMETERS.relay}) => { ${BINDINGS.figma} ${BINDINGS.relay}\n${code}\n})\n//# sourceURL=${SOURCE_TAG}${name}`
      ) as Factory;
      const exported = await factory(figma, relay);
      // Copied here, so a getter that throws is blamed on this helper.
      if (isRecord(exported) && !Array.isArray(exported)) exports = { ...exported };
    } catch (error) {
      const at = helperAt(error, [name]);
      const where = `helper "${name}"${at ? ` line ${at.line}` : ""}`;
      throw reworded(error, `${where}: ${nameAndMessage(error)}`);
    }
    results.push({
      name,
      exports:
        exports ??
        fail(
          `helper "${name}" must return an object whose keys are the names a script receives, e.g. return { slugify }.`
        ),
    });
    if (relay.cancelled()) throw new CancelledError(CANCELLED_AFTER_HELPERS);
  }
  const values = new Map<string, unknown>();
  const owners = new Map<string, string>();
  for (const { name, exports } of results) {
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
      values.set(key, value);
    }
  }
  return values;
};

/**
 * Executes agent-authored JavaScript against the Figma Plugin API.
 * @param evaluate - Injectable for tests; must be a direct eval in the plugin.
 */
export const runScript = async (
  code: string,
  evaluate: Evaluate = evalDirect,
  scope?: ScriptScope
): Promise<ScriptResult> => {
  if (typeof code !== "string" || code.trim() === "") {
    fail("run_script requires a non-empty `code` string.");
  }
  if (code.length > MAX_SCRIPT_CHARS) {
    fail(
      `Script is ${code.length} characters; the limit is ${MAX_SCRIPT_CHARS}. Split it into smaller run_script calls.`
    );
  }
  // The guard alone would let a body cancelled by now run until its first call into figma.
  const checkStart = () => {
    if (scope?.relay.cancelled()) throw new NotStartedError(CANCELLED_BEFORE_START);
    if (scope?.mayStart?.() === false) throw new NotStartedError(PREPARED_TOO_LATE_MESSAGE);
  };
  const helpers = scope?.helpers ?? [];
  const forms = !scope ? [[]] : helpers.length > 0 ? HELPER_FORMS : SCOPED_FORMS;
  let extras = new Map<string, unknown>();
  if (scope && helpers.length > 0) {
    // The script compiles alone first, so its syntax error comes before any helper's side effects.
    compile(code, evaluate, forms);
    checkStart();
    extras = await evaluateHelpers(helpers, evaluate, scope);
  }
  const { factory, names } = compile(code, evaluate, forms, [...extras.keys()]);
  const unguarded = scope && !names.includes("figma");
  if (unguarded) scope.onUnguarded?.();
  if (helpers.length === 0) checkStart();
  let json: string | undefined;
  try {
    const value = await factory(...names.map((name) => scope![name]), ...extras.values());
    json = JSON.stringify(toJsonSafe(value));
  } catch (error) {
    // Thrown inside a helper's exported function: name the helper and its line, as a load does.
    const at = helperAt(
      error,
      helpers.map(({ name }) => name)
    );
    const where = at ? ` (thrown in helper "${at.name}" line ${at.line})` : "";
    throw reworded(error, nameAndMessage(error) + where);
  }
  const note = unguarded ? { note: UNGUARDED_NOTE } : {};
  if (json === undefined) return { ok: true, ...note };
  // The cap is measured on the exact characters that go on the wire.
  if (json.length <= MAX_RESULT_CHARS) return { ok: true, value: JSON.parse(json), ...note };
  return { ok: true, truncated: true, valuePreview: json.slice(0, MAX_RESULT_CHARS), ...note };
};
