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
