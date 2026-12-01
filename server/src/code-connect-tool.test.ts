import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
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
      // Answers as the current bridge does: from the one open file, naming it and its session.
      sendWithParams: async (type: string, _ids?: string[], _params?: unknown, key?: string) => {
        sent.push(type);
        const [only] = files as Array<{ fileKey: string; fileName: string }>;
        return {
          data: { id: "1:2", name: "Button" },
          fileKey: only.fileKey,
          fileName: only.fileName,
          session: "s1",
          ...(key === undefined ? {} : { matchedBy: "key" }),
        };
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
    // The key comes from the file that answered, so the plugin is asked (a read) first; the
    // refusal comes before anything reaches the disk.
    expect(sent.every((type) => type === "get_context_for_code_connect")).toBe(true);
    expect(existsSync(path.join(dir, args.file))).toBe(false);
  });
}

test("a file reached by its name never lends that name to the mapping URL as a file key", async () => {
  const handlers = new Map<string, (...args: any[]) => Promise<any>>();
  registerTools(
    { tool: (name: string, ...rest: any[]) => handlers.set(name, rest.at(-1)) } as any,
    {
      listConnectedFiles: () => [
        { fileKey: "relay-mhx2k3-ab12cd34", fileName: "MobileDesignSystemV2" },
      ],
      sendWithParams: async (type: string) => ({
        type,
        requestId: "r",
        data: { id: "1:2", name: "Button" },
        fileKey: "relay-mhx2k3-ab12cd34",
        fileName: "MobileDesignSystemV2",
        session: "s1",
        matchedBy: "name",
        notice: 'Note: "MobileDesignSystemV2" is not a connected fileKey…',
      }),
    } as any,
    0
  );
  const handler = handlers.get("add_code_connect_map")!;
  // A 20-character name is shaped like a Figma key; it must not become one. (A current relay
  // refuses the name outright, as the call is exact; an older one may still match it.)
  const refused = await handler({ ...args, fileKey: "MobileDesignSystemV2" });
  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain("matched a file by its name");
  expect(refused.content[0].text).toContain("figmaFileKey");
  expect(existsSync(path.join(dir, args.file))).toBe(false);
  // Even with the real key from the URL: the answer is not confirmed as the file named.
  const still = await handler({
    ...args,
    fileKey: "MobileDesignSystemV2",
    figmaFileKey: "AbCdEfGhIjKlMnOpQrStUv",
  });
  expect(still.isError).toBe(true);
  expect(existsSync(path.join(dir, args.file))).toBe(false);
});

/** Every registered tool's description, by name. */
function descriptions(): Map<string, string> {
  const found = new Map<string, string>();
  registerTools(
    { tool: (name: string, description: unknown) => found.set(name, String(description)) } as any,
    { listConnectedFiles: () => [], sendWithParams: async () => ({}) } as any,
    0
  );
  return found;
}

const firstSentence = (text: string) => text.slice(0, text.indexOf(". ") + 1);

test("add_code_connect_map's first sentence says it writes a local *.figma.tsx file", () => {
  const lead = firstSentence(descriptions().get("add_code_connect_map")!);
  expect(lead).toContain("local *.figma.tsx file");
  expect(lead).toContain("publishes nothing to Figma");
});

test("get_screenshot tells a client that parses the old JSON to pass raw: true", () => {
  const text = descriptions().get("get_screenshot")!;
  expect(text).toContain("before 0.13.0");
  expect(text).toContain("must pass raw: true");
});

test("get_screenshot says the files fallback's preview may be a later image, or none", () => {
  const text = descriptions().get("get_screenshot")!;
  expect(text).toContain("a later image that fits as it is");
  expect(text).toContain("no preview when none fits");
});
