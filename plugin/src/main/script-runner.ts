import { evalDirect } from "./eval-direct";
import { CANCELLED_BEFORE_START } from "./edit-queue";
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

/**
 * How each scoped name reaches the script: a binding in the body's own scope, not a parameter,
 * because `var figma` may legally redeclare a parameter and would drop the guard unseen. As
 * `const`, assigning to figma fails too. All on the first line, so line numbers don't move.
 */
const BINDINGS = {
  figma: "const figma = __relayFigma;",
  relay: "let relay = __relayApi;",
} as const;
const PARAMETERS = { figma: "__relayFigma", relay: "__relayApi" } as const;

/** The names bound in each form tried when a scope is given; each retry follows a SyntaxError. */
const SCOPED_FORMS: ReadonlyArray<ReadonlyArray<"figma" | "relay">> = [
  ["figma", "relay"],
  ["figma"],
  ["relay"],
  [],
];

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
    const forms = scope ? SCOPED_FORMS : [[]];
    for (const [index, params] of forms.entries()) {
      try {
        const names = params.map((name) => PARAMETERS[name]).join(", ");
        const bindings = params.map((name) => ` ${BINDINGS[name]}`).join("");
        factory = evaluate(`(async (${names}) => {${bindings}\n${code}\n})`);
      } catch (error) {
        // Engines word a redeclaration differently, so retry on any SyntaxError; a real one
        // fails every form.
        const last = index === forms.length - 1;
        if (last || (error as { name?: unknown } | null)?.name !== "SyntaxError") throw error;
        continue;
      }
      args = params.map((name) => scope![name]);
      if (scope && !params.includes("figma")) {
        note = UNGUARDED_NOTE;
        scope.onUnguarded?.();
      }
      break;
    }
    if (typeof factory !== "function") {
      return { ok: false, error: "Script did not compile to a callable function." };
    }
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
    value = await (factory as (...a: unknown[]) => Promise<unknown>)(...args);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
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
