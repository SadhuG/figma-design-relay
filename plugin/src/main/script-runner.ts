import { evalDirect } from "./eval-direct";
import { evaluateHelpers, helperAt, type HelperSource } from "./helpers-store";
import type { RelayScriptApi } from "./script-guard";
import { toJsonSafe } from "./script-result";

/** Largest script accepted, in characters. Mirrored by the server's Zod schema. */
export const MAX_SCRIPT_CHARS = 100_000;

/** Largest serialised result returned in full, in characters. */
export const MAX_RESULT_CHARS = 200_000;

export type ScriptOutcome =
  | { ok: true; value?: unknown; note?: string }
  | { ok: true; truncated: true; valuePreview: string; note?: string }
  | { ok: false; error: string };

/** The note a script gets when it declared its own `figma` and so ran without the guard. */
export const UNGUARDED_NOTE = "This script declares its own figma, so it can't be cancelled.";

/** What a script gets when it uses helpers but declares its own `figma`. */
export const HELPERS_OWN_FIGMA = "A script that uses helpers can't declare its own figma.";

/** A declaration of `figma` in the script's source, the usual cause of both forms failing. */
const DECLARES_FIGMA = /\b(?:const|let|var|function|class)\s+figma\b/;

/** The parameter lists tried in order when a scope is given; each retry follows a SyntaxError. */
const SCOPED_FORMS: ReadonlyArray<ReadonlyArray<string>> = [["figma", "relay"], ["figma"], []];

/**
 * Executes agent-authored JavaScript against the Figma Plugin API.
 *
 * The source is wrapped in an async arrow function before evaluation, so the
 * script gets both top-level `await` and top-level `return`.
 *
 * @param code - The script source.
 * @param evaluate - Evaluator, injectable for tests. Defaults to direct eval.
 * @param scope - Optional `figma` and `relay` handed to the script as arguments.
 *   On a SyntaxError (for example a script declaring its own `relay` or `figma`) it
 *   recompiles with `(figma)`, then with `()`, the old unguarded form. Only the
 *   wrapper is compiled each time; the script body runs once. A script that needed
 *   `()` can't be cancelled, and its result says so in `note`. A real syntax error
 *   fails all three and is reported as the script's own.
 * @returns The sanitised script value, or a structured failure.
 */
export const runScript = async (
  code: string,
  evaluate: (source: string) => unknown = evalDirect,
  scope?: {
    figma: unknown;
    relay: RelayScriptApi;
    /** Hears, before the body runs, that the script fell back to the unguarded `()` form. */
    onUnguarded?: () => void;
    /** Saved helpers to run first; their exports become extra parameters of the script. */
    helpers?: readonly HelperSource[];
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
    // With helpers, the unguarded `()` form is not tried: a script can't opt out of the guard.
    let extraNames: string[] = [];
    let extraValues: unknown[] = [];
    if (scope?.helpers && scope.helpers.length > 0) {
      // Compile the script alone first (compiling runs nothing): a syntax error, or a script
      // declaring its own `figma`, fails before any helper has side effects. The helpers'
      // export names aren't known yet, so a clash with one of those is still caught below.
      for (const [index, params] of SCOPED_FORMS.slice(0, 2).entries()) {
        try {
          evaluate(`(async (${params.join(", ")}) => {\n${code}\n})`);
          break;
        } catch (error) {
          const syntax = (error as { name?: unknown } | null)?.name === "SyntaxError";
          if (index === 0 && syntax) continue;
          if (syntax && DECLARES_FIGMA.test(code)) return { ok: false, error: HELPERS_OWN_FIGMA };
          throw error;
        }
      }
      const loaded = await evaluateHelpers(scope.helpers, evaluate, scope.figma, scope.relay);
      if (!loaded.ok) return { ok: false, error: loaded.error };
      extraNames = loaded.names;
      extraValues = loaded.values;
    }
    const withHelpers = extraNames.length > 0 || (scope?.helpers?.length ?? 0) > 0;
    const forms: ReadonlyArray<ReadonlyArray<string>> = !scope
      ? [[]]
      : withHelpers
        ? [
            ["figma", "relay", ...extraNames],
            ["figma", ...extraNames],
          ]
        : SCOPED_FORMS;
    for (const [index, params] of forms.entries()) {
      try {
        factory = evaluate(`(async (${params.join(", ")}) => {\n${code}\n})`);
      } catch (error) {
        // Engines word a redeclared parameter differently (Figma: "invalid redefinition of
        // parameter name"), so retry on any SyntaxError; a real one fails every form.
        const last = index === forms.length - 1;
        const syntax = (error as { name?: unknown } | null)?.name === "SyntaxError";
        if (last && withHelpers && syntax && DECLARES_FIGMA.test(code)) {
          return { ok: false, error: HELPERS_OWN_FIGMA };
        }
        if (last || (error as { name?: unknown } | null)?.name !== "SyntaxError") throw error;
        continue;
      }
      args = params.map((name) =>
        name === "figma"
          ? scope!.figma
          : name === "relay"
            ? scope!.relay
            : extraValues[extraNames.indexOf(name)]
      );
      if (scope && params.length === 0) {
        note = UNGUARDED_NOTE;
        scope.onUnguarded?.();
      }
      break;
    }
    if (typeof factory !== "function") {
      return { ok: false, error: "Script did not compile to a callable function." };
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
