import { beforeAll, expect, test } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { tempDir } from "../testing/harness.js";
import { discoverCodeConnectFiles } from "./discover.js";
import { findExportedComponents, scoreCandidates } from "./suggest.js";

const root = tempDir();
const outside = tempDir();

beforeAll(async () => {
  const files = {
    "src/ui/Card.figma.ts": "",
    "src/ui/Button.figma.tsx": "export const Mapped = 1;",
    "src/ui/Button.test.tsx": "export const Tested = 1;",
    "src/ui/Button.tsx":
      "export const Button = () => null;\nexport function useButton() {}\nexport default function Card() {}",
    "node_modules/pkg/Thing.figma.ts": "",
    "node_modules/pkg/x.ts": "export const Vendor = 1;",
    ".git/Hook.figma.ts": "",
  };
  for (const [file, source] of Object.entries(files)) {
    await mkdir(path.dirname(root.file(file)), { recursive: true });
    await writeFile(root.file(file), source);
  }
  await writeFile(outside.file("Secret.figma.ts"), "");
  // A file link needs a privilege Windows does not grant by default.
  await symlink(outside.file("Secret.figma.ts"), root.file("src/Escape.figma.ts")).catch(() => {});
});

test("finds the workspace's own Code Connect files, as sorted POSIX paths", async () => {
  const found = ["src/ui/Button.figma.tsx", "src/ui/Card.figma.ts"];
  expect(await discoverCodeConnectFiles(root.path)).toEqual(found);
  expect(await discoverCodeConnectFiles(outside.path)).toEqual(["Secret.figma.ts"]);
});

// An MCP client may start the server in a home or system folder; walking that would hang.
test("refuses a tree over the directory budget, naming the fix", async () => {
  await expect(discoverCodeConnectFiles(root.path, 2)).rejects.toThrow(/project root/);
  expect(await discoverCodeConnectFiles(root.path, 3)).toHaveLength(2);
});

test("finds capitalised exports, skipping mappings, tests and dependencies", async () => {
  const source = "src/ui/Button.tsx";
  expect(await findExportedComponents(root.path)).toEqual([
    { name: "Button", source },
    { name: "Card", source },
  ]);
});

test("ranks candidates by name, whatever its case, separators or variant path", () => {
  const exported = ["Button", "ButtonGroup", "Card", "IconButton"].map((name) => ({
    name,
    source: `src/ui/${name}.tsx`,
  }));
  expect(scoreCandidates("Button", exported)[0].evidence).toMatch(/exact/i);
  for (const [name, component] of [
    ["Button", "Button"],
    ["Button/Primary", "Button"],
    ["icon button", "IconButton"],
  ]) {
    expect(scoreCandidates(name, exported)[0].component).toBe(component);
  }
  expect(scoreCandidates("Zzzz Widget", exported)).toEqual([]);
});
