/** Small readers shared by the main-thread modules. Request params arrive as unchecked JSON. */

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** The value when it is a finite number, else undefined so a default applies. */
export const num = (value: unknown): number | undefined => (isNumber(value) ? value : undefined);

export const str = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** Copies an object without the keys whose value is undefined. */
export const compact = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

/** Throws; usable where an expression is needed. */
export const fail = (message: string): never => {
  throw new Error(message);
};

/** What `assign` accepts for a key: a type, or the values an enum may take. */
type Rule = "number" | "string" | "boolean" | "object" | readonly string[];

/**
 * Writes each param that passes its rule onto `target` and returns what was written. A param of
 * the wrong type is left out. With `refuse`, a property the target lacks throws before its write.
 */
export const assign = (
  target: object,
  params: Record<string, unknown>,
  rules: Record<string, Rule>,
  refuse?: (key: string) => never
): Record<string, unknown> => {
  const applied: Record<string, unknown> = {};
  for (const [key, rule] of Object.entries(rules)) {
    const value = params[key];
    const ok = typeof rule === "string" ? typeof value === rule : rule.includes(value as string);
    if (!ok) continue;
    if (refuse && !(key in target)) refuse(key);
    (target as Record<string, unknown>)[key] = value;
    applied[key] = value;
  }
  return applied;
};
