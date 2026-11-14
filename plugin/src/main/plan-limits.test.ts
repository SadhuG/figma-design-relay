import { describe, expect, spyOn, test } from "bun:test";
import { PlanLimits, withLimits, type LimitStorage } from "./plan-limits";
import { withHint } from "./error-hints";

const memory = (): LimitStorage & { data: Map<string, unknown> } => {
  const data = new Map<string, unknown>();
  return {
    data,
    async getAsync(key) {
      return data.get(key);
    },
    async setAsync(key, value) {
      data.set(key, value);
    },
  };
};

const AT = "2026-11-14T10:00:00.000Z";
const at = () => new Date(AT);

describe("PlanLimits", () => {
  test("learns N from the refusal text, with when it learned it", () => {
    const limits = new PlanLimits({ fileKey: () => "f", now: at });
    expect(limits.learn("Error: Limited to 1 modes only")).toBe(true);
    expect(limits.get()).toEqual({ variableModesPerCollection: 1, learnedAt: AT });
    expect(limits.learn("Limited to 1 modes only")).toBe(false);
    expect(limits.learn("something else")).toBe(false);
  });

  test("learns only whole numbers of 1 or more", () => {
    const limits = new PlanLimits({ fileKey: () => "f", now: at });
    expect(limits.learn("Limited to 0 modes only")).toBe(false);
    expect(limits.learn("Limited to 99999999999999999999 modes only")).toBe(false);
    expect(limits.get()).toEqual({});
  });

  test("a value stored before learnedAt existed still loads; a bad one is ignored", async () => {
    const storage = memory();
    storage.data.set("planLimits:old", { variableModesPerCollection: 2 });
    storage.data.set("planLimits:dated", { variableModesPerCollection: 3, learnedAt: AT });
    storage.data.set("planLimits:zero", { variableModesPerCollection: 0 });
    storage.data.set("planLimits:half", { variableModesPerCollection: 1.5, learnedAt: 7 });
    const read = async (fileKey: string) => {
      const limits = new PlanLimits({ fileKey: () => fileKey, storage });
      await limits.load();
      return limits.get();
    };
    expect(await read("old")).toEqual({ variableModesPerCollection: 2 });
    expect(await read("dated")).toEqual({ variableModesPerCollection: 3, learnedAt: AT });
    expect(await read("zero")).toEqual({});
    expect(await read("half")).toEqual({});
  });

  test("whoami reports when the limit was learned beside it", () => {
    expect(withLimits({ user: null }, { variableModesPerCollection: 1, learnedAt: AT })).toEqual({
      user: null,
      limits: { variableModesPerCollection: 1, learnedFrom: "a Figma refusal", learnedAt: AT },
    });
    // A limit stored before learnedAt existed has no time to report.
    expect(withLimits({ user: null }, { variableModesPerCollection: 2 })).toEqual({
      user: null,
      limits: { variableModesPerCollection: 2, learnedFrom: "a Figma refusal" },
    });
    expect(withLimits({ user: null }, {})).toEqual({ user: null });
  });

  test("unknown until learned", () => {
    expect(new PlanLimits({ fileKey: () => "f" }).get()).toEqual({});
  });

  test("a later different N replaces it", () => {
    const limits = new PlanLimits({ fileKey: () => "f" });
    limits.learn("Limited to 1 modes only");
    expect(limits.learn("Limited to 4 modes only")).toBe(true);
    expect(limits.get().variableModesPerCollection).toBe(4);
  });

  test("hint names the remembered limit", () => {
    const hint = withHint("Limited to 1 modes only", { variableModesPerCollection: 1 });
    expect(hint).toContain("allows 1 modes per collection (remembered; whoami reports it)");
  });

  test("persists to clientStorage under the file key and loads it back", async () => {
    const storage = memory();
    const first = new PlanLimits({ fileKey: () => "relay-abc", storage, now: at });
    first.learn("Limited to 2 modes only");
    await Promise.resolve();
    expect(storage.data.get("planLimits:relay-abc")).toEqual({
      variableModesPerCollection: 2,
      learnedAt: AT,
    });
    const second = new PlanLimits({ fileKey: () => "relay-abc", storage });
    await second.load();
    expect(second.get()).toEqual({ variableModesPerCollection: 2, learnedAt: AT });
    const other = new PlanLimits({ fileKey: () => "relay-other", storage });
    await other.load();
    expect(other.get()).toEqual({});
  });

  test("clientStorage failure doesn't fail the request", async () => {
    const spy = spyOn(console, "error").mockImplementation(() => {});
    const storage: LimitStorage = {
      async getAsync() {
        throw new Error("storage down");
      },
      async setAsync() {
        throw new Error("storage down");
      },
    };
    const limits = new PlanLimits({ fileKey: () => "f", storage });
    await limits.load();
    expect(limits.learn("Limited to 1 modes only")).toBe(true);
    await Promise.resolve();
    expect(limits.get().variableModesPerCollection).toBe(1);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
