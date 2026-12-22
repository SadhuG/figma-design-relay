/**
 * Plan limits the relay learns from Figma's own refusals (R-CAP-01), such as "Limited to 1 modes
 * only": no API reports them. `whoami` then tells the next agent before it tries. Kept in
 * `figma.clientStorage`, because root plugin data would be an undoable edit.
 */
import { isRecord, str } from "./util";

export interface PlanLimitValues {
  variableModesPerCollection?: number;
  /** When the limit was learned (ISO time). Absent on a limit stored before this field existed. */
  learnedAt?: string;
}

/** The two `figma.clientStorage` calls this module uses. */
export interface LimitStorage {
  getAsync(key: string): Promise<unknown>;
  setAsync(key: string, value: unknown): Promise<void>;
}

export interface PlanLimitsDeps {
  /** The lasting file key, read at each call: a second window re-keys. */
  fileKey: () => string;
  storage?: LimitStorage;
  now?: () => Date;
}

export const planLimitsKey = (fileKey: string): string => `planLimits:${fileKey}`;

const isLimit = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1;

export class PlanLimits {
  private readonly cache = new Map<string, PlanLimitValues>();
  private readonly loaded = new Set<string>();

  constructor(private readonly deps: PlanLimitsDeps) {}

  /** Reads this file's stored limits once. Storage failures are logged and swallowed. */
  async load(): Promise<void> {
    const key = this.deps.fileKey();
    if (this.loaded.has(key)) return;
    this.loaded.add(key);
    try {
      const stored = await this.deps.storage?.getAsync(planLimitsKey(key));
      // A limit learned while the read was pending is newer than what was stored.
      if (!isRecord(stored) || this.cache.has(key)) return;
      const { variableModesPerCollection, learnedAt } = stored;
      if (!isLimit(variableModesPerCollection)) return;
      const when = str(learnedAt) === undefined ? {} : { learnedAt: str(learnedAt) };
      this.cache.set(key, { variableModesPerCollection, ...when });
    } catch (error) {
      console.error("Could not load plan limits:", error);
    }
  }

  /** Takes in a Figma error message; true when it taught something new. */
  learn(message: string): boolean {
    const limit = Number(/Limited to (\d+) modes? only/.exec(message)?.[1]);
    if (!isLimit(limit) || this.get().variableModesPerCollection === limit) return false;
    const { fileKey, now = () => new Date() } = this.deps;
    const learned = { variableModesPerCollection: limit, learnedAt: now().toISOString() };
    this.cache.set(fileKey(), learned);
    void this.save();
    return true;
  }

  get(): PlanLimitValues {
    return { ...this.cache.get(this.deps.fileKey()) };
  }

  /** Writes this file's limits. Never rejects: a failed write must not fail a request. */
  async save(): Promise<void> {
    const key = this.deps.fileKey();
    const values = this.cache.get(key);
    try {
      if (values) await this.deps.storage?.setAsync(planLimitsKey(key), values);
    } catch (error) {
      console.error("Could not save plan limits:", error);
    }
  }
}

/** Adds `limits` to a whoami result once something is learned. */
export const withLimits = <T extends object>(
  result: T,
  known: PlanLimitValues
): T | (T & { limits: PlanLimitValues & { learnedFrom: string } }) =>
  known.variableModesPerCollection === undefined
    ? result
    : { ...result, limits: { ...known, learnedFrom: "a Figma refusal" } };
