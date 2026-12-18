/** Shared flag a running script checks; flipped by the dispatcher on cancel. */
export interface CancelToken {
  cancelled: boolean;
  reason?: string;
}

/** Optional observers on the guarded `figma`. */
export interface GuardHooks {
  /**
   * Called with the real page before `figma.setCurrentPageAsync` runs, so the caller can
   * snapshot it. A rejection is ignored: observing must never stop the script.
   */
  onSetCurrentPage?: (page: unknown) => Promise<void> | void;
}

/** What a script sees as `relay`. */
export interface RelayScriptApi {
  progress(done: number, total?: number, note?: string): void;
  cancelled(): boolean;
}

/** What a cancelled script throws; the relay recognises a cancelled job by these words. */
export const CANCEL_MESSAGE = "Cancelled by request";

/**
 * What the guard throws when a cancel lands mid-run. Its answer carries the code "cancelled",
 * which the relay trusts over the words: a script can throw the same text on its own.
 */
export class CancelledError extends Error {}

/**
 * True for an API namespace worth guarding: a plain object (not a node) with at least one
 * method or accessor. Plain data such as `viewport.center` has neither and passes untouched.
 * Reads descriptors only, so no getter runs.
 */
const isPlainNamespace = (value: object): boolean => {
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const maybe = value as { id?: unknown; type?: unknown };
  if (typeof maybe.id === "string" || typeof maybe.type === "string") return false;
  return Reflect.ownKeys(value).some((key) => {
    const desc = Reflect.getOwnPropertyDescriptor(value, key);
    return (
      desc !== undefined &&
      (typeof desc.value === "function" || desc.get !== undefined || desc.set !== undefined)
    );
  });
};

/**
 * Wraps the `figma` global so every property access throws once `token` is
 * cancelled, which stops a script at its next Figma call.
 *
 * The guard stops the next access **through** `figma` (or a namespace reached
 * through it), and the next call of a method read from them, even one pulled
 * off before the cancel (`const { createFrame } = figma`). A node obtained
 * earlier keeps working after a cancel: nodes are the real objects, not
 * guarded, so property writes on them continue until the next `figma` call.
 *
 * The Proxy's own target is an empty object: `figma` has non-configurable,
 * non-writable properties, and Proxy invariants forbid returning a wrapped
 * value for those. Reads are delegated to the real target instead, and keys
 * are reported with synthesized configurable descriptors.
 *
 * Only namespaces with a method or accessor are wrapped; plain data (such as
 * `viewport.center`), nodes, arrays and primitives come back untouched. Each
 * method reads back as the same wrapper every time.
 *
 * Wrapped namespaces handed back to Figma (as a setter value or a method
 * argument, one level deep for arrays) are unwrapped to the real object.
 *
 * @param target - The real `figma` object (or a namespace of it).
 * @param token - Cancellation flag, read on every access.
 * @param hooks - Optional observers, such as the page-switch hook.
 * @returns A guarded stand-in with the same shape.
 */
export const guardFigma = <T extends object>(
  target: T,
  token: CancelToken,
  hooks: GuardHooks = {}
): T => {
  const cache = new WeakMap<object, object>();
  const realOf = new WeakMap<object, object>();
  /** One wrapper per owner and function, so `figma.createFrame === figma.createFrame`. */
  const methods = new WeakMap<object, WeakMap<object, unknown>>();

  const check = (): void => {
    if (token.cancelled) throw new CancelledError(CANCEL_MESSAGE);
  };

  const unwrap = (value: unknown): unknown => {
    if (typeof value !== "object" || value === null) return value;
    return realOf.get(value) ?? value;
  };

  const unwrapArg = (value: unknown): unknown =>
    Array.isArray(value) ? value.map(unwrap) : unwrap(value);

  const read = (real: object, key: string | symbol): unknown => {
    const value = Reflect.get(real, key, real) as unknown;
    if (typeof value === "function") {
      const fn = value as (...args: unknown[]) => unknown;
      let owned = methods.get(real);
      if (!owned) {
        owned = new WeakMap();
        methods.set(real, owned);
      }
      let wrapper = owned.get(fn);
      if (!wrapper) {
        // Checked on the call too, so a method pulled off `figma` before a cancel stops after it.
        const isPageSwitch = real === target && key === "setCurrentPageAsync";
        wrapper = (...args: unknown[]) => {
          check();
          const realArgs = args.map(unwrapArg);
          if (isPageSwitch && hooks.onSetCurrentPage) {
            const hook = hooks.onSetCurrentPage;
            return (async () => {
              try {
                await hook(realArgs[0]);
              } catch {
                // Observing must never stop the script.
              }
              check();
              return fn.apply(real, realArgs);
            })();
          }
          return fn.apply(real, realArgs);
        };
        owned.set(fn, wrapper);
      }
      return wrapper;
    }
    if (typeof value === "object" && value !== null && isPlainNamespace(value)) {
      return wrap(value);
    }
    return value;
  };

  const wrap = (real: object): object => {
    const cached = cache.get(real);
    if (cached) return cached;
    const proxy = new Proxy(Object.create(null) as object, {
      get(_empty, key) {
        check();
        return read(real, key);
      },
      set(_empty, key, value) {
        check();
        return Reflect.set(real, key, unwrap(value), real);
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
        return Reflect.ownKeys(real);
      },
      getOwnPropertyDescriptor(_empty, key) {
        check();
        const desc = Reflect.getOwnPropertyDescriptor(real, key);
        if (!desc) return undefined;
        // Legal because the empty target owns nothing: report every key as configurable.
        if (desc.get || desc.set) {
          // Lazy, so enumerating keys (Object.keys, for-in) never runs a getter.
          return {
            get: desc.get
              ? () => {
                  check();
                  return read(real, key);
                }
              : undefined,
            set: desc.set
              ? (value: unknown) => {
                  check();
                  Reflect.set(real, key, unwrap(value), real);
                }
              : undefined,
            enumerable: desc.enumerable,
            configurable: true,
          };
        }
        return {
          value: read(real, key),
          writable: desc.writable,
          enumerable: desc.enumerable,
          configurable: true,
        };
      },
    });
    cache.set(real, proxy);
    realOf.set(proxy, real);
    return proxy;
  };

  return wrap(target) as T;
};
