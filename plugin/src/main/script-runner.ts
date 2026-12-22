import { evalDirect } from "./eval-direct";
import { CANCELLED_BEFORE_START } from "./edit-queue";
import {
  BINDINGS,
  PARAMETERS,
  evaluateHelpers,
  helperAt,
  type HelperSource,
} from "./helpers-store";
import { CancelledError, type RelayScriptApi } from "./script-guard";
import { toJsonSafe } from "./script-result";
import { nameAndMessage } from "./util";

/** Largest script accepted, in characters. Mirrored by the server's Zod schema. */
export const MAX_SCRIPT_CHARS = 100_000;

/** Largest serialised result returned in full, in characters. */
export const MAX_RESULT_CHARS = 200_000;

export type ScriptOutcome =
  | { ok: true; value?: unknown; note?: string }
  | { ok: true; truncated: true; valuePreview: string; note?: string }
  | {
      ok: false;
      error: string;
      /** The body never ran (a cancel or the deadline came first): nothing was changed. */
      notStarted?: true;
      /** The guard stopped the body on a cancel: what ran before it remains. */
      cancelled?: true;
    };

/** The note a script gets when it declared its own `figma` and so ran without the guard. */
export const UNGUARDED_NOTE = "This script declares its own figma, so it can't be cancelled.";

/** What a script gets when it uses helpers but declares its own `figma`. */
export const HELPERS_OWN_FIGMA = "A script that uses helpers can't declare its own figma.";

/** What a script gets when it was cancelled after its helpers ran, before its own body did. */
export const CANCELLED_AFTER_HELPERS =
  "Cancelled after its helpers ran and before the script itself did. Anything the helpers changed remains.";

/** A declaration of `figma` in the script's source, the usual cause of every form failing. */
const DECLARES_FIGMA = /\b(?:const|let|var|function|class)\s+figma\b/;

type Scoped = "figma" | "relay";

/** The names bound in each form tried, in order. A script with helpers always keeps the guard. */
const HELPER_FORMS: Scoped[][] = [["figma", "relay"], ["figma"]];
const SCOPED_FORMS: Scoped[][] = [...HELPER_FORMS, ["relay"], []];

/** Ends a run early with this outcome. */
class Ended {
  constructor(readonly outcome: ScriptOutcome & { ok: false }) {}
}

const end = (error: string, mark: { notStarted?: true; cancelled?: true } = {}): never => {
  throw new Ended({ ok: false, error, ...mark });
};

/**
 * Compiles the script wrapped in an async function, which gives it top-level `await` and
 * `return`, with the scoped names bound in its own scope and its helpers' exports as parameters.
 * Engines word a redeclaration differently, so any SyntaxError tries the next form; a real one
 * fails every form. Compiling runs nothing.
 */
const compile = (
  code: string,
  evaluate: (source: string) => unknown,
  forms: Scoped[][],
  extras: string[] = []
): { factory: unknown; names: Scoped[] } => {
  let failure: unknown;
  for (const names of forms) {
    const params = [...names.map((name) => PARAMETERS[name]), ...extras].join(", ");
    const bindings = names.map((name) => ` ${BINDINGS[name]}`).join("");
    try {
      return { names, factory: evaluate(`(async (${params}) => {${bindings}\n${code}\n})`) };
    } catch (error) {
      failure = error;
      if ((error as { name?: unknown } | null)?.name !== "SyntaxError") throw error;
    }
  }
  if (forms === HELPER_FORMS && DECLARES_FIGMA.test(code)) end(HELPERS_OWN_FIGMA);
  throw failure;
};

export interface ScriptScope {
  figma: unknown;
  relay: RelayScriptApi;
  /** Hears, before the body runs, that the script fell back to the unguarded form. */
  onUnguarded?: () => void;
  /** Saved helpers to run first; their exports become extra parameters of the script. */
  helpers?: readonly HelperSource[];
  /** Asked just before the body runs: false when the relay's deadline passed meanwhile. */
  mayStart?: () => boolean;
  /** What to answer then. */
  tooLate?: string;
}

/** Runs the script and returns its raw value, with a note when it ran without the guard. */
const execute = async (
  code: string,
  evaluate: (source: string) => unknown,
  scope: ScriptScope | undefined
): Promise<{ value: unknown; note?: string }> => {
  // The guard alone would let a body cancelled by now run until its first call into figma.
  const checkStart = () => {
    if (scope?.relay.cancelled()) end(CANCELLED_BEFORE_START, { notStarted: true });
    if (scope?.mayStart && !scope.mayStart()) {
      const late = scope.tooLate ?? "Not run: its deadline passed before it started.";
      end(late, { notStarted: true });
    }
  };
  const helpers = scope?.helpers ?? [];
  const forms = !scope ? [[]] : helpers.length > 0 ? HELPER_FORMS : SCOPED_FORMS;
  let extras: { names: string[]; values: unknown[] } = { names: [], values: [] };
  if (scope && helpers.length > 0) {
    // The script compiles alone first, so its syntax error comes before any helper's side effects.
    compile(code, evaluate, forms);
    checkStart();
    const loaded = await evaluateHelpers(helpers, evaluate, scope.figma, scope.relay);
    if (!loaded.ok) throw new Ended(loaded);
    if (scope.relay.cancelled()) end(CANCELLED_AFTER_HELPERS, { cancelled: true });
    extras = loaded;
  }
  const { factory, names } = compile(code, evaluate, forms, extras.names);
  const unguarded = scope && !names.includes("figma");
  if (unguarded) scope.onUnguarded?.();
  if (typeof factory !== "function") return end("Script did not compile to a callable function.");
  if (helpers.length === 0) checkStart();
  const value = (await factory(...names.map((name) => scope![name]), ...extras.values)) as unknown;
  return unguarded ? { value, note: UNGUARDED_NOTE } : { value };
};

/**
 * Executes agent-authored JavaScript against the Figma Plugin API.
 * @param evaluate - Injectable for tests; must be a direct eval in the plugin.
 */
export const runScript = async (
  code: string,
  evaluate: (source: string) => unknown = evalDirect,
  scope?: ScriptScope
): Promise<ScriptOutcome> => {
  if (typeof code !== "string" || code.trim() === "") {
    return { ok: false, error: "run_script requires a non-empty `code` string." };
  }
  if (code.length > MAX_SCRIPT_CHARS) {
    return {
      ok: false,
      error: `Script is ${code.length} characters; the limit is ${MAX_SCRIPT_CHARS}. Split it into smaller run_script calls.`,
    };
  }
  try {
    const { value, ...note } = await execute(code, evaluate, scope);
    // The cap is measured on the exact characters that go on the wire.
    const json = JSON.stringify(toJsonSafe(value)) as string | undefined;
    if (json === undefined) return { ok: true, ...note };
    if (json.length <= MAX_RESULT_CHARS) return { ok: true, value: JSON.parse(json), ...note };
    return { ok: true, truncated: true, valuePreview: json.slice(0, MAX_RESULT_CHARS), ...note };
  } catch (error) {
    if (error instanceof Ended) return error.outcome;
    // Thrown inside a helper's exported function: name the helper and its line, as a load does.
    const at = helperAt(
      error,
      (scope?.helpers ?? []).map(({ name }) => name)
    );
    return {
      ok: false,
      error: `${nameAndMessage(error)}${at ? ` (thrown in helper "${at.name}" line ${at.line})` : ""}`,
      ...(error instanceof CancelledError ? { cancelled: true } : {}),
    };
  }
};
