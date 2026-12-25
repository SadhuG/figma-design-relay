import { expect, spyOn, test } from "bun:test";
import { PlanLimits, withLimits } from "./plan-limits";
import { withHint } from "./error-hints";

const memory = (data: Record<string, unknown> = {}) => ({
  data,
  clientStorage: {
    getAsync: async (key: string) => data[key],
    setAsync: async (key: string, value: unknown) => void (data[key] = value),
  },
});
const limitsOf = (fileKey: string, host: object = memory()) =>
  new PlanLimits(() => fileKey, host as never);
const AT = expect.stringMatching(/^\d{4}-.*Z$/);

test("learns the number in Figma's refusal, keeps it per file and loads it back", async () => {
  const host = memory();
  const limits = limitsOf("a", host);
  for (const message of [
    "other",
    "Limited to 0 modes only",
    `Limited to ${"9".repeat(20)} modes only`,
  ]) {
    await limits.learn(message);
    expect(limits.get()).toEqual({});
  }
  await limits.learn("Error: Limited to 1 modes only");
  await limits.learn("Limited to 4 modes only");
  expect(limits.get()).toEqual({ variableModesPerCollection: 4, learnedAt: AT });
  expect(host.data).toEqual({ "planLimits:a": limits.get() });
  const [again, other] = [limitsOf("a", host), limitsOf("b", host)];
  await Promise.all([again.load(), other.load()]);
  expect([again.get(), other.get()]).toEqual([limits.get(), {}]);
  // Known already: nothing is written again.
  host.data["planLimits:a"] = "untouched";
  await again.learn("Limited to 4 modes only");
  expect(host.data["planLimits:a"]).toBe("untouched");
});

test("loads what an older version stored, ignores a bad value, and a newer limit wins", async () => {
  const stored: Array<[unknown, object]> = [
    [{ variableModesPerCollection: 2 }, { variableModesPerCollection: 2 }],
    [{ variableModesPerCollection: 0 }, {}],
    [{ variableModesPerCollection: 1.5, learnedAt: 7 }, {}],
    ["text", {}],
  ];
  for (const [value, expected] of stored) {
    const limits = limitsOf("f", memory({ "planLimits:f": value }));
    await limits.load();
    expect(limits.get()).toEqual(expected);
  }
  const limits = limitsOf("f", memory({ "planLimits:f": { variableModesPerCollection: 2 } }));
  const loading = limits.load();
  await limits.learn("Limited to 3 modes only");
  await loading;
  expect(limits.get().variableModesPerCollection).toBe(3);
});

test("a clientStorage failure never fails the request", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const down = async () => {
    throw new Error("storage down");
  };
  const limits = limitsOf("f", { clientStorage: { getAsync: down, setAsync: down } });
  await limits.load();
  await limits.learn("Limited to 1 modes only");
  expect(limits.get().variableModesPerCollection).toBe(1);
  expect(log).toHaveBeenCalledTimes(2);
  log.mockRestore();
});

test("whoami and the next refusal's hint report what was learned", () => {
  const known = { variableModesPerCollection: 1, learnedAt: "2026-11-14T10:00:00.000Z" };
  expect(withLimits({ user: null }, known)).toEqual({
    user: null,
    limits: { ...known, learnedFrom: "a Figma refusal" },
  });
  expect(withLimits({ user: null }, {})).toEqual({ user: null });
  expect(withHint("Limited to 1 modes only", known)).toContain(
    "This file's Figma plan allows 1 mode per collection (remembered; whoami reports it)."
  );
});
