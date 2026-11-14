/**
 * Plan limits the relay learns from Figma's own refusals (R-CAP-01), such as "Limited to 1 modes
 * only". Figma has no API that reports them, so the first refusal teaches the relay and `whoami`
 * then tells the next agent before it tries. Kept in memory and in `figma.clientStorage` under
 * `planLimits:<fileKey>` (per user and per plugin; root plugin data would be an undoable edit).
 */

export interface PlanLimitValues {
  variableModesPerCollection?: number;
  /** When the limit was learned (ISO time). Absent on a limit stored before this field existed. */
  learnedAt?: string;
}

/** The two `figma.clientStorage` calls this module uses; injected so tests need no Figma. */
export interface LimitStorage {
  getAsync(key: string): Promise<unknown>;
  setAsync(key: string, value: unknown): Promise<void>;
}

export interface PlanLimitsDeps {
  /** The lasting file key, read at each call: a second window re-keys. */
  fileKey: () => string;
  storage?: LimitStorage;
  /** The clock for `learnedAt`; tests pass a fixed one. */
  now?: () => Date;
}

const MODES = /Limited to (\d+) modes? only/;

export const planLimitsKey = (fileKey: string): string => `planLimits:${fileKey}`;

/** A plan limit is a whole number of 1 or more; anything else was not a real refusal. */
const isLimit = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

/**
 * A stored value read back: `{ variableModesPerCollection, learnedAt? }`. A value stored before
 * `learnedAt` existed has none, and still loads. Anything malformed reads as nothing learned.
 */
const fromStored = (stored: unknown): PlanLimitValues | undefined => {
  if (!stored || typeof stored !== "object") return undefined;
  const { variableModesPerCollection: modes, learnedAt } = stored as Record<string, unknown>;
  if (!isLimit(modes)) return undefined;
  return typeof learnedAt === "string"
    ? { variableModesPerCollection: modes, learnedAt }
    : { variableModesPerCollection: modes };
};

export class PlanLimits {
  private readonly cache = new Map<string, PlanLimitValues>();
  private readonly loaded = new Set<string>();

  constructor(private readonly deps: PlanLimitsDeps) {}

  /** Reads this file's stored limits once. Storage failures are logged and swallowed. */
  async load(): Promise<void> {
    const key = this.deps.fileKey();
    if (this.loaded.has(key)) return;
    this.loaded.add(key);
    if (!this.deps.storage) return;
    try {
      const stored = fromStored(await this.deps.storage.getAsync(planLimitsKey(key)));
      // A limit learned while the read was pending is newer than what was stored.
      if (stored && !this.cache.has(key)) this.cache.set(key, stored);
    } catch (error) {
      console.error("Could not load plan limits:", error);
    }
  }

  /** Takes in a Figma error message; true when it taught something new. */
  learn(message: string): boolean {
    const m = message.match(MODES);
    if (!m) return false;
    const n = Number(m[1]);
    if (!isLimit(n)) return false;
    const key = this.deps.fileKey();
    if (this.cache.get(key)?.variableModesPerCollection === n) return false;
    const now = (this.deps.now ?? (() => new Date()))();
    this.cache.set(key, { variableModesPerCollection: n, learnedAt: now.toISOString() });
    this.save();
    return true;
  }

  get(): PlanLimitValues {
    return { ...this.cache.get(this.deps.fileKey()) };
  }

  /** Writes this file's limits; fire and forget, since a failed write must not fail a request. */
  save(): void {
    const key = this.deps.fileKey();
    const values = this.cache.get(key);
    if (!values || !this.deps.storage) return;
    try {
      this.deps.storage.setAsync(planLimitsKey(key), values).catch((error) => {
        console.error("Could not save plan limits:", error);
      });
    } catch (error) {
      console.error("Could not save plan limits:", error);
    }
  }
}

/**
 * Adds `limits` to a whoami result once something is learned, with `learnedAt` when it is known;
 * otherwise returns the result untouched.
 */
export function withLimits<T extends object>(
  result: T,
  known: PlanLimitValues
): T | (T & { limits: PlanLimitValues & { learnedFrom: string } }) {
  if (known.variableModesPerCollection === undefined) return result;
  return { ...result, limits: { ...known, learnedFrom: "a Figma refusal" } };
}
