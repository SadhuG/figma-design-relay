/** Shared flag a running script checks; flipped by the dispatcher on cancel. */
export interface CancelToken {
  cancelled: boolean;
  reason?: string;
}

/** What a script sees as `relay`. */
export interface RelayScriptApi {
  progress(done: number, total?: number, note?: string): void;
  cancelled(): boolean;
}

const CANCEL_MESSAGE = "Cancelled by request";

const isPlainNamespace = (value: object): boolean => {
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const maybe = value as { id?: unknown; type?: unknown };
  return typeof maybe.id !== "string" && typeof maybe.type !== "string";
};

/**
 * Wraps the `figma` global so every property access throws once `token` is
 * cancelled, which stops a script at its next Figma call.
 *
 * The Proxy's own target is an empty object: `figma` has non-configurable,
 * non-writable properties, and Proxy invariants forbid returning a wrapped
 * value for those. Reads are delegated to the real target instead.
 *
 * @param target - The real `figma` object (or a namespace of it).
 * @param token - Cancellation flag, read on every access.
 * @returns A guarded stand-in with the same shape.
 */
export const guardFigma = <T extends object>(target: T, token: CancelToken): T => {
  const cache = new WeakMap<object, object>();

  const wrap = (real: object): object => {
    const cached = cache.get(real);
    if (cached) return cached;
    const check = (): void => {
      if (token.cancelled) throw new Error(CANCEL_MESSAGE);
    };
    const proxy = new Proxy(Object.create(null) as object, {
      get(_empty, key) {
        check();
        const value = Reflect.get(real, key, real) as unknown;
        if (typeof value === "function") {
          return (value as (...args: unknown[]) => unknown).bind(real);
        }
        if (typeof value === "object" && value !== null && isPlainNamespace(value)) {
          return wrap(value);
        }
        return value;
      },
      set(_empty, key, value) {
        check();
        return Reflect.set(real, key, value, real);
      },
      has(_empty, key) {
        check();
        return Reflect.has(real, key);
      },
      deleteProperty(_empty, key) {
        check();
        return Reflect.deleteProperty(real, key);
      },
      ownKeys() {
        check();
        return Reflect.ownKeys(real).filter((k) => {
          // Only report keys the empty target can legally expose.
          return Reflect.getOwnPropertyDescriptor(real, k)?.configurable !== false;
        });
      },
      getOwnPropertyDescriptor(_empty, key) {
        check();
        const desc = Reflect.getOwnPropertyDescriptor(real, key);
        return desc?.configurable ? desc : undefined;
      },
    });
    cache.set(real, proxy);
    return proxy;
  };

  return wrap(target) as T;
};
