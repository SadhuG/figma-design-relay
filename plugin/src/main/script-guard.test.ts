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
});
