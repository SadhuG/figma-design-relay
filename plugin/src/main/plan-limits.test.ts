import { describe, expect, spyOn, test } from "bun:test";
import { PlanLimits, type LimitStorage } from "./plan-limits";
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

describe("PlanLimits", () => {
  test("learns N from the refusal text", () => {
    const limits = new PlanLimits({ fileKey: () => "f" });
    expect(limits.learn("Error: Limited to 1 modes only")).toBe(true);
    expect(limits.get()).toEqual({ variableModesPerCollection: 1 });
    expect(limits.learn("Limited to 1 modes only")).toBe(false);
    expect(limits.learn("something else")).toBe(false);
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
    const first = new PlanLimits({ fileKey: () => "relay-abc", storage });
    first.learn("Limited to 2 modes only");
    await Promise.resolve();
    expect(storage.data.get("planLimits:relay-abc")).toEqual({ variableModesPerCollection: 2 });
    const second = new PlanLimits({ fileKey: () => "relay-abc", storage });
    await second.load();
    expect(second.get().variableModesPerCollection).toBe(2);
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
