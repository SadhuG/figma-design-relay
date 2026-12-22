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

/** A declaration of `figma` in the script's source, the usual cause of both forms failing. */
const DECLARES_FIGMA = /\b(?:const|let|var|function|class)\s+figma\b/;

/** The names bound in each form tried when a scope is given; each retry follows a SyntaxError. */
const SCOPED_FORMS: ReadonlyArray<ReadonlyArray<"figma" | "relay">> = [
  ["figma", "relay"],
  ["figma"],
  ["relay"],
  [],
];

/** The names a script that uses helpers may have bound: never without the guard. */
const HELPER_FORMS = SCOPED_FORMS.filter((names) => names.includes("figma"));

/**
 * The script wrapped for evaluation: the scoped names bound in its own scope, and its helpers'
 * exports (`extras`) as parameters.
 */
const wrapScript = (
  code: string,
  names: ReadonlyArray<"figma" | "relay">,
  extras: readonly string[] = []
): string => {
  const params = [...names.map((name) => PARAMETERS[name]), ...extras].join(", ");
  const bindings = names.map((name) => ` ${BINDINGS[name]}`).join("");
  return `(async (${params}) => {${bindings}\n${code}\n})`;
};

const isSyntaxError = (error: unknown): boolean =>
  (error as { name?: unknown } | null)?.name === "SyntaxError";

/**
 * Executes agent-authored JavaScript against the Figma Plugin API.
 *
 * The source is wrapped in an async arrow function before evaluation, so the
 * script gets both top-level `await` and top-level `return`.
 *
 * @param code - The script source.
 * @param evaluate - Evaluator, injectable for tests. Defaults to direct eval.
 * @param scope - Optional `figma` and `relay` bound in the script's scope.
 *   On a SyntaxError (for example a script declaring its own `relay` or `figma`) it
 *   recompiles with `figma` only, then `relay` only, then neither. Only the wrapper is
 *   compiled each time; the script body runs once. A script that ran without `figma` bound
 *   is unguarded: it can't be cancelled, and its result says so in `note`. A real syntax
 *   error fails every form and is reported as the script's own.
 * @returns The sanitised script value, or a structured failure.
 */
export const runScript = async (
  code: string,
  evaluate: (source: string) => unknown = evalDirect,
  scope?: {
    figma: unknown;
    relay: RelayScriptApi;
    /** Hears, before the body runs, that the script fell back to the unguarded form. */
    onUnguarded?: () => void;
    /** Saved helpers to run first; their exports become extra parameters of the script. */
    helpers?: readonly HelperSource[];
    /**
     * Asked just before the body runs: false when the relay's deadline passed while the script
     * was prepared (fonts, say), so it answers `tooLate` instead of running.
     */
    mayStart?: () => boolean;
    tooLate?: string;
  }
): Promise<ScriptOutcome> => {
  if (typeof code !== "string" || code.trim() === "") {
    return { ok: false, error: "run_script requires a non-empty `code` string." };
  }
  if (code.length > MAX_SCRIPT_CHARS) {
    return {
      ok: false,
      error:
        `Script is ${code.length} characters; the limit is ${MAX_SCRIPT_CHARS}. ` +
        `Split it into smaller run_script calls.`,
    };
  }

  let value: unknown;
  let note: string | undefined;
  try {
    let factory: unknown;
    let args: unknown[] = [];
    let extraNames: string[] = [];
    let extraValues: unknown[] = [];
    const usesHelpers = (scope?.helpers?.length ?? 0) > 0;
    // Asked before anything of the script's runs, its helpers included.
    const refusal = (): ScriptOutcome | undefined => {
      // A cancel that landed before the body starts (while its fonts loaded, say) stops it here:
      // the guard alone would let the body run until its first call into figma.
      if (scope?.relay.cancelled()) {
        return { ok: false, error: CANCELLED_BEFORE_START, notStarted: true };
      }
      if (scope?.mayStart && !scope.mayStart()) {
        return {
          ok: false,
          error: scope.tooLate ?? "Not run: its deadline passed before it started.",
          notStarted: true,
        };
      }
      return undefined;
    };
    if (scope && usesHelpers) {
      // Compile the script alone first (compiling runs nothing): a syntax error, or a script
      // declaring its own `figma`, fails before any helper has side effects. The helpers'
      // export names aren't known yet, so a clash with one of those is still caught below.
      for (const [index, names] of HELPER_FORMS.entries()) {
        try {
          evaluate(wrapScript(code, names));
          break;
        } catch (error) {
          const syntax = isSyntaxError(error);
          if (index < HELPER_FORMS.length - 1 && syntax) continue;
          if (syntax && DECLARES_FIGMA.test(code)) return { ok: false, error: HELPERS_OWN_FIGMA };
          throw error;
        }
      }
      const refused = refusal();
      if (refused) return refused;
      const loaded = await evaluateHelpers(scope.helpers!, evaluate, scope.figma, scope.relay);
      if (!loaded.ok) {
        return {
          ok: false,
          error: loaded.error,
          ...(loaded.cancelled ? { cancelled: true as const } : {}),
        };
      }
      // Its helpers ran, so the job has started: a cancel now ends it as stopped, not unrun.
      if (scope.relay.cancelled()) {
        return { ok: false, error: CANCELLED_AFTER_HELPERS, cancelled: true };
      }
      extraNames = loaded.names;
      extraValues = loaded.values;
    }
    // With helpers, the unguarded forms are not tried: a script can't opt out of the guard.
    const forms = !scope ? [[] as const] : usesHelpers ? HELPER_FORMS : SCOPED_FORMS;
    for (const [index, names] of forms.entries()) {
      try {
        factory = evaluate(wrapScript(code, names, extraNames));
      } catch (error) {
        // Engines word a redeclaration differently, so retry on any SyntaxError; a real one
        // fails every form.
        const syntax = isSyntaxError(error);
        if (index < forms.length - 1 && syntax) continue;
        if (usesHelpers && syntax && DECLARES_FIGMA.test(code)) {
          return { ok: false, error: HELPERS_OWN_FIGMA };
        }
        throw error;
      }
      args = [...names.map((name) => scope![name]), ...extraValues];
      if (scope && !names.includes("figma")) {
        note = UNGUARDED_NOTE;
        scope.onUnguarded?.();
      }
      break;
    }
    if (typeof factory !== "function") {
      return { ok: false, error: "Script did not compile to a callable function." };
    }
    if (!usesHelpers) {
      const refused = refusal();
      if (refused) return refused;
    }
    value = await (factory as (...a: unknown[]) => Promise<unknown>)(...args);
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    // Thrown inside a helper's exported function: name the helper and its line, as a load does.
    const at = scope?.helpers?.length
      ? helperAt(
          error,
          scope.helpers.map((helper) => helper.name)
        )
      : undefined;
    return {
      ok: false,
      error: at ? `${message} (thrown in helper "${at.name}" line ${at.line})` : message,
      // Only the guard's own error says a cancel stopped it; a thrown look-alike is the
      // script's error.
      ...(error instanceof CancelledError ? { cancelled: true as const } : {}),
    };
  }

  // Round-trip through JSON so the caller can never post a value the
  // WebSocket layer would choke on, and so the cap is measured on the exact
  // bytes that go on the wire.
  const json = JSON.stringify(toJsonSafe(value));
  const withNote = note === undefined ? {} : { note };
  if (json === undefined) {
    return { ok: true, ...withNote };
  }
  if (json.length > MAX_RESULT_CHARS) {
    return {
      ok: true,
      truncated: true,
      valuePreview: json.slice(0, MAX_RESULT_CHARS),
      ...withNote,
    };
  }
  return { ok: true, value: JSON.parse(json), ...withNote };
};
