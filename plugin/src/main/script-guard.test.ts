import { describe, expect, test } from "bun:test";
import { guardFigma, type CancelToken } from "./script-guard";

const makeFigma = () => {
  const mixed = Symbol("mixed");
  const node = { id: "1:2", type: "FRAME", name: "n" };
  const figma = {
    mixed,
    node,
    value: 7,
    variables: {
      calls: 0,
      async getLocalVariablesAsync(this: { calls: number }) {
        this.calls += 1;
        return [this.calls];
      },
    },
    own: "x",
    getOwn(this: { own: string }) {
      return this.own;
    },
    currentPage: "p1" as unknown,
  };
  return figma;
};

describe("guardFigma", () => {
  test("guard passes reads before cancel", () => {
    const token: CancelToken = { cancelled: false };
    const guarded = guardFigma(makeFigma(), token);
    expect(guarded.value).toBe(7);
    expect("value" in guarded).toBe(true);
  });

  test("guard throws on the next read after cancel", () => {
    const token: CancelToken = { cancelled: false };
    const guarded = guardFigma(makeFigma(), token);
    expect(guarded.value).toBe(7);
    token.cancelled = true;
    expect(() => guarded.value).toThrow("Cancelled by request");
    expect(() => guarded.variables).toThrow("Cancelled by request");
  });

  test("figma.mixed is identical through the guard", () => {
    const figma = makeFigma();
    const guarded = guardFigma(figma, { cancelled: false });
    expect(guarded.mixed).toBe(figma.mixed);
  });

  test("nodes and arrays are returned untouched", () => {
    const figma = makeFigma();
    const guarded = guardFigma(figma, { cancelled: false });
    expect(guarded.node).toBe(figma.node);
  });

  test("methods keep this bound to the target", () => {
    const guarded = guardFigma(makeFigma(), { cancelled: false });
    expect(guarded.getOwn()).toBe("x");
  });

  test("nested namespace is guarded and bound", async () => {
    const token: CancelToken = { cancelled: false };
    const guarded = guardFigma(makeFigma(), token);
    expect(await guarded.variables.getLocalVariablesAsync()).toEqual([1]);
    expect(guarded.variables).toBe(guarded.variables);
    const ns = guarded.variables;
    token.cancelled = true;
    expect(() => ns.getLocalVariablesAsync).toThrow("Cancelled by request");
  });

  test("a non-configurable, non-writable property does not trip a Proxy invariant", () => {
    const target = {} as { x: object };
    Object.defineProperty(target, "x", { value: {}, configurable: false, writable: false });
    const guarded = guardFigma(target, { cancelled: false });
    // A plain object is a namespace, so it comes back wrapped rather than identical.
    expect(() => guarded.x).not.toThrow();
    expect(typeof guarded.x).toBe("object");
  });

  test("set writes through to the target and throws after cancel", () => {
    const figma = makeFigma();
    const token: CancelToken = { cancelled: false };
    const guarded = guardFigma(figma, token);
    guarded.currentPage = "p2";
    expect(figma.currentPage).toBe("p2");
    token.cancelled = true;
    expect(() => {
      guarded.currentPage = "p3";
    }).toThrow("Cancelled by request");
    expect(figma.currentPage).toBe("p2");
  });

  test("Object.keys, spread and JSON.stringify match a frozen namespace", () => {
    const ns = Object.freeze({ a: 1, b: "two" });
    const guarded = guardFigma({ ns }, { cancelled: false }).ns;
    expect(Object.keys(guarded)).toEqual(Object.keys(ns));
    expect({ ...guarded }).toEqual({ a: 1, b: "two" });
    expect(JSON.stringify(guarded)).toBe(JSON.stringify(ns));
    const keys: string[] = [];
    for (const k in guarded) keys.push(k);
    expect(keys).toEqual(["a", "b"]);
  });

  test("a non-configurable property is enumerated like the real object", () => {
    const target = { plain: 1 } as Record<string, unknown>;
    Object.defineProperty(target, "fixed", {
      value: 5,
      enumerable: true,
      configurable: false,
      writable: false,
    });
    Object.defineProperty(target, "hidden", { value: 9, enumerable: false, configurable: false });
    const guarded = guardFigma(target, { cancelled: false });
    expect(Object.keys(guarded)).toEqual(Object.keys(target));
    expect(Reflect.ownKeys(guarded)).toEqual(Reflect.ownKeys(target));
    expect(JSON.parse(JSON.stringify(guarded))).toEqual({ plain: 1, fixed: 5 });
    expect("fixed" in guarded).toBe(true);
  });

  test("a setter receives the real object, not the guard", () => {
    const seen: unknown[] = [];
    const center = { x: 1, y: 2 };
    const figma = {
      viewport: {
        center,
        set zoomTo(v: unknown) {
          seen.push(v);
        },
      },
    } as { viewport: { center: { x: number; y: number }; zoomTo: unknown } };
    const guarded = guardFigma(figma, { cancelled: false });
    const c = guarded.viewport.center;
    expect(c).not.toBe(center);
    guarded.viewport.center = c;
    expect(figma.viewport.center).toBe(center);
    guarded.viewport.zoomTo = c;
    expect(seen[0]).toBe(center);
  });

  test("a method receives unwrapped arguments, one level deep for arrays", () => {
    const seen: unknown[][] = [];
    const center = { x: 1 };
    const figma = {
      viewport: { center },
      use: (...args: unknown[]) => void seen.push(args),
    };
    const guarded = guardFigma(figma, { cancelled: false });
    const c = guarded.viewport.center;
    guarded.use(c, [c, 3], 4);
    expect(seen[0]![0]).toBe(center);
    expect((seen[0]![1] as unknown[])[0]).toBe(center);
    expect((seen[0]![1] as unknown[])[1]).toBe(3);
    expect(seen[0]![2]).toBe(4);
  });

  test("a method bound before cancel still works afterwards", () => {
    const token: CancelToken = { cancelled: false };
    const guarded = guardFigma(makeFigma(), token);
    const getOwn = guarded.getOwn;
    token.cancelled = true;
    expect(getOwn()).toBe("x");
  });

  test("a node obtained before cancel still works afterwards", () => {
    const token: CancelToken = { cancelled: false };
    const guarded = guardFigma(makeFigma(), token);
    const node = guarded.node;
    token.cancelled = true;
    expect(node.name).toBe("n");
  });
});
