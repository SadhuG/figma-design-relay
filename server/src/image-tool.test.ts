import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { registerTools } from "./tools.js";

let root: string;
let previousCwd: string;
let handler: (args: any) => Promise<any>;
let calls: Array<{ params: Record<string, unknown>; fileKey?: string }>;
let closeListeners: Array<(fileKey: string) => void>;
/** What the fake plugin answers; each call shifts one. */
let answers: Array<(params: Record<string, unknown>) => any>;

const okAnswer = (hash: string) => () => ({
  type: "create_image",
  requestId: "r",
  data: { nodeId: "1:2", imageHash: hash },
});
const missing = () => ({ type: "create_image", requestId: "r", error: "image-missing: gone" });

beforeEach(async () => {
  previousCwd = process.cwd();
  root = await mkdtemp(path.join(tmpdir(), "relay-image-tool-"));
  process.chdir(root);
  calls = [];
  answers = [];
  closeListeners = [];
  const node = {
    async sendWithParams(
      _type: string,
      _ids: unknown,
      params: Record<string, unknown>,
      fileKey?: string
    ) {
      calls.push({ params, fileKey });
      const next = answers.shift();
      if (!next) throw new Error("unexpected call");
      return next(params);
    },
    onFileClosed(listener: (fileKey: string) => void) {
      closeListeners.push(listener);
    },
  };
  registerTools(
    {
      tool(name: string, ...args: any[]) {
        if (name === "create_image") handler = args.at(-1);
      },
    } as any,
    node as any,
    0
  );
});
afterEach(async () => {
  process.chdir(previousCwd);
  await rm(root, { recursive: true, force: true });
});

const data = (result: any) => JSON.parse(result.content[0].text);

test("a second call sends the hash, not bytes, and says reused", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [okAnswer("h1"), okAnswer("h1")];
  const first = data(await handler({ source: "a.png", fileKey: "f" }));
  expect(first.reused).toBeUndefined();
  const second = data(await handler({ source: "a.png", fileKey: "f" }));
  expect(second.reused).toBe(true);
  expect(typeof calls[0].params.imageBase64).toBe("string");
  expect(calls[1].params.imageBase64).toBeUndefined();
  expect(calls[1].params.imageHash).toBe("h1");
});

test("image-missing triggers exactly one resend and refreshes the entry", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [okAnswer("h1"), missing, okAnswer("h2"), okAnswer("h2")];
  await handler({ source: "a.png" });
  const resent = data(await handler({ source: "a.png" }));
  expect(resent.reused).toBe(false);
  expect(calls).toHaveLength(3);
  expect(typeof calls[2].params.imageBase64).toBe("string");
  expect(calls[2].params.imageHash).toBeUndefined();
  // The entry now holds h2.
  await handler({ source: "a.png" });
  expect(calls[3].params.imageHash).toBe("h2");
});

test("a resend that fails again is reported, not retried", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [okAnswer("h1"), missing, missing];
  await handler({ source: "a.png" });
  const result = await handler({ source: "a.png" });
  expect(result.isError).toBe(true);
  expect(calls).toHaveLength(3);
});

test("entries are per file and a closed file is forgotten", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [okAnswer("h1"), okAnswer("h9"), okAnswer("h1"), okAnswer("h1")];
  await handler({ source: "a.png", fileKey: "f1" });
  await handler({ source: "a.png", fileKey: "f2" });
  expect(typeof calls[1].params.imageBase64).toBe("string");
  closeListeners.forEach((l) => l("f1"));
  await handler({ source: "a.png", fileKey: "f1" });
  expect(typeof calls[2].params.imageBase64).toBe("string");
});

test("a path outside the working directory is refused before any cache hit", async () => {
  const outside = await mkdtemp(path.join(tmpdir(), "relay-image-tool-out-"));
  try {
    const file = path.join(outside, "x.png");
    await writeFile(file, "x");
    answers = [okAnswer("h1")];
    const result = await handler({ source: file });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("inside");
    expect(calls).toHaveLength(0);
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

test("targetNodeId with x is refused before anything is read or sent", async () => {
  const result = await handler({ source: "a.png", targetNodeId: "1:2", x: 4 });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("x");
  expect(calls).toHaveLength(0);
});

const oldPlugin = (params: Record<string, unknown>) =>
  params.imageBase64 === undefined
    ? { type: "create_image", requestId: "r", error: "imageBase64 is required for create_image" }
    : { type: "create_image", requestId: "r", data: { nodeId: "1:2", imageHash: "hOld" } };

test("an older plugin that wants bytes gets them once, then never a hash in that scope", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [oldPlugin, oldPlugin, oldPlugin, oldPlugin];
  await handler({ source: "a.png", fileKey: "f" });
  // Pretend a cache entry exists by uploading to the scope, which the first call did.
  const second = data(await handler({ source: "a.png", fileKey: "f" }));
  expect(second.nodeId).toBe("1:2");
  expect(second.reused).toBe(false);
  expect(calls[1].params.imageHash).toBe("hOld");
  expect(typeof calls[2].params.imageBase64).toBe("string");
  const third = data(await handler({ source: "a.png", fileKey: "f" }));
  expect(third.nodeId).toBe("1:2");
  expect(calls[3].params.imageHash).toBeUndefined();
  expect(typeof calls[3].params.imageBase64).toBe("string");
  expect(calls).toHaveLength(4);
});

test("a data uri hit reuses the upload", async () => {
  answers = [okAnswer("h1"), okAnswer("h1")];
  const uri = "data:image/png;base64,AAEC";
  await handler({ source: uri });
  const again = data(await handler({ source: uri }));
  expect(again.reused).toBe(true);
  expect(calls[1].params.imageHash).toBe("h1");
});

test("a hit with targetNodeId sends the hash and the target", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [okAnswer("h1"), okAnswer("h1")];
  await handler({ source: "a.png" });
  const result = data(await handler({ source: "a.png", targetNodeId: "1:9", replaceFills: true }));
  expect(result.reused).toBe(true);
  expect(calls[1].params).toEqual({ targetNodeId: "1:9", replaceFills: true, imageHash: "h1" });
});

test("the conflict error says what to do next", async () => {
  const result = await handler({ source: "a.png", targetNodeId: "1:2", x: 4, name: "n" });
  expect(result.content[0].text).toContain("Remove x, name, or leave out targetNodeId");
});
