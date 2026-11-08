import { describe, expect, test } from "bun:test";
import { versionWarnings } from "./versions.js";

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
