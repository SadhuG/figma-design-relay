import { describe, expect, test } from "bun:test";
import { requiredFeature, versionSummary, versionWarnings } from "./versions.js";

const file = (over: Record<string, string> = {}) => ({
  fileKey: "k1",
  fileName: "Brand",
  ...over,
});

describe("versionWarnings", () => {
  test("same versions warn nothing", () => {
    expect(versionWarnings("0.12.0", [file({ pluginVersion: "0.12.0", build: "stable" })])).toEqual(
      []
    );
  });

  test("mismatch names the file and both versions", () => {
    const [warning] = versionWarnings("0.12.0", [file({ pluginVersion: "0.11.2" })]);
    expect(warning).toContain("Brand");
    expect(warning).toContain("0.11.2");
    expect(warning).toContain("0.12.0");
    expect(warning).toMatch(/rebuild|re-import|update/i);
  });

  test("missing plugin version says the plugin is older than 0.12.0", () => {
    const [warning] = versionWarnings("0.12.0", [file()]);
    expect(warning).toContain("Brand");
    expect(warning).toContain("older than 0.12.0");
    expect(warning).toMatch(/re-import|update/i);
  });

  test("warns once per mismatched file only", () => {
    const warnings = versionWarnings("0.12.0", [
      file({ pluginVersion: "0.12.0" }),
      file({ fileKey: "k2", fileName: "Other", pluginVersion: "0.9.0" }),
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Other");
  });
});

describe("versionSummary", () => {
  test("uses the leader's version and warns against it", () => {
    const lines = versionSummary("0.12.0", "0.13.0", [file({ pluginVersion: "0.12.0" })]);
    expect(lines[0]).toBe("Relay server v0.13.0");
    expect(lines.join("\n")).toContain("This session's relay is v0.12.0; the leader is v0.13.0");
    expect(lines.join("\n")).toContain("plugin v0.12.0 but relay server v0.13.0");
  });

  test("a matching leader gives one line", () => {
    expect(versionSummary("0.12.0", "0.12.0", [file({ pluginVersion: "0.12.0" })])).toEqual([
      "Relay server v0.12.0",
    ]);
  });

  test("an unknown leader version skips comparisons and says what to do", () => {
    const lines = versionSummary("0.12.0", undefined, [file()]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Restart");
  });

  test("caps and quotes file names in warnings", () => {
    const [warning] = versionWarnings("0.12.0", [file({ fileName: 'a"b' + "x".repeat(200) })]);
    expect(warning).toContain('"a\\"b');
    expect(warning).not.toContain("x".repeat(65));
  });
});

describe("durability notes", () => {
  test("one line per non-durable file, none for durable or unknown", () => {
    const lines = versionSummary("0.12.0", "0.12.0", [
      file({ pluginVersion: "0.12.0" }),
      { ...file({ pluginVersion: "0.12.0" }), fileKey: "k2", fileName: "Sess", durable: false },
      { ...file({ pluginVersion: "0.12.0" }), fileKey: "k3", fileName: "Kept", durable: true },
    ]);
    expect(lines).toContain(
      "Sess (k2): key lasts only this session (the file is read-only or its id could not be saved)."
    );
    expect(lines.filter((line) => line.includes("key lasts only"))).toHaveLength(1);
  });

  test("a duplicate window names itself as one", () => {
    const lines = versionSummary("0.12.0", "0.12.0", [
      {
        ...file({ pluginVersion: "0.12.0" }),
        fileKey: "relay-a-wxy12",
        fileName: "Brand",
        durable: false,
        keyReason: "duplicate",
      },
    ]);
    expect(lines).toContain(
      "Brand (relay-a-wxy12): a second window or a duplicate of an open file; its key lasts this session."
    );
  });
});

describe("requiredFeature", () => {
  test("a stroke weight for one side needs a plugin that knows the sides", () => {
    expect(requiredFeature("set_stroke_properties", { strokeTopWeight: 0 })).toBe("sideStrokes");
    expect(requiredFeature("set_stroke_properties", { strokeWeight: 2 })).toBeUndefined();
    expect(requiredFeature("set_solid_fill", { strokeTopWeight: 1 })).toBeUndefined();
  });
});
