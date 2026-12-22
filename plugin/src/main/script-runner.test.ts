import { describe, expect, test } from "bun:test";
import { guardFigma } from "./script-guard";
import {
  CANCELLED_AFTER_HELPERS,
  MAX_RESULT_CHARS,
  MAX_SCRIPT_CHARS,
  UNGUARDED_NOTE,
  runScript,
} from "./script-runner";

/**
 * Test evaluator. `runScript`'s production default uses *direct* eval so the
 * Figma sandbox's scope proxy is in scope; under Bun there is no sandbox, so
 * indirect eval is both sufficient and safer to reason about.
 */
const evaluate = (source: string): unknown => (0, eval)(source);

describe("runScript", () => {
  test("returns the script's value", async () => {
    expect(await runScript("return 1 + 1", evaluate)).toEqual({ ok: true, value: 2 });
  });

  test("supports top-level await", async () => {
    const outcome = await runScript("const v = await Promise.resolve('done'); return v", evaluate);
    expect(outcome).toEqual({ ok: true, value: "done" });
  });

  test("returns ok with no value when the script returns nothing", async () => {
    expect(await runScript("const unused = 1;", evaluate)).toEqual({ ok: true });
  });

  test("sanitises the returned value", async () => {
    const outcome = await runScript("const o = { name: 'a' }; o.self = o; return o", evaluate);
    expect(outcome).toEqual({ ok: true, value: { name: "a", self: "[circular]" } });
  });

  test("reports a thrown error as name: message", async () => {
    const outcome = await runScript("throw new TypeError('nope')", evaluate);
    expect(outcome).toEqual({ ok: false, error: "TypeError: nope" });
  });

  test("reports a syntax error rather than throwing", async () => {
    const outcome = await runScript("return (", evaluate);
    expect(outcome.ok).toBe(false);
    expect((outcome as { error: string }).error).toContain("SyntaxError");
  });

  test("reports a rejected promise", async () => {
    const outcome = await runScript("await Promise.reject(new Error('async boom'))", evaluate);
    expect(outcome).toEqual({ ok: false, error: "Error: async boom" });
  });

  test("rejects empty code without evaluating anything", async () => {
    const outcome = await runScript("   ", evaluate);
    expect(outcome).toEqual({ ok: false, error: "run_script requires a non-empty `code` string." });
  });

  test("rejects code over the character cap", async () => {
    const outcome = await runScript("//".padEnd(MAX_SCRIPT_CHARS + 1, "x"), evaluate);
    expect(outcome.ok).toBe(false);
    expect((outcome as { error: string }).error).toContain(
      "Split it into smaller run_script calls"
    );
  });

  test("truncates an oversized result instead of returning it whole", async () => {
    const outcome = await runScript(`return "x".repeat(${MAX_RESULT_CHARS + 100})`, evaluate);
    expect(outcome).toMatchObject({ ok: true, truncated: true });
    expect((outcome as { valuePreview: string }).valuePreview).toHaveLength(MAX_RESULT_CHARS);
  });

  describe("scope", () => {
    const makeRelay = () => {
      const calls: unknown[][] = [];
      return {
        calls,
        relay: {
          progress: (...args: unknown[]) => void calls.push(args),
          cancelled: () => false,
        },
      };
    };

    test("script sees the injected figma", async () => {
      const { relay } = makeRelay();
      const outcome = await runScript("return figma.tag", evaluate, {
        figma: { tag: "injected" },
        relay,
      });
      expect(outcome).toEqual({ ok: true, value: "injected" });
    });

    test("script calls relay.progress", async () => {
      const { relay, calls } = makeRelay();
      await runScript("relay.progress(2, 5, 'half')", evaluate, { figma: {}, relay });
      expect(calls).toEqual([[2, 5, "half"]]);
    });

    test("a scope cancelled before the body starts never runs it", async () => {
      const ran: string[] = [];
      for (const code of [
        "globalThis.__ranGuarded = 1; return 1",
        // Falls back to the unguarded form: still checked before the body.
        "const figma = 1; const relay = 2; globalThis.__ranUnguarded = 1; return 1",
      ]) {
        const outcome = await runScript(code, evaluate, {
          figma: {},
          relay: { progress: () => {}, cancelled: () => true },
        });
        // Its body never ran: a structured pre-start answer, not the guard's mid-run cancel.
        expect(outcome).toEqual({
          ok: false,
          error: "Cancelled before it started. Nothing was changed.",
          notStarted: true,
        });
      }
      const g = globalThis as { __ranGuarded?: number; __ranUnguarded?: number };
      if (g.__ranGuarded) ran.push("guarded");
      if (g.__ranUnguarded) ran.push("unguarded");
      delete g.__ranGuarded;
      delete g.__ranUnguarded;
      expect(ran).toEqual([]);
    });

    test("a cancel the guard raises mid-run is marked cancelled; a thrown look-alike is not", async () => {
      let cancelled = false;
      const scope = {
        figma: guardFigma({ ping: () => 1 }, {
          get cancelled() {
            return cancelled;
          },
        } as never),
        relay: { progress: () => {}, cancelled: () => cancelled },
      };
      (globalThis as { __cancelNow?: () => void }).__cancelNow = () => {
        cancelled = true;
      };
      const real = await runScript(
        "figma.ping(); globalThis.__cancelNow(); figma.ping(); return 1",
        evaluate,
        scope
      );
      expect(real).toMatchObject({ ok: false, cancelled: true });
      expect((real as { error: string }).error).toContain("Cancelled by request");
      cancelled = false;
      for (const code of [
        'throw "Cancelled by request"',
        'throw new Error("Cancelled by request")',
        'throw "Cancelled before it started. Nothing was changed."',
      ]) {
        const fake = await runScript(code, evaluate, scope);
        expect(fake.ok).toBe(false);
        expect("cancelled" in fake || "notStarted" in fake).toBe(false);
      }
    });

    test("script declaring const relay still runs", async () => {
      const { relay } = makeRelay();
      const outcome = await runScript("const relay = 41; return relay + 1", evaluate, {
        figma: {},
        relay,
      });
      expect(outcome).toEqual({ ok: true, value: 42 });
    });

    test("retries without relay on any SyntaxError, whatever the engine words it", async () => {
      const { relay } = makeRelay();
      const sources: string[] = [];
      let threw = 0;
      const figmaEngine = (source: string): unknown => {
        sources.push(source);
        if (source.startsWith("(async (__relayFigma, __relayApi)")) {
          threw++;
          throw new SyntaxError("invalid redefinition of parameter name");
        }
        return (0, eval)(source);
      };
      const outcome = await runScript("function relay(){}; return 5", figmaEngine, {
        figma: {},
        relay,
      });
      expect(threw).toBe(1);
      expect(outcome).toEqual({ ok: true, value: 5 });
      expect(sources).toHaveLength(2);
    });

    test("retries on a SyntaxError thrown from another realm (plain object)", async () => {
      const { relay } = makeRelay();
      let threw = 0;
      const foreign = (source: string): unknown => {
        if (source.startsWith("(async (__relayFigma, __relayApi)")) {
          threw++;
          throw { name: "SyntaxError", message: "invalid redefinition of parameter name" };
        }
        return (0, eval)(source);
      };
      const outcome = await runScript("return 6", foreign, { figma: {}, relay });
      expect(threw).toBe(1);
      expect(outcome).toEqual({ ok: true, value: 6 });
    });

    test("a real syntax error is reported after the three compiles, and does not loop", async () => {
      const { relay } = makeRelay();
      const sources: string[] = [];
      const counting = (source: string): unknown => {
        sources.push(source);
        return (0, eval)(source);
      };
      const outcome = await runScript("const = ;", counting, { figma: {}, relay });
      expect(outcome.ok).toBe(false);
      expect((outcome as { error: string }).error).toContain("SyntaxError");
      expect(sources.map((s) => s.slice(0, s.indexOf("=>")))).toEqual([
        "(async (__relayFigma, __relayApi) ",
        "(async (__relayFigma) ",
        "(async (__relayApi) ",
        "(async () ",
      ]);
    });

    test("a script declaring its own figma runs unguarded, once, with a note", async () => {
      const { relay } = makeRelay();
      const g = globalThis as { __r7Runs?: number };
      g.__r7Runs = 0;
      const outcome = await runScript(
        "globalThis.__r7Runs += 1; const figma = { tag: 'own' }; return figma.tag",
        evaluate,
        { figma: { tag: "guarded" }, relay }
      );
      expect(outcome).toEqual({
        ok: true,
        value: "own",
        note: "This script declares its own figma, so it can't be cancelled.",
      });
      expect(g.__r7Runs).toBe(1);
      delete g.__r7Runs;
    });

    test("an unguarded script reports it before its body runs; a guarded one never does", async () => {
      const { relay } = makeRelay();
      const seen: string[] = [];
      const g = globalThis as { __r7Seen?: string[] };
      g.__r7Seen = seen;
      await runScript("globalThis.__r7Seen.push('body'); const figma = 1; return figma", evaluate, {
        figma: {},
        relay,
        onUnguarded: () => seen.push("unguarded"),
      });
      expect(seen).toEqual(["unguarded", "body"]);
      seen.length = 0;
      await runScript("return 1", evaluate, {
        figma: {},
        relay,
        onUnguarded: () => seen.push("unguarded"),
      });
      expect(seen).toEqual([]);
      delete g.__r7Seen;
    });

    test("a script declaring its own figma still has relay", async () => {
      const { relay } = makeRelay();
      const seen: string[] = [];
      const outcome = await runScript(
        "const figma = 1; relay.progress(1, 2); return typeof relay.cancelled",
        evaluate,
        { figma: {}, relay, onUnguarded: () => seen.push("unguarded") }
      );
      expect(outcome).toEqual({ ok: true, value: "function", note: UNGUARDED_NOTE });
      expect(seen).toEqual(["unguarded"]);
      const both = await runScript("const figma = 1, relay = 2; return figma + relay", evaluate, {
        figma: {},
        relay,
      });
      expect(both).toEqual({ ok: true, value: 3, note: UNGUARDED_NOTE });
    });

    // `var figma` may legally redeclare a parameter: it must still take the unguarded form, or
    // a cancel would be promised to a script that no longer calls the guard.
    test("var figma and function figma count as declaring figma too", async () => {
      const { relay } = makeRelay();
      const sources = {
        var: "var figma = { tag: 'own' }; return figma.tag",
        nested: "if (true) { var figma = { tag: 'own' }; } return figma.tag",
        function: "function figma() {} figma.tag = 'own'; return figma.tag",
      };
      for (const code of Object.values(sources)) {
        const seen: string[] = [];
        const outcome = await runScript(code, evaluate, {
          figma: { tag: "guarded" },
          relay,
          onUnguarded: () => seen.push("unguarded"),
        });
        expect(outcome).toMatchObject({ ok: true, value: "own", note: UNGUARDED_NOTE });
        expect(seen).toEqual(["unguarded"]);
      }
    });

    test("assigning to figma fails instead of dropping the guard unseen", async () => {
      const { relay } = makeRelay();
      const outcome = await runScript("figma = { tag: 'own' }; return figma.tag", evaluate, {
        figma: { tag: "guarded" },
        relay,
      });
      expect(outcome).toMatchObject({ ok: false });
      expect((outcome as { error: string }).error).toContain("TypeError");
    });

    test("a script with its own var relay keeps the guarded figma", async () => {
      const { relay } = makeRelay();
      const outcome = await runScript("var relay = 2; return figma.tag + relay", evaluate, {
        figma: { tag: "guarded" },
        relay,
      });
      expect(outcome).toEqual({ ok: true, value: "guarded2" });
    });

    test("a script declaring both figma and relay runs too", async () => {
      const { relay } = makeRelay();
      const outcome = await runScript(
        "let figma = 1; const relay = 2; return figma + relay",
        evaluate,
        {
          figma: {},
          relay,
        }
      );
      expect(outcome).toMatchObject({ ok: true, value: 3 });
    });

    test("only a SyntaxError moves on to the next form", async () => {
      const { relay } = makeRelay();
      let compiles = 0;
      const failing = (): unknown => {
        compiles += 1;
        throw new TypeError("engine broke");
      };
      const outcome = await runScript("return 1", failing, { figma: {}, relay });
      expect(outcome).toEqual({ ok: false, error: "TypeError: engine broke" });
      expect(compiles).toBe(1);
    });

    test("a genuine syntax error is still reported", async () => {
      const { relay } = makeRelay();
      const outcome = await runScript("const = ;", evaluate, { figma: {}, relay });
      expect(outcome.ok).toBe(false);
    });
  });
});

describe("runScript with helpers, cancelled or late", () => {
  /** A guarded scope whose cancel the test flips, and a page the scripts can mark. */
  const guarded = (helperCode: string, mayStart?: () => boolean) => {
    const token = { cancelled: false };
    const marks: string[] = [];
    const real = { mark: (m: string) => marks.push(m), cancel: () => (token.cancelled = true) };
    return {
      token,
      marks,
      scope: {
        figma: guardFigma(real, token),
        relay: { progress: () => {}, cancelled: () => token.cancelled },
        helpers: [{ name: "kit", code: helperCode }],
        ...(mayStart ? { mayStart, tooLate: "too late" } : {}),
      },
    };
  };

  test("cancelled before anything ran: no helper runs, and it says it never started", async () => {
    const { scope, token, marks } = guarded('figma.mark("helper"); return { f: () => 1 };');
    token.cancelled = true;
    const outcome = await runScript("return f();", evaluate, scope);
    expect(outcome).toMatchObject({ ok: false, notStarted: true });
    expect(marks).toEqual([]);
  });

  test("past its deadline: no helper runs", async () => {
    const { scope, marks } = guarded('figma.mark("helper"); return { f: () => 1 };', () => false);
    const outcome = await runScript("return f();", evaluate, scope);
    expect(outcome).toEqual({ ok: false, error: "too late", notStarted: true });
    expect(marks).toEqual([]);
  });

  test("the deadline is asked once: helpers that ran are followed by their script", async () => {
    let asked = 0;
    const { scope } = guarded("return { f: () => 7 };", () => ++asked === 1);
    expect(await runScript("return f();", evaluate, scope)).toEqual({ ok: true, value: 7 });
  });

  test("a cancel while a helper runs is a stopped script, never an unrun one", async () => {
    const { scope, marks } = guarded(
      'figma.mark("helper"); figma.cancel(); figma.mark("after"); return {};'
    );
    const outcome = await runScript('figma.mark("body");', evaluate, scope);
    expect(outcome).toMatchObject({ ok: false, cancelled: true });
    expect("notStarted" in outcome).toBe(false);
    expect(marks).toEqual(["helper"]);
  });

  test("a cancel after the helpers and before the body says what the helpers did remains", async () => {
    const { scope, marks } = guarded('figma.mark("helper"); figma.cancel(); return {};');
    const outcome = await runScript('figma.mark("body");', evaluate, scope);
    expect(outcome).toEqual({ ok: false, error: CANCELLED_AFTER_HELPERS, cancelled: true });
    expect(marks).toEqual(["helper"]);
  });

  test("a helper can't drop the guard with var figma", async () => {
    const { scope } = guarded("var figma = {}; return {};");
    const outcome = await runScript("return 1;", evaluate, scope);
    expect(outcome).toMatchObject({ ok: false });
    expect((outcome as { error: string }).error).toContain('helper "kit"');
  });

  test("nor can a script that uses helpers", async () => {
    const { scope } = guarded("return {};");
    const outcome = await runScript("var figma = {}; return 1;", evaluate, scope);
    expect(outcome).toEqual({
      ok: false,
      error: "A script that uses helpers can't declare its own figma.",
    });
  });
});
