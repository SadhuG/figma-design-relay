import { isLookup, type RetryLookup } from "./lookup-retry";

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

/** What a cancelled script throws; the relay recognises a cancelled job by these words. */
export const CANCEL_MESSAGE = "Cancelled by request";
/** Answered with the code "cancelled": a script can throw the same words on its own. */
export class CancelledError extends Error {}

/**
 * An API namespace worth guarding: a plain object (not a node) with a method or accessor, unlike
 * plain data such as `viewport.center`. Reads descriptors only, so no getter runs.
 */
const isNamespace = (value: unknown): value is object => {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return false;
  const { id, type } = value as { id?: unknown; type?: unknown };
  if (typeof id === "string" || typeof type === "string") return false;
  return Object.values(Object.getOwnPropertyDescriptors(value)).some(
    ({ value, get, set }) => typeof value === "function" || get || set
  );
};

/**
 * Wraps the `figma` global so that once `token` is cancelled, the next access through it or one of
 * its namespaces throws, as does the next call of a method read earlier. Nodes are the real objects:
 * property writes on them go on until the next `figma` call.
 *
 * The Proxy's own target is an empty object, because `figma` has non-configurable properties and
 * Proxy invariants forbid returning a wrapped value for those. Each method and namespace reads
 * back as the same wrapper every time, and wrapped namespaces handed back to Figma are unwrapped.
 *
 * @param onSetCurrentPage - Called with the real page before a page switch runs. A rejection never
 *   stops the script.
 * @param retryLookup - Runs each call that only looks something up, and may run it again. Every try
 *   checks the token first, and so does the answer of a call that was retried.
 */
export const guardFigma = <T extends object>(
  figma: T,
  token: CancelToken,
  onSetCurrentPage?: (page: unknown) => Promise<void> | void,
  retryLookup?: RetryLookup
): T => {
  const proxies = new WeakMap<object, object>();
  const reals = new WeakMap<object, object>();
  const methods = new WeakMap<object, WeakMap<object, unknown>>();

  const check = () => {
    if (token.cancelled) throw new CancelledError(CANCEL_MESSAGE);
  };
  const checked =
    <A extends unknown[], R>(run: (...args: A) => R) =>
    (...args: A): R => {
      check();
      return run(...args);
    };
  const unwrap = (value: unknown): unknown => reals.get(value as object) ?? value;

  const wrapMethod = (real: object, key: string | symbol, method: Function) =>
    checked((...args: unknown[]): unknown => {
      const given = args.map((arg) => (Array.isArray(arg) ? arg.map(unwrap) : unwrap(arg)));
      const call = () => method.apply(real, given) as unknown;
      if (retryLookup && isLookup(key)) return retryLookup(checked(call), check);
      if (!onSetCurrentPage || real !== figma || key !== "setCurrentPageAsync") return call();
      return Promise.resolve()
        .then(() => onSetCurrentPage(given[0]))
        .catch(() => {})
        .then(checked(call));
    });

  const read = (real: object, key: string | symbol): unknown => {
    const value = Reflect.get(real, key, real) as unknown;
    if (typeof value !== "function") return isNamespace(value) ? wrap(value) : value;
    const wrapped = methods.get(real) ?? new WeakMap<object, unknown>();
    methods.set(real, wrapped);
    if (!wrapped.has(value)) wrapped.set(value, wrapMethod(real, key, value));
    return wrapped.get(value);
  };

  const wrap = (real: object): object => {
    const known = proxies.get(real);
    if (known) return known;
    const write = (key: string | symbol, value: unknown) =>
      Reflect.set(real, key, unwrap(value), real);
    const proxy = new Proxy(Object.create(null) as object, {
      get: checked((_, key) => read(real, key)),
      set: checked((_, key, value) => write(key, value)),
      has: checked((_, key) => Reflect.has(real, key)),
      deleteProperty: checked((_, key) => Reflect.deleteProperty(real, key)),
      ownKeys: checked(() => Reflect.ownKeys(real)),
      getOwnPropertyDescriptor: checked((_, key) => {
        const own = Reflect.getOwnPropertyDescriptor(real, key);
        if (!own) return undefined;
        // Legal because the empty target owns nothing: report every key as configurable.
        const shared = { enumerable: own.enumerable, configurable: true };
        if (!own.get && !own.set) {
          return { ...shared, value: read(real, key), writable: own.writable };
        }
        // Lazy, so enumerating keys never runs a getter.
        return {
          ...shared,
          get: own.get && checked(() => read(real, key)),
          set: own.set && checked((value: unknown) => void write(key, value)),
        };
      }),
    });
    proxies.set(real, proxy);
    reals.set(proxy, real);
    return proxy;
  };

  return wrap(figma) as T;
};
