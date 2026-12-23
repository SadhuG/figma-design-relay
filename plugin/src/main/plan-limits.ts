/**
 * Plan limits the relay learns from Figma's own refusals (R-CAP-01), such as "Limited to 1 modes
 * only": no API reports them. `whoami` then tells the next agent before it tries. Kept in
 * `figma.clientStorage`, because root plugin data would be an undoable edit.
 */
import { compact, isRecord, str } from "./util";

export interface PlanLimitValues {
  variableModesPerCollection?: number;
  /** When the limit was learned (ISO time). Absent on a limit stored before this field existed. */
  learnedAt?: string;
}

const isLimit = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1;

export class PlanLimits {
  private readonly known = new Map<string, PlanLimitValues>();
  private readonly loaded = new Set<string>();

  /** @param fileKey - Read at each call: a second window re-keys. */
  constructor(
    private readonly fileKey: () => string,
    private readonly host: Pick<PluginAPI, "clientStorage">
  ) {}

  /** Reads this file's stored limits once. A storage failure never fails the request. */
  async load(): Promise<void> {
    const key = this.fileKey();
    if (this.loaded.has(key)) return;
    this.loaded.add(key);
    try {
      const stored: unknown = await this.host.clientStorage.getAsync(`planLimits:${key}`);
      // A limit learned while the read was pending is newer than what was stored.
      if (!isRecord(stored) || this.known.has(key)) return;
      const { variableModesPerCollection, learnedAt } = stored;
      if (!isLimit(variableModesPerCollection)) return;
      this.known.set(key, compact({ variableModesPerCollection, learnedAt: str(learnedAt) }));
    } catch (error) {
      console.error("Could not load plan limits:", error);
    }
  }

  /** Takes in a Figma error message, keeping any new limit it states. */
  async learn(message: string): Promise<void> {
    const limit = Number(/Limited to (\d+) modes? only/.exec(message)?.[1]);
    if (!isLimit(limit) || this.get().variableModesPerCollection === limit) return;
    const key = this.fileKey();
    const learned = { variableModesPerCollection: limit, learnedAt: new Date().toISOString() };
    this.known.set(key, learned);
    try {
      await this.host.clientStorage.setAsync(`planLimits:${key}`, learned);
    } catch (error) {
      console.error("Could not save plan limits:", error);
    }
  }

  get(): PlanLimitValues {
    return { ...this.known.get(this.fileKey()) };
  }
}

/** Adds `limits` to a whoami result once something is learned. */
export const withLimits = (result: object, known: PlanLimitValues): object =>
  known.variableModesPerCollection === undefined
    ? result
    : { ...result, limits: { ...known, learnedFrom: "a Figma refusal" } };
