import { expect, test } from "bun:test";
import type { ListedFile } from "./types.js";
import { requiredFeature, unsupportedRefusal, versionSummary } from "./versions.js";

const file = (more: Partial<ListedFile> = {}): ListedFile =>
  ({ fileKey: "k1", fileName: "Brand", pluginVersion: "0.12.0", ...more }) as ListedFile;
/** What list_files says beside the files; this process runs 0.12.0. */
const lines = (files: ListedFile[], leader: string | undefined = "0.12.0") =>
  versionSummary("0.12.0", leader, files);

test("matching versions give one line; each mismatch names its file, versions and fix", () => {
  const same = file({ pluginVersion: "0.12.0", build: "stable" });
  expect(lines([same])).toEqual(["Relay server v0.12.0"]);
  const old = file({ fileKey: "k2", fileName: "Other", pluginVersion: "0.9.0" });
  const unversioned = file({ pluginVersion: undefined });
  const [, ...warnings] = lines([same, old, unversioned]);
  expect(warnings).toHaveLength(2);
  expect(warnings[0]).toMatch(/Other.*0\.9\.0.*0\.12\.0.*(rebuild|re-import|update)/is);
  expect(warnings[1]).toMatch(/Brand.*older than 0\.12\.0.*(re-import|update)/is);
});

test("a follower compares with the leader's version, and can't without one", () => {
  const text = lines([file()], "0.13.0").join("\n");
  expect(text).toStartWith("Relay server v0.13.0");
  expect(text).toContain("This session's relay is v0.12.0; the leader is v0.13.0");
  expect(text).toContain("plugin v0.12.0 but relay server v0.13.0");
  const unknown = versionSummary("0.12.0", undefined, [file({ pluginVersion: undefined })]);
  expect(unknown).toEqual([expect.stringContaining("Restart")]);
});

test("file names are quoted and cut short", () => {
  const [, warning] = lines([file({ fileName: `a"b${"x".repeat(200)}`, pluginVersion: "0.1.0" })]);
  expect(warning).toContain('"a\\"b');
  expect(warning).not.toContain("x".repeat(65));
});

test("keys that last only a session are named, with why", () => {
  const files = [
    file(),
    file({ fileKey: "k2", fileName: "Sess", durable: false }),
    file({ fileKey: "k3", fileName: "Kept", durable: true }),
    file({ fileKey: "relay-a-wxy12", durable: false, keyReason: "duplicate" }),
  ];
  expect(lines(files).slice(1)).toEqual([
    "Sess (k2): key lasts only this session (the file is read-only or its id could not be saved).",
    "Brand (relay-a-wxy12): a second window or a duplicate of an open file; its key lasts this session.",
  ]);
});

test("only a stroke weight for one side needs a plugin that knows the sides", () => {
  expect(requiredFeature("set_stroke_properties", { strokeTopWeight: 0 })).toBe("sideStrokes");
  expect(requiredFeature("set_stroke_properties", { strokeWeight: 2 })).toBeUndefined();
  expect(requiredFeature("set_solid_fill", { strokeTopWeight: 1 })).toBeUndefined();
});

test("a grid or even spacing needs 0.20: an older plugin leaves those words out", () => {
  const needs = (params: object) => requiredFeature("set_auto_layout", { ...params });
  for (const params of [
    ...[{ layoutMode: "GRID" }, { gridColumns: [80] }, { gridRows: ["hug"] }, { gridRowGap: 0 }],
    ...[{ gridColumnGap: 4 }, { primaryAxisAlignItems: "SPACE_EVENLY" }],
    { primaryAxisAlignItems: "SPACE_AROUND" },
  ]) {
    expect(needs(params)).toBe("gridLayout");
  }
  const row = { layoutMode: "HORIZONTAL", primaryAxisAlignItems: "SPACE_BETWEEN" };
  expect(needs(row)).toBeUndefined();
});

test("an effect that older releases would change or drop needs 0.19", () => {
  const blur = { type: "LAYER_BLUR", radius: 4 };
  const needs = (effect: object) =>
    requiredFeature("create_effect_style", { effects: [blur, effect] });
  expect(needs({ ...blur, blurType: "PROGRESSIVE", startRadius: 0 })).toBe("newerEffects");
  expect(needs({ ...blur, boundVariables: { radius: "VariableID:1:2" } })).toBe("newerEffects");
  expect(needs({ type: "DROP_SHADOW", showShadowBehindNode: false })).toBe("newerEffects");
  expect(needs({ type: "GLASS" })).toBe("newerEffects");
  expect(needs({ type: "DROP_SHADOW", visible: false, spread: 1 })).toBeUndefined();
});

// An older plugin's reads leave glass out, so the list an agent built from one would delete it.
test("replacing any list of effects needs 0.19, whatever is in it", () => {
  for (const tool of ["set_effects", "update_style"]) {
    for (const effects of [[], [{ type: "DROP_SHADOW", radius: 4 }], [{ type: "GLASS" }]]) {
      expect(requiredFeature(tool, { effects })).toBe("replaceEffects");
    }
  }
  expect(requiredFeature("update_style", { name: "Soft" })).toBeUndefined();
});

test.each([
  ["plugin", { leaderVersion: "0.19.0", pluginVersion: "0.18.0" }],
  ["leader", { leaderVersion: "0.18.0", pluginVersion: "0.19.0" }],
])("behind an older %s, the refused list is not to be sent again", (_, versions) => {
  const { leaderVersion, pluginVersion } = versions;
  const target = { leaderVersion, file: { fileKey: "k", fileName: "A", pluginVersion } };
  const refusal = unsupportedRefusal(target, "replaceEffects");
  expect(refusal).toContain("Don't send this list again");
  expect(refusal).toContain("read the effects again");
  expect(refusal).not.toContain("try again");
  expect(unsupportedRefusal(target, "newerEffects")).toContain("Then try again");
});
