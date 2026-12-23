import { describe, expect, test } from "bun:test";
import { NotStartedError, PREPARED_TOO_LATE_MESSAGE } from "./edit-queue";
import { CancelledError, guardFigma } from "./script-guard";
import {
  CANCELLED_AFTER_HELPERS,
  MAX_RESULT_CHARS,
  MAX_SCRIPT_CHARS,
  UNGUARDED_NOTE,
  helperAt,
  runScript,
  type ScriptScope,
} from "./script-runner";

/** Indirect eval is enough here: only Figma's sandbox needs the runner's direct one. */
const evaluate = (source: string): unknown => (0, eval)(source);

/** A run's answer, with a failure as `[kind, message]`. */
const run = (code: string, scope?: Partial<ScriptScope>, engine = evaluate): Promise<unknown> => {
  const relay = { progress: () => {}, cancelled: () => false };
  return runScript(code, engine, scope && { figma: {}, relay, ...scope }).catch((error: Error) => [
    error instanceof NotStartedError
      ? "not started"
      : error instanceof CancelledError
        ? "cancelled"
        : "failed",
    error.message,
  ]);
};

const helper = (name: string, code: string) => ({ name, code });
const failed = (message: string) => ["failed", message];

/** What scripts under test leave behind, by pushing to the global `seen`. */
const seen = ((globalThis as Record<string, unknown>).seen = [] as unknown[]);

describe("runScript", () => {
  test("answers a script's value, made safe to send, or its error by name", async () => {
    const outcomes: Array<[code: string, outcome: unknown]> = [
      ["return 1 + 1", { ok: true, value: 2 }],
      ["const v = await Promise.resolve('done'); return v", { ok: true, value: "done" }],
      ["const unused = 1;", { ok: true }],
      [
        "const o = { name: 'a' }; o.self = o; return o",
        { ok: true, value: { name: "a", self: "[circular]" } },
      ],
      ["throw new TypeError('nope')", failed("TypeError: nope")],
      ["await Promise.reject(new Error('async boom'))", failed("Error: async boom")],
      ["return (", failed(expect.stringContaining("SyntaxError") as never)],
      ["   ", failed("run_script requires a non-empty `code` string.")],
      [
        "//".padEnd(MAX_SCRIPT_CHARS + 1, "x"),
        failed(expect.stringContaining("Split it into smaller run_script calls") as never),
      ],
      [
        `return "x".repeat(${MAX_RESULT_CHARS + 100})`,
        { ok: true, truncated: true, valuePreview: `"${"x".repeat(MAX_RESULT_CHARS - 1)}` },
      ],
    ];
    for (const [code, outcome] of outcomes) expect(await run(code)).toEqual(outcome);
  });

  test("gives the script its figma and relay, and says when its own figma drops the guard", async () => {
    const own = { ok: true, value: "own", note: UNGUARDED_NOTE };
    const outcomes: Array<[code: string, outcome: unknown, unguarded?: true]> = [
      ["return figma.tag", { ok: true, value: "guarded" }],
      ["const relay = 41; return relay + 1", { ok: true, value: 42 }],
      ["var relay = 2; return figma.tag + relay", { ok: true, value: "guarded2" }],
      ["const figma = { tag: 'own' }; return figma.tag", own, true],
      // `var figma` may legally redeclare a parameter: a cancel must not be promised to it.
      ["var figma = { tag: 'own' }; return figma.tag", own, true],
      ["if (true) { var figma = { tag: 'own' }; } return figma.tag", own, true],
      ["function figma() {} figma.tag = 'own'; return figma.tag", own, true],
      ["const figma = { tag: 'own' }; relay.progress(1); return figma.tag", own, true],
      ["let figma = 1; const relay = 2; return figma + relay", { ...own, value: 3 }, true],
      ["const = ;", failed(expect.stringContaining("SyntaxError") as never)],
      ["figma = 1; return 1", failed(expect.stringContaining("TypeError") as never)],
    ];
    for (const [code, outcome, unguarded] of outcomes) {
      seen.length = 0;
      const answer = await run(`seen.push('body'); ${code}`, {
        figma: { tag: "guarded" },
        onUnguarded: () => seen.push("unguarded"),
      });
      expect([code, answer]).toEqual([code, outcome]);
      const ran = !Array.isArray(answer) || code.startsWith("figma =");
      expect(seen).toEqual([...(unguarded ? ["unguarded"] : []), ...(ran ? ["body"] : [])]);
    }
  });

  // Engines word a redeclaration differently, and the sandbox's error is another realm's.
  test("tries the next form on any SyntaxError, and on nothing else", async () => {
    const compiles: string[] = [];
    const engine = (error: unknown, until: number) => (source: string) => {
      compiles.push(source.slice(0, source.indexOf("=>")));
      if (compiles.length <= until) throw error;
      return evaluate(source);
    };
    const foreign = { name: "SyntaxError", message: "invalid redefinition of parameter name" };
    expect(await run("return 6", {}, engine(foreign, 1))).toEqual({ ok: true, value: 6 });
    compiles.length = 0;
    expect(await run("return 1", {}, engine(new SyntaxError("x"), 9))).toEqual(
      failed("SyntaxError: x")
    );
    expect(compiles).toEqual([
      "(async (__relayFigma, __relayApi) ",
      "(async (__relayFigma) ",
      "(async (__relayApi) ",
      "(async () ",
    ]);
    compiles.length = 0;
    const broken = failed("TypeError: engine broke");
    expect(await run("return 1", {}, engine(new TypeError("engine broke"), 9))).toEqual(broken);
    expect(compiles).toHaveLength(1);
  });

  test("a cancel or a passed deadline before the body starts never runs it", async () => {
    seen.length = 0;
    const cancelled = { relay: { progress: () => {}, cancelled: () => true } };
    for (const declares of ["", "const figma = 1, relay = 2; "]) {
      const code = `${declares}seen.push(1)`;
      expect(await run(code, cancelled)).toEqual([
        "not started",
        "Cancelled before it started. Nothing was changed.",
      ]);
      const late = ["not started", PREPARED_TOO_LATE_MESSAGE];
      expect(await run(code, { mayStart: () => false })).toEqual(late);
    }
    expect(seen).toEqual([]);
  });
});

describe("runScript with helpers", () => {
  /** A guarded scope a script can mark and cancel through its figma. */
  const guarded = (code: string, mayStart?: () => boolean, cancelled = false) => {
    seen.length = 0;
    const token = { cancelled };
    const real = {
      mark: (m: string) => void seen.push(m),
      cancel: () => void (token.cancelled = true),
    };
    return {
      figma: guardFigma(real, token),
      relay: { progress: () => {}, cancelled: () => token.cancelled },
      helpers: [helper("kit", code)],
      mayStart,
    };
  };

  test("the script gets their exports, beside figma and relay", async () => {
    const helpers = [helper("math", "return { double: (n) => n * 2, tag: figma.tag };")];
    const scope = { figma: { tag: "guarded" }, helpers };
    const value = (v: unknown) => ({ ok: true, value: v });
    expect(await run("return [double(4), tag, typeof relay.cancelled]", scope)).toEqual(
      value([8, "guarded", "function"])
    );
    expect(await run("const relay = 5; return [relay, tag]", scope)).toEqual(value([5, "guarded"]));
  });

  test("the script's own syntax error, or its own figma, comes before any helper runs", async () => {
    const scope = guarded('figma.mark("helper"); return {};');
    expect(await run("return (;", scope)).toEqual(
      failed(expect.stringContaining("SyntaxError") as never)
    );
    const ownFigma = failed("A script that uses helpers can't declare its own figma.");
    for (const code of ["const figma = 1; return figma;", "var figma = {}; return 1;"]) {
      expect(await run(code, scope)).toEqual(ownFigma);
    }
    expect(seen).toEqual([]);
  });

  test("a failing helper is named, with its line when the stack has one", async () => {
    const failures: Array<[code: string, message: string | RegExp]> = [
      [
        "const a = 1;\nconst b = 2;\nthrow new Error('bad thing');",
        'helper "h" line 3: Error: bad thing',
      ],
      ["throw { name: 'Odd', message: 'no stack' };", 'helper "h": Odd: no stack'],
      ["return { get x() { throw new Error('lazy'); } };", /^helper "h" line 1: Error: lazy$/],
      ["\nJSON.parse('{'); return {};", /^helper "h"( line \d+)?: SyntaxError/],
      ["return 5;", /^helper "h" must return an object/],
      ["return [1];", /^helper "h" must return an object/],
      ["var figma = {}; return {};", /^helper "h".*SyntaxError/],
      ["return { 'not-valid': 1 };", /^helper "h" exports "not-valid"/],
      ["return { figma: 1 };", /exports "figma"/],
      ["return { await: 1 };", /exports "await"/],
      ["return { __relayApi: 1 };", /exports "__relayApi"/],
    ];
    for (const [code, message] of failures) {
      const [kind, text] = (await run("seen.push('ran')", {
        helpers: [helper("h", code)],
      })) as string[];
      expect([code, kind]).toEqual([code, "failed"]);
      expect(text).toMatch(message);
    }
    const twice = [helper("one", "return { dup: 1 };"), helper("two", "return { dup: 2 };")];
    expect(await run("return 1", { helpers: twice })).toEqual(
      failed('Helpers "one" and "two" both export "dup". Rename one export.')
    );
    expect(seen).not.toContain("ran");
  });

  test("an error inside a helper's function names it; the script's own error names none", async () => {
    const helpers = [
      helper("guard", "return { ok: () => true };"),
      helper(
        "guard-two",
        "const limit = 0;\nconst check = (n) => {\n  if (n > limit) throw new Error('too big');\n  return n;\n};\nreturn { check };"
      ),
    ];
    expect(await run("return check(1);", { helpers })).toEqual(
      failed('Error: too big (thrown in helper "guard-two" line 3)')
    );
    expect(await run("throw new Error('mine');", { helpers })).toEqual(failed("Error: mine"));
  });

  test("a cancel or the deadline before them stops them; after them, it says what remains", async () => {
    const mark = 'figma.mark("helper"); return { f: () => 7 };';
    expect(await run("return f()", guarded(mark, undefined, true))).toEqual([
      "not started",
      "Cancelled before it started. Nothing was changed.",
    ]);
    expect(
      await run(
        "return f()",
        guarded(mark, () => false)
      )
    ).toEqual(["not started", PREPARED_TOO_LATE_MESSAGE]);
    expect(seen).toEqual([]);
    // The deadline is asked once: helpers that ran are followed by their script.
    let asked = 0;
    const once = guarded(mark, () => ++asked === 1);
    expect(await run("return f()", once)).toEqual({ ok: true, value: 7 });

    const during = guarded('figma.mark("helper"); figma.cancel(); figma.mark("after"); return {};');
    expect(await run('figma.mark("body")', during)).toEqual([
      "cancelled",
      expect.stringMatching(/^helper "kit".*Cancelled by request/),
    ]);
    expect(seen).toEqual(["helper"]);
    const after = guarded('figma.mark("helper"); figma.cancel(); return {};');
    after.helpers.push(helper("next", 'figma.mark("next"); return {};'));
    expect(await run('figma.mark("body")', after)).toEqual(["cancelled", CANCELLED_AFTER_HELPERS]);
    expect(seen).toEqual(["helper"]);
  });

  test("a cancel the guard raises mid-run is a cancel; a thrown look-alike is not", async () => {
    const code = "figma.mark(1); figma.cancel(); figma.mark(2)";
    const [kind, message] = (await run(code, guarded("return {};"))) as string[];
    expect([kind, message]).toEqual(["cancelled", "Error: Cancelled by request"]);
    for (const thrown of [
      '"Cancelled by request"',
      'new Error("Cancelled by request")',
      '"Cancelled before it started. Nothing was changed."',
    ]) {
      expect(((await run(`throw ${thrown}`, guarded("return {};"))) as string[])[0]).toBe("failed");
    }
  });
});

test("helperAt reads the topmost frame of a named helper, less the wrapper's line", () => {
  const at = (stack: string[], ...names: string[]) =>
    helperAt({ stack: ["Error: relay-helper-boom:9:9", ...stack].join("\n") }, names);
  const runner = "    at runScript (code.js:10:5)";
  expect(at([runner], "boom")).toBeUndefined();
  expect(at([runner, "    at f (relay-helper-boom:5:11)"], "boom")).toEqual({
    name: "boom",
    line: 4,
  });
  expect(at(["    at relay-helper-boom:5"], "boom")).toEqual({ name: "boom", line: 4 });
  expect(at(["    at relay-helper-boom:1:2"], "boom")).toBeUndefined();
  expect(at(["    at check (relay-helper-guard-two:4:11)"], "guard", "guard-two")).toEqual({
    name: "guard-two",
    line: 3,
  });
  expect(at(["    at check (relay-helper-guard-two:4:11)"], "guard")).toBeUndefined();
  expect(helperAt("no stack", ["boom"])).toBeUndefined();
});
