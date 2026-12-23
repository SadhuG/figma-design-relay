/** Small readers shared by the main-thread modules. Request params arrive as unchecked JSON. */

/** Any Figma node, for code that reads properties only some types have: each may be missing. */
export type Layer = Omit<FrameNode, "type" | "clone"> &
  Omit<TextNode, "type" | "clone"> & { type: string };

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** An error's message without its closing full stop, to put a next step after; or a fallback. */
export const reasonOf = (error: unknown, fallback: string): string =>
  (error instanceof Error && error.message.trim().replace(/[.\s]+$/, "")) || fallback;

export const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** A thrown value as "TypeError: message". One from another realm is no `Error` here. */
export const nameAndMessage = (error: unknown): string =>
  isRecord(error) && "message" in error
    ? `${String(error.name ?? "Error")}: ${String(error.message)}`
    : String(error);

/** The value when it is a finite number, else undefined so a default applies. */
export const num = (value: unknown): number | undefined => (isNumber(value) ? value : undefined);

export const str = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** Copies an object without the keys whose value is undefined. */
export const compact = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

/** The object, or undefined when it has no keys: a node with nothing to say says nothing. */
export const orNothing = <T extends object>(value: T): T | undefined =>
  Object.keys(value).length > 0 ? value : undefined;

/** The named properties of a Figma object, whose own ones are getters a spread would miss. */
export const pick = (value: object, ...keys: string[]): Record<string, unknown> =>
  Object.fromEntries(keys.map((key) => [key, (value as Record<string, unknown>)[key]]));

/** A colour with 0-1 channels as #rrggbb. */
export const toHex = ({ r, g, b }: RGB): string =>
  `#${[r, g, b]
    .map((v) => Math.min(255, Math.max(0, Math.round(v * 255))))
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("")}`;

/** The page a node is on (itself, when it is one), or null when it is on none. */
export const pageOf = (node: BaseNode): PageNode | null => {
  let current: BaseNode | null = node;
  while (current && current.type !== "PAGE") current = current.parent;
  return current ?? null;
};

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
