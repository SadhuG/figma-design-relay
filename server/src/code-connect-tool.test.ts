import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { registerTools } from "./tools.js";

// The tool writes into the working directory; a regression must not write into the repo.
let dir: string;
let cwd: string;
beforeAll(async () => {
  cwd = process.cwd();
  dir = await mkdtemp(path.join(tmpdir(), "cc-tool-"));
  process.chdir(dir);
});
afterAll(async () => {
  process.chdir(cwd);
  await rm(dir, { recursive: true, force: true });
});

/** The registered add_code_connect_map handler, over a node with these files connected. */
function addMapHandler(files: unknown[]) {
  const handlers = new Map<string, (...args: any[]) => Promise<any>>();
  const sent: string[] = [];
  registerTools(
    { tool: (name: string, ...args: any[]) => handlers.set(name, args.at(-1)) } as any,
    {
      listConnectedFiles: () => files,
      sendWithParams: async (type: string) => {
        sent.push(type);
        return { data: { id: "1:2", name: "Button" } };
      },
    } as any,
    0
  );
  return { handler: handlers.get("add_code_connect_map")!, sent };
}

const args = { nodeId: "1:2", component: "Button", file: "src/Button.figma.tsx" };

for (const fileKey of ["relay-mhx2k3-ab12cd34", "relay-mhx2k3-ab12cd34-w1a2b"]) {
  test(`add_code_connect_map asks for figmaFileKey when the file is filed under ${fileKey}`, async () => {
    const { handler, sent } = addMapHandler([{ fileKey, fileName: "Draft" }]);
    const implicit = await handler(args);
    expect(implicit.isError).toBe(true);
    expect(implicit.content[0].text).toContain("Pass figmaFileKey");
    const explicit = await handler({ ...args, fileKey });
    expect(explicit.isError).toBe(true);
    expect(explicit.content[0].text).toContain("Pass figmaFileKey");
    // Refused before anything reached the plugin or the disk.
    expect(sent).toEqual([]);
  });
}
