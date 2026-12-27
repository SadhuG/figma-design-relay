import { describe, expect, test } from "bun:test";
import { lookupRetry } from "./lookup-retry";
import { CancelledError, guardFigma, type CancelToken } from "./script-guard";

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
    const ns = { f: () => 1 };
    const target = {} as { x: typeof ns };
    Object.defineProperty(target, "x", { value: ns, configurable: false, writable: false });
    const guarded = guardFigma(target, { cancelled: false });
    // A namespace with a method comes back wrapped rather than identical.
    expect(() => guarded.x).not.toThrow();
    expect(guarded.x).not.toBe(ns);
    expect(guarded.x.f()).toBe(1);
  });

  test("plain data comes back untouched", () => {
    const center = { x: 1, y: 2 };
    const bounds = { x: 0, y: 0, width: 10, height: 10 };
    const constants = { colors: { red: [1, 0, 0] } };
    const figma = {
      viewport: { center, bounds, scrollAndZoomIntoView: () => undefined },
      constants,
    };
    const token: CancelToken = { cancelled: false };
    const guarded = guardFigma(figma, token);
    expect(guarded.viewport.center).toBe(center);
    expect(guarded.viewport.bounds).toBe(bounds);
    expect(guarded.constants).toBe(constants);
    // The namespaces with methods are still guarded.
    expect(guarded.viewport).not.toBe(figma.viewport);
    token.cancelled = true;
    expect(() => guarded.viewport).toThrow("Cancelled by request");
  });

  test("figma.variables and viewport are still guarded after a cancel", () => {
    const token: CancelToken = { cancelled: false };
    const figma = { ...makeFigma(), viewport: { zoom: 1, scrollAndZoomIntoView: () => 0 } };
    const guarded = guardFigma(figma, token);
    const variables = guarded.variables;
    const viewport = guarded.viewport;
    expect(variables).not.toBe(figma.variables);
    expect(viewport).not.toBe(figma.viewport);
    token.cancelled = true;
    expect(() => variables.getLocalVariablesAsync).toThrow("Cancelled by request");
    expect(() => viewport.zoom).toThrow("Cancelled by request");
  });

  test("a method is the same function on every read", () => {
    const guarded = guardFigma(makeFigma(), { cancelled: false });
    expect(guarded.getOwn).toBe(guarded.getOwn);
    expect(guarded.variables.getLocalVariablesAsync).toBe(guarded.variables.getLocalVariablesAsync);
  });

  test("accessor descriptors are lazy: Object.keys never calls a getter", () => {
    let gets = 0;
    const seen: unknown[] = [];
    const target = {
      plain: 1,
      get live() {
        gets += 1;
        return 5;
      },
      set live(v: number) {
        seen.push(v);
      },
      get readOnly() {
        gets += 1;
        return 6;
      },
    };
    const guarded = guardFigma(target, { cancelled: false });
    expect(Object.keys(guarded)).toEqual(["plain", "live", "readOnly"]);
    expect(gets).toBe(0);
    const desc = Object.getOwnPropertyDescriptor(guarded, "live")!;
    expect(gets).toBe(0);
    expect("value" in desc).toBe(false);
    expect(typeof desc.get).toBe("function");
    expect(typeof desc.set).toBe("function");
    expect(desc.get!()).toBe(5);
    expect(gets).toBe(1);
    desc.set!(9);
    expect(seen).toEqual([9]);
    expect(Object.getOwnPropertyDescriptor(guarded, "readOnly")!.set).toBeUndefined();
  });

  test("a data descriptor keeps the real writable flag", () => {
    const target = { open: 1 } as Record<string, unknown>;
    Object.defineProperty(target, "fixed", { value: 2, enumerable: true, writable: false });
    const guarded = guardFigma(target, { cancelled: false });
    expect(Object.getOwnPropertyDescriptor(guarded, "open")).toMatchObject({
      value: 1,
      writable: true,
    });
    expect(Object.getOwnPropertyDescriptor(guarded, "fixed")).toMatchObject({
      value: 2,
      writable: false,
    });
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
    const ns = Object.freeze({ a: 1, b: "two", f: () => 3 });
    const guarded = guardFigma({ ns }, { cancelled: false }).ns;
    expect(guarded).not.toBe(ns);
    expect(Object.keys(guarded)).toEqual(Object.keys(ns));
    const spread = { ...guarded };
    expect(spread.a).toBe(1);
    expect(spread.b).toBe("two");
    expect(spread.f()).toBe(3);
    expect(JSON.stringify(guarded)).toBe(JSON.stringify(ns));
    const keys: string[] = [];
    for (const k in guarded) keys.push(k);
    expect(keys).toEqual(["a", "b", "f"]);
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
    const helper = { pick: () => 1 };
    const figma = {
      viewport: {
        helper,
        set zoomTo(v: unknown) {
          seen.push(v);
        },
      },
    } as { viewport: { helper: typeof helper; zoomTo: unknown } };
    const guarded = guardFigma(figma, { cancelled: false });
    const h = guarded.viewport.helper;
    expect(h).not.toBe(helper);
    guarded.viewport.helper = h;
    expect(figma.viewport.helper).toBe(helper);
    guarded.viewport.zoomTo = h;
    expect(seen[0]).toBe(helper);
  });

  test("a method receives unwrapped arguments, one level deep for arrays", () => {
    const seen: unknown[][] = [];
    const helper = { pick: () => 1 };
    const figma = {
      viewport: { helper },
      use: (...args: unknown[]) => void seen.push(args),
    };
    const guarded = guardFigma(figma, { cancelled: false });
    const h = guarded.viewport.helper;
    guarded.use(h, [h, 3], 4);
    expect(seen[0]![0]).toBe(helper);
    expect((seen[0]![1] as unknown[])[0]).toBe(helper);
    expect((seen[0]![1] as unknown[])[1]).toBe(3);
    expect(seen[0]![2]).toBe(4);
  });

  test("a method pulled off figma before cancel throws when called afterwards", async () => {
    const token: CancelToken = { cancelled: false };
    const guarded = guardFigma(makeFigma(), token);
    const { getOwn } = guarded;
    const getVars = guarded.variables.getLocalVariablesAsync;
    expect(getOwn()).toBe("x");
    token.cancelled = true;
    expect(() => getOwn()).toThrow("Cancelled by request");
    expect(() => getVars()).toThrow("Cancelled by request");
  });

  test("a node obtained before cancel still works afterwards", () => {
    const token: CancelToken = { cancelled: false };
    const guarded = guardFigma(makeFigma(), token);
    const node = guarded.node;
    token.cancelled = true;
    expect(node.name).toBe("n");
  });
  test("setCurrentPageAsync reports the page to the hook before switching", async () => {
    const order: string[] = [];
    const page = { id: "0:5", type: "PAGE" };
    const figma = {
      async setCurrentPageAsync(p: unknown) {
        order.push(`switch:${(p as { id: string }).id}`);
      },
    };
    const guarded = guardFigma(figma, { cancelled: false }, async (p) => {
      order.push(`hook:${(p as { id: string }).id}`);
    });
    await guarded.setCurrentPageAsync(page);
    expect(order).toEqual(["hook:0:5", "switch:0:5"]);
  });

  test("a failing hook never blocks the page switch", async () => {
    let switched = false;
    const figma = {
      async setCurrentPageAsync() {
        switched = true;
      },
    };
    const guarded = guardFigma(figma, { cancelled: false }, async () => {
      throw new Error("snapshot failed");
    });
    await guarded.setCurrentPageAsync({ id: "0:5" });
    expect(switched).toBe(true);
  });
});

describe("guardFigma with retried lookups", () => {
  const BLIP = "Unable to establish connection to Figma after 10 seconds";
  /** Figma whose every method fails once with its connection error, then answers its name. */
  const blippyFigma = () => {
    const calls: string[] = [];
    const once =
      (name: string) =>
      (id?: string): Promise<string> => {
        calls.push(name);
        if (calls.filter((call) => call === name).length === 1) throw new Error(BLIP);
        return Promise.resolve(`${name} ${id}`);
      };
    const figma = {
      getNodeByIdAsync: once("node"),
      createFrame: once("frame"),
      variables: { getVariableByIdAsync: once("variable"), createVariable: once("new") },
    };
    return { figma, calls };
  };
  const retry = (onWait = () => {}) => lookupRetry({ sleep: async () => onWait() });

  test("a lookup on figma or a namespace is tried again", async () => {
    const { figma, calls } = blippyFigma();
    const guarded = guardFigma(figma, { cancelled: false }, undefined, retry());
    expect(await guarded.getNodeByIdAsync("1:2")).toBe("node 1:2");
    expect(await guarded.variables.getVariableByIdAsync("V:1")).toBe("variable V:1");
    expect(calls).toEqual(["node", "node", "variable", "variable"]);
  });

  test("a call that writes runs once and throws at once", () => {
    const { figma, calls } = blippyFigma();
    const guarded = guardFigma(figma, { cancelled: false }, undefined, retry());
    expect(() => guarded.createFrame()).toThrow(BLIP);
    expect(() => guarded.variables.createVariable()).toThrow(BLIP);
    expect(calls).toEqual(["frame", "new"]);
  });

  test("a cancel during the wait ends the lookup without calling Figma again", async () => {
    const { figma, calls } = blippyFigma();
    const token: CancelToken = { cancelled: false };
    const cancel = retry(() => void (token.cancelled = true));
    const lookup = guardFigma(figma, token, undefined, cancel).getNodeByIdAsync("1:2");
    expect(await lookup.catch((error: unknown) => error)).toBeInstanceOf(CancelledError);
    expect(calls).toEqual(["node"]);
  });

  test("a cancel during a later try ends the lookup as cancelled, whatever that try answers", async () => {
    for (const last of [() => Promise.resolve("node"), () => Promise.reject(new Error("Gone"))]) {
      const token: CancelToken = { cancelled: false };
      let calls = 0;
      const getNodeByIdAsync = (): Promise<string> => {
        if (++calls === 1) return Promise.reject(new Error(BLIP));
        token.cancelled = true;
        return last();
      };
      const lookup = guardFigma({ getNodeByIdAsync }, token, undefined, retry()).getNodeByIdAsync();
      expect(await lookup.catch((error: unknown) => error)).toBeInstanceOf(CancelledError);
      expect(calls).toBe(2);
    }
  });

  test("a cancel during a try that loses the connection again starts no further wait", async () => {
    const token: CancelToken = { cancelled: false };
    let calls = 0;
    let waits = 0;
    const getNodeByIdAsync = (): Promise<string> => {
      if (++calls === 2) token.cancelled = true;
      return Promise.reject(new Error(BLIP));
    };
    const counted = retry(() => void waits++);
    const lookup = guardFigma({ getNodeByIdAsync }, token, undefined, counted).getNodeByIdAsync();
    expect(await lookup.catch((error: unknown) => error)).toBeInstanceOf(CancelledError);
    expect([calls, waits]).toEqual([2, 1]);
  });

  test("a cancel during a wait that outlasts the minute still ends the lookup as cancelled", async () => {
    const { figma, calls } = blippyFigma();
    const token: CancelToken = { cancelled: false };
    let at = 0;
    const sleep = async () => {
      token.cancelled = true;
      at = 120_000;
    };
    const late = lookupRetry({ now: () => at, sleep });
    const lookup = guardFigma(figma, token, undefined, late).getNodeByIdAsync("1:2");
    expect(await lookup.catch((error: unknown) => error)).toBeInstanceOf(CancelledError);
    expect(calls).toEqual(["node"]);
  });

  test("without a retry the error reaches the script", () => {
    const { figma, calls } = blippyFigma();
    expect(() => guardFigma(figma, { cancelled: false }).getNodeByIdAsync("1:2")).toThrow(BLIP);
    expect(calls).toEqual(["node"]);
  });
});
