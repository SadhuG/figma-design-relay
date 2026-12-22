import { describe, expect, test } from "bun:test";
import {
  MAX_HELPER_CHARS,
  MAX_USE,
  deleteHelper,
  evaluateHelpers,
  helperAt,
  helperAt,
  helperParams,
  listHelpers,
  loadHelpers,
  saveHelper,
  type HelperRoot,
} from "./helpers-store";
import { runScript } from "./script-runner";

const evaluate = (source: string): unknown => (0, eval)(source);

/** A stand-in for figma.root: plugin data in a Map. */
const fakeRoot = (): HelperRoot & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return {
    data,
    getPluginData: (key) => data.get(key) ?? "",
    setPluginData: (key, value) => {
      if (value === "") data.delete(key);
      else data.set(key, value);
    },
    getPluginDataKeys: () => [...data.keys()],
  };
};

const relay = { progress: () => {}, cancelled: () => false } as never;

describe("script helper store", () => {
  test("save, list and delete round trip", () => {
    const root = fakeRoot();
    root.setPluginData("somethingElse", "keep");
    saveHelper(root, "slug-tools", "return { slug: (s) => s.toLowerCase() };");
    saveHelper(root, "colors", "return { red: { r: 1, g: 0, b: 0 } };");
    expect(root.data.has("relayHelper:colors")).toBe(true);
    expect(listHelpers(root).map((h) => h.name)).toEqual(["colors", "slug-tools"]);
    expect(listHelpers(root)[1]).toMatchObject({
      name: "slug-tools",
      characters: "return { slug: (s) => s.toLowerCase() };".length,
    });
    // Saving again replaces.
    saveHelper(root, "colors", "return {};");
    expect(loadHelpers(root, ["colors"])).toEqual([{ name: "colors", code: "return {};" }]);
    expect(deleteHelper(root, "colors")).toEqual({ deleted: true });
    expect(deleteHelper(root, "colors")).toEqual({ deleted: false });
    expect(listHelpers(root).map((h) => h.name)).toEqual(["slug-tools"]);
    expect(root.data.get("somethingElse")).toBe("keep");
  });

  test("name and size limits", () => {
    const root = fakeRoot();
    for (const bad of ["", "Upper", "1abc", "has space", "a".repeat(41), "under_score"]) {
      expect(() => saveHelper(root, bad, "return {};")).toThrow(/name/i);
    }
    expect(() => saveHelper(root, "a".repeat(40), "return {};")).not.toThrow();
    expect(() => saveHelper(root, "big", "x".repeat(MAX_HELPER_CHARS + 1))).toThrow(/50000/);
    expect(() => saveHelper(root, "big", "x".repeat(MAX_HELPER_CHARS))).not.toThrow();
    expect(() => saveHelper(root, "empty", "  ")).toThrow(/code/);
    expect(() => deleteHelper(root, "Bad Name")).toThrow(/name/i);
  });

  test("an unknown helper name says how to list them", () => {
    expect(() => loadHelpers(fakeRoot(), ["nope"])).toThrow(
      'No helper named "nope" in this file. Call script_helpers with action list.'
    );
  });

  test("use takes at most five helpers", () => {
    const root = fakeRoot();
    const names = ["a", "b", "c", "d", "e", "f"];
    for (const n of names) saveHelper(root, n, "return {};");
    expect(MAX_USE).toBe(5);
    expect(() => loadHelpers(root, names)).toThrow(/at most 5/);
    expect(loadHelpers(root, names.slice(0, 5))).toHaveLength(5);
  });
});

describe("helperParams", () => {
  test("lists the export names and values in order", () => {
    const fn = () => 1;
    const out = helperParams([
      { name: "a", exports: { one: fn } },
      { name: "b", exports: { two: 2 } },
    ]);
    expect(out.names).toEqual(["one", "two"]);
    expect(out.values).toEqual([fn, 2]);
  });

  test("duplicate export names are refused with both helper names", () => {
    expect(() =>
      helperParams([
        { name: "first", exports: { clash: 1 } },
        { name: "second", exports: { clash: 2 } },
      ])
    ).toThrow(/"first".*"second".*"clash"/);
  });

  test("export names that cannot be parameters are refused", () => {
    expect(() => helperParams([{ name: "h", exports: { "not-valid": 1 } }])).toThrow(/h/);
    expect(() => helperParams([{ name: "h", exports: { figma: 1 } }])).toThrow(/figma/);
    expect(() => helperParams([{ name: "h", exports: { relay: 1 } }])).toThrow(/relay/);
  });

  test.each(["class", "await", "yield", "let", "static", "new", "default", "arguments", "eval"])(
    "the reserved word %s is refused as an export name, naming helper and word",
    (word) => {
      expect(() => helperParams([{ name: "h", exports: { [word]: 1 } }])).toThrow(
        new RegExp(`helper "h".*"${word}"`)
      );
    }
  );
});

describe("helperAt", () => {
  const withStack = (error: Error, frames: string[]): Error => {
    error.stack = [`${error.name}: ${error.message}`, ...frames].join("\n");
    return error;
  };

  test("a stack holding only runner frames gives no line", () => {
    const error = withStack(new Error("x"), [
      "    at runScript (script-runner.ts:90:5)",
      "    at eval (eval at <anonymous> (a.js:1:1), <anonymous>:4:9)",
    ]);
    expect(helperAt(error, ["boom"])?.line).toBeUndefined();
  });

  test("a frame naming the helper's source gives its line, less the wrapper line", () => {
    const error = withStack(new Error("x"), [
      "    at eval (relay-helper-boom:5:3)",
      "    at runScript (script-runner.ts:90:5)",
    ]);
    expect(helperAt(error, ["boom"])?.line).toBe(4);
    expect(helperAt(error, ["other"])?.line).toBeUndefined();
  });

  test("a SyntaxError thrown while a helper runs (JSON.parse) keeps its helper line", () => {
    const error = withStack(new SyntaxError("bad"), ["    at eval (relay-helper-boom:5:3)"]);
    expect(helperAt(error, ["boom"])?.line).toBe(4);
  });

  test("a SyntaxError with no helper frame gets no line", () => {
    const error = withStack(new SyntaxError("bad"), ["    at runScript (script-runner.ts:90:5)"]);
    expect(helperAt(error, ["boom"])?.line).toBeUndefined();
  });
});

describe("helper attribution while the script runs", () => {
  const relayStub = relay;
  test("a runtime SyntaxError inside a helper's function names the helper", async () => {
    const outcome = await runScript("return parse('{');", evaluate, {
      figma: {},
      relay: relayStub,
      helpers: [
        { name: "json-tools", code: "const parse = (s) => JSON.parse(s);\nreturn { parse };" },
      ],
    });
    expect(outcome.ok).toBe(false);
    expect((outcome as { error: string }).error).toMatch(
      /^SyntaxError: .*\(thrown in helper "json-tools" line 1\)$/
    );
  });

  test("an export getter that throws is blamed on its helper", async () => {
    const outcome = await runScript("return 1;", evaluate, {
      figma: {},
      relay: relayStub,
      helpers: [
        {
          name: "lazy",
          code: "return { get value() { throw new Error('not ready'); } };",
        },
      ],
    });
    expect(outcome.ok).toBe(false);
    expect((outcome as { error: string }).error).toContain('helper "lazy"');
    expect((outcome as { error: string }).error).toContain("not ready");
  });
});

describe("saveHelper storage", () => {
  test("a failed save keeps Figma's message and gives the per-helper limit", () => {
    const root = fakeRoot();
    root.setPluginData = () => {
      throw new Error("data size exceeded");
    };
    expect(() => saveHelper(root, "a", "return {};")).toThrow(
      "data size exceeded. Figma stores at most 100 kB per helper; shorten this helper (non-ASCII characters take more room) or split it."
    );
  });
});

describe("evaluateHelpers", () => {
  test("a cancel while one helper runs keeps the next from starting", async () => {
    let cancelled = false;
    const ran: string[] = [];
    const figmaStub = { mark: (name: string) => ran.push(name), cancel: () => (cancelled = true) };
    await evaluateHelpers(
      [
        { name: "first", code: `figma.mark("first"); figma.cancel(); await 0; return { a: 1 };` },
        { name: "second", code: `figma.mark("second"); return { b: 2 };` },
      ],
      evaluate,
      figmaStub,
      { progress: () => {}, cancelled: () => cancelled } as never
    );
    expect(ran).toEqual(["first"]);
  });

  test("a helper that does not return an object is refused", async () => {
    const out = await evaluateHelpers([{ name: "bad", code: "return 5;" }], evaluate, {}, relay);
    expect(out).toEqual({ ok: false, error: expect.stringContaining('helper "bad"') });
    const arr = await evaluateHelpers([{ name: "arr", code: "return [1];" }], evaluate, {}, relay);
    expect(arr.ok).toBe(false);
  });

  test("helper error names the helper and line", async () => {
    const out = await evaluateHelpers(
      [{ name: "boom", code: "const a = 1;\nconst b = 2;\nthrow new Error('bad thing');" }],
      evaluate,
      {},
      relay
    );
    expect(out.ok).toBe(false);
    expect((out as { error: string }).error).toBe('helper "boom" line 3: Error: bad thing');
  });

  test("a helper error without a usable stack omits the line", async () => {
    const out = await evaluateHelpers(
      [{ name: "plain", code: "throw { name: 'Odd', message: 'no stack' };" }],
      evaluate,
      {},
      relay
    );
    expect((out as { error: string }).error).toBe('helper "plain": Odd: no stack');
  });

  test("a helper gets the same guarded figma", async () => {
    const guarded = { tag: "guarded" };
    const out = await evaluateHelpers(
      [{ name: "g", code: "return { tag: figma.tag };" }],
      evaluate,
      guarded,
      relay
    );
    expect(out).toMatchObject({ ok: true, names: ["tag"], values: ["guarded"] });
  });
});

describe("run_script with helpers", () => {
  const scope = (helpers: Array<{ name: string; code: string }>, figma: unknown = { v: 7 }) => ({
    figma,
    relay,
    helpers,
  });

  test("script sees helper exports", async () => {
    const outcome = await runScript(
      "return [double(figma.v), PI2];",
      evaluate,
      scope([{ name: "math", code: "return { double: (n) => n * 2, PI2: 6.28 };" }])
    );
    expect(outcome).toEqual({ ok: true, value: [14, 6.28] });
  });

  test("the script still gets relay", async () => {
    const outcome = await runScript(
      "return typeof relay.cancelled + typeof x;",
      evaluate,
      scope([{ name: "h", code: "return { x: 1 };" }])
    );
    expect(outcome).toEqual({ ok: true, value: "functionnumber" });
  });

  test("a script declaring its own relay still runs, without relay", async () => {
    const outcome = await runScript(
      "const relay = 5; return [relay, x];",
      evaluate,
      scope([{ name: "h", code: "return { x: 1 };" }])
    );
    expect(outcome).toEqual({ ok: true, value: [5, 1] });
  });

  test("a script declaring its own figma is refused, never run unguarded", async () => {
    let ran = false;
    const outcome = await runScript(
      "const figma = { v: 1 }; globalThis.__ran = true; return x;",
      (source) => {
        ran = true;
        return evaluate(source);
      },
      { ...scope([{ name: "h", code: "return { x: 1 };" }]), onUnguarded: () => (ran = true) }
    );
    expect(outcome).toEqual({
      ok: false,
      error: "A script that uses helpers can't declare its own figma.",
    });
    expect((globalThis as { __ran?: boolean }).__ran).toBeUndefined();
  });

  test("a real syntax error with helpers is reported as the script's own", async () => {
    const outcome = await runScript(
      "return (",
      evaluate,
      scope([{ name: "h", code: "return { x: 1 };" }])
    );
    expect(outcome.ok).toBe(false);
    expect((outcome as { error: string }).error).toContain("SyntaxError");
  });

  test("duplicate exports fail the script before it runs", async () => {
    const outcome = await runScript(
      "globalThis.__ran2 = true; return 1;",
      evaluate,
      scope([
        { name: "one", code: "return { dup: 1 };" },
        { name: "two", code: "return { dup: 2 };" },
      ])
    );
    expect(outcome.ok).toBe(false);
    expect((outcome as { error: string }).error).toMatch(/one.*two/);
    expect((globalThis as { __ran2?: boolean }).__ran2).toBeUndefined();
  });

  test("a helper error is returned as the script's error", async () => {
    const outcome = await runScript(
      "return 1;",
      evaluate,
      scope([{ name: "bad", code: "throw new Error('x');" }])
    );
    expect(outcome).toEqual({ ok: false, error: 'helper "bad" line 1: Error: x' });
  });
});

describe("runScript with helpers", () => {
  const scope = () => ({ figma: {}, relay });

  test("a syntax error in the script fails before any helper runs", async () => {
    (globalThis as { __helperRan?: boolean }).__helperRan = false;
    const outcome = await runScript("return (;", evaluate, {
      ...scope(),
      helpers: [{ name: "side", code: "globalThis.__helperRan = true; return {};" }],
    });
    expect(outcome).toEqual({ ok: false, error: expect.stringContaining("SyntaxError") });
    expect((globalThis as { __helperRan?: boolean }).__helperRan).toBe(false);
  });

  test("a script declaring its own figma fails before any helper runs", async () => {
    (globalThis as { __helperRan?: boolean }).__helperRan = false;
    const outcome = await runScript("const figma = 1; return figma;", evaluate, {
      ...scope(),
      helpers: [{ name: "side", code: "globalThis.__helperRan = true; return {};" }],
    });
    expect(outcome).toEqual({
      ok: false,
      error: "A script that uses helpers can't declare its own figma.",
    });
    expect((globalThis as { __helperRan?: boolean }).__helperRan).toBe(false);
  });

  test("a fine script still runs its helpers first", async () => {
    const outcome = await runScript("return double(4);", evaluate, {
      ...scope(),
      helpers: [{ name: "math", code: "return { double: (n) => n * 2 };" }],
    });
    expect(outcome).toEqual({ ok: true, value: 8 });
  });

  test("an error thrown inside a helper's function while the script runs names the helper and line", async () => {
    const outcome = await runScript("const a = 1;\nreturn check(a);", evaluate, {
      ...scope(),
      helpers: [
        { name: "guard", code: "return { ok: () => true };" },
        {
          name: "guard-two",
          code: "const limit = 0;\nconst check = (n) => {\n  if (n > limit) throw new Error('too big');\n  return n;\n};\nreturn { check };",
        },
      ],
    });
    expect(outcome).toEqual({
      ok: false,
      error: 'Error: too big (thrown in helper "guard-two" line 3)',
    });
  });

  test("an error from the script's own code names no helper", async () => {
    const outcome = await runScript("throw new Error('mine');", evaluate, {
      ...scope(),
      helpers: [{ name: "math", code: "return { double: (n) => n * 2 };" }],
    });
    expect(outcome).toEqual({ ok: false, error: "Error: mine" });
  });
});

describe("helperAt", () => {
  test("a frame of a longer helper name is not taken for its prefix", () => {
    const error = new Error("x");
    error.stack = ["Error: x", "    at check (relay-helper-guard-two:4:11)"].join("\n");
    expect(helperAt(error, ["guard", "guard-two"])).toEqual({ name: "guard-two", line: 3 });
    expect(helperAt(error, ["guard"])).toBeUndefined();
  });
});
