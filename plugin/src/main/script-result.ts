/** Turns what a `run_script` script returned into JSON an agent can read. */
import { str } from "./util";

/** The deepest nesting, and the most entries of an array, it reproduces. */
export const MAX_RESULT_DEPTH = 12;
export const MAX_ARRAY_ITEMS = 500;

type Raw = Record<string, unknown>;

/**
 * An object's own keys or, when it has none, its prototypes' getters: `Variable`, `TextStyle` and
 * the like expose everything that way and would otherwise come out as `{}`.
 */
const readableKeys = (value: object): string[] => {
  const own = Object.keys(value);
  if (own.length > 0) return own;
  const keys = new Set<string>();
  let proto = Object.getPrototypeOf(value) as object | null;
  while (proto && proto !== Object.prototype) {
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(proto))) {
      if (key !== "constructor" && typeof descriptor.get === "function") keys.add(key);
    }
    proto = Object.getPrototypeOf(proto) as object | null;
  }
  return [...keys];
};

/** Reads one property. A getter on a removed node throws, which must not cost the other values. */
const read = (value: object, key: string): unknown => {
  try {
    return (value as Raw)[key];
  } catch {
    return "[unreadable]";
  }
};

/** @param ancestors - The objects around this one: only those count as circular, not siblings. */
export const toJsonSafe = (value: unknown, ancestors: object[] = []): unknown => {
  // `figma.mixed` is a symbol, and so is every other "mixed" sentinel.
  if (typeof value === "symbol") return "mixed";
  if (typeof value === "function") return "[function]";
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (value === null || typeof value !== "object") return value;

  const { id } = value as Raw;
  // A Figma node. `type` is read only beside a string id: a script's own getter may throw.
  const type = typeof id === "string" && (value as Raw).type;
  if (typeof type === "string" && typeof (value as Raw).setPluginData === "function") {
    return { id, name: str((value as Raw).name), type };
  }
  if (ancestors.includes(value)) return "[circular]";
  if (ancestors.length >= MAX_RESULT_DEPTH) return "[max depth]";

  const convert = (item: unknown) => toJsonSafe(item, [...ancestors, value]);
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY_ITEMS).map(convert);
    const more = value.length - MAX_ARRAY_ITEMS;
    return more > 0 ? [...items, `[+${more} more]`] : items;
  }
  return Object.fromEntries(readableKeys(value).map((key) => [key, convert(read(value, key))]));
};
