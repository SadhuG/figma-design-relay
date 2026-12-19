import { expect, test } from "bun:test";
import { registerTools } from "./tools.js";
import { VERSION } from "./version.js";

function listFilesHandler(files: unknown[] | undefined, port = 0) {
  const handlers = new Map<string, (...args: any[]) => Promise<any>>();
  registerTools(
    { tool: (name: string, ...args: any[]) => handlers.set(name, args.at(-1)) } as any,
    { listConnectedFiles: () => files } as any,
    port
  );
  return handlers.get("list_files")!;
}

test("list_files' description states the same-name copy limit and says to ask the user", () => {
  let description = "";
  registerTools(
    {
      tool: (name: string, text: unknown) => {
        if (name === "list_files") description = String(text);
      },
    } as any,
    { listConnectedFiles: () => [] } as any,
    0
  );
  expect(description).toContain(
    "a copy whose name is still the one stored with the copied id can take"
  );
  // Not only a renamed copy, and not only while the original is closed.
  expect(description).toContain("open with its plugin not running");
  expect(description).toContain("no file id that survives a copy");
  // A same-name copy passes any check by name or node, so the user is the one who can confirm.
  expect(description).toContain("ask the user which file is open and that no copy of it is");
  // A duplicate gets a new key only when its name differs from the stored one.
  expect(description).toContain("a duplicate whose name differs from the name stored with its id");
  expect(description).toContain("an edit sent without a fileKey");
  expect(description).not.toContain("read a node you expect");
  // A fresh listing can already show the copy, so the advice is not only for old keys.
  expect(description).toContain("even for a key list_files just returned");
  expect(description).not.toContain("saved long ago");
});

test("list_files keeps the JSON array block and adds the version block", async () => {
  const files = [{ fileKey: "k1", fileName: "Brand", editorType: "figma" }];
  const result = await listFilesHandler(files)();
  expect(result.content).toHaveLength(2);
  // Byte-identical to the block before versions existed, for a plugin that sent none.
  expect(result.content[0]).toEqual({ type: "text", text: JSON.stringify(files) });
  const lines = result.content[1].text.split("\n");
  expect(lines[0]).toBe(`Relay server v${VERSION}`);
  expect(lines[1]).toContain("older than 0.12.0");
});

test("list_files adds nothing but the version line when plugin and server agree", async () => {
  const result = await listFilesHandler([
    { fileKey: "k1", fileName: "Brand", pluginVersion: VERSION, build: "stable" },
  ])();
  expect(result.content[1].text).toBe(`Relay server v${VERSION}`);
});
