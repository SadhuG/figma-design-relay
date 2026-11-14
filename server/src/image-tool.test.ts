import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { jpegWithOrientation } from "./image-orientation-fixture.test.js";
import { readImageSize } from "./image-size.js";
import { registerTools } from "./tools.js";

let root: string;
let previousCwd: string;
let handler: (args: any) => Promise<any>;
let calls: Array<{ params: Record<string, unknown>; fileKey?: string }>;
let closeListeners: Array<(fileKey: string) => void>;
/** What the fake plugin answers; each call shifts one. */
let answers: Array<(params: Record<string, unknown>) => any>;
/** Every transform the fake runner was asked for, and the size/format it answers with. */
let runnerOps: any[];
/** When set, the fake runner fails with it. */
let runnerError: Error | undefined;
/** The files the fake relay says are connected. */
let files: Array<{ fileKey: string; fileName: string }>;

const okAnswer = (hash: string) => () => ({
  type: "create_image",
  requestId: "r",
  data: { nodeId: "1:2", imageHash: hash },
});
const targetAnswer = (hash: string, nodeId: string) => () => ({
  type: "create_image",
  requestId: "r",
  data: { nodeId, nodeType: "RECTANGLE", nodeName: "n", imageHash: hash },
});
const missing = () => ({ type: "create_image", requestId: "r", error: "image-missing: gone" });

beforeEach(async () => {
  previousCwd = process.cwd();
  root = await mkdtemp(path.join(tmpdir(), "relay-image-tool-"));
  process.chdir(root);
  calls = [];
  answers = [];
  runnerOps = [];
  runnerError = undefined;
  closeListeners = [];
  files = [{ fileKey: "relay-a", fileName: "A" }];
  const node = {
    listConnectedFiles: () => files,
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
    0,
    {
      imageRunner: {
        async run(bytes: Uint8Array, op: any) {
          runnerOps.push(op);
          if (runnerError) throw runnerError;
          const size = readImageSize(bytes)!;
          const scale = op.maxSidePx / Math.max(size.width, size.height);
          return {
            bytes: Buffer.from("shrunk"),
            width: Math.round(size.width * scale),
            height: Math.round(size.height * scale),
            format: op.format,
          };
        },
      } as any,
    }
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
  files = [
    { fileKey: "f1", fileName: "One" },
    { fileKey: "f2", fileName: "Two" },
  ];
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
  answers = [okAnswer("h1"), targetAnswer("h1", "1:9")];
  await handler({ source: "a.png" });
  const result = data(await handler({ source: "a.png", targetNodeId: "1:9", replaceFills: true }));
  expect(result.reused).toBe(true);
  expect(calls[1].params).toEqual({ targetNodeId: "1:9", replaceFills: true, imageHash: "h1" });
});

test("the conflict error says what to do next", async () => {
  const result = await handler({ source: "a.png", targetNodeId: "1:2", x: 4, name: "n" });
  expect(result.content[0].text).toContain("Remove x, name, or leave out targetNodeId");
});

// Header-only fixtures: just enough bytes for readImageSize.
const u32 = (n: number) =>
  Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const pngHeader = (w: number, h: number) =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    u32(13),
    Buffer.from("IHDR"),
    u32(w),
    u32(h),
    Buffer.alloc(8),
  ]);
const jpegHeader = (w: number, h: number) =>
  Buffer.from([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0,
    17,
    8,
    h >> 8,
    h & 255,
    w >> 8,
    w & 255,
    3,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
  ]);
const gifHeader = (w: number, h: number) =>
  Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, w & 255, w >> 8, h & 255, h >> 8, 0, 0]);
const webpHeader = (w: number, h: number) => {
  const b = Buffer.alloc(30);
  b.write("RIFF", 0);
  b.write("WEBP", 8);
  b.write("VP8X", 12);
  b.writeUIntLE(w - 1, 24, 3);
  b.writeUIntLE(h - 1, 27, 3);
  return b;
};

test("6000 px PNG is sent at 4096 px", async () => {
  await writeFile(path.join(root, "big.png"), pngHeader(6000, 3000));
  answers = [okAnswer("h1")];
  const result = data(await handler({ source: "big.png" }));
  expect(runnerOps).toEqual([{ kind: "transform", maxSidePx: 4096, format: "png" }]);
  expect(Buffer.from(calls[0].params.imageBase64 as string, "base64").toString()).toBe("shrunk");
  expect(calls[0].params.downscale).toBeUndefined();
  expect(result.originalSize).toEqual({ width: 6000, height: 3000 });
  expect(result.finalSize).toEqual({ width: 4096, height: 2048 });
});

test("a JPEG stays JPEG", async () => {
  await writeFile(path.join(root, "big.jpg"), jpegHeader(5000, 4000));
  answers = [okAnswer("h1")];
  await handler({ source: "big.jpg" });
  expect(runnerOps[0].format).toBe("jpeg");
});

test("webp over 4096 becomes png", async () => {
  await writeFile(path.join(root, "big.webp"), webpHeader(5000, 4000));
  answers = [okAnswer("h1")];
  await handler({ source: "big.webp" });
  expect(runnerOps[0].format).toBe("png");
});

test("downscale false refuses with the limit", async () => {
  await writeFile(path.join(root, "big.png"), pngHeader(6000, 3000));
  const result = await handler({ source: "big.png", downscale: false });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("6000×3000");
  expect(result.content[0].text).toContain("4096");
  expect(runnerOps).toHaveLength(0);
  expect(calls).toHaveLength(0);
});

test("a 6000 px GIF is refused", async () => {
  await writeFile(path.join(root, "big.gif"), gifHeader(6000, 3000));
  const result = await handler({ source: "big.gif" });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("GIF");
  expect(result.content[0].text).toContain("6000×3000");
  expect(runnerOps).toHaveLength(0);
  expect(calls).toHaveLength(0);
});

test("an 8064×6048 JPEG header is refused before the runner is called", async () => {
  await writeFile(path.join(root, "phone.jpg"), jpegHeader(8064, 6048));
  const result = await handler({ source: "phone.jpg" });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toBe(
    "This image is 8064×6048 (48.8 million pixels). The relay can shrink images up to 40 million pixels; shrink it in another app first."
  );
  expect(runnerOps).toHaveLength(0);
  expect(calls).toHaveLength(0);
});

test("an image within 4096 px has no originalSize/finalSize", async () => {
  await writeFile(path.join(root, "ok.png"), pngHeader(4096, 100));
  answers = [okAnswer("h1")];
  const result = data(await handler({ source: "ok.png" }));
  expect(result.originalSize).toBeUndefined();
  expect(result.finalSize).toBeUndefined();
  expect(runnerOps).toHaveLength(0);
});

test("a hit on a shrunk image reports the stored sizes without running the runner", async () => {
  await writeFile(path.join(root, "big.png"), pngHeader(6000, 3000));
  answers = [okAnswer("h1"), okAnswer("h1")];
  await handler({ source: "big.png" });
  const again = data(await handler({ source: "big.png" }));
  expect(again.reused).toBe(true);
  expect(again.originalSize).toEqual({ width: 6000, height: 3000 });
  expect(again.finalSize).toEqual({ width: 4096, height: 2048 });
  expect(runnerOps).toHaveLength(1);
  expect(calls[1].params.imageHash).toBe("h1");
});

test("a cached oversized image refused with downscale false", async () => {
  await writeFile(path.join(root, "big.png"), pngHeader(6000, 3000));
  answers = [okAnswer("h1")];
  await handler({ source: "big.png" });
  const result = await handler({ source: "big.png", downscale: false });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("6000×3000");
  expect(calls).toHaveLength(1);
});

test("the image-missing resend shrinks once more and sends the shrunk bytes", async () => {
  await writeFile(path.join(root, "big.png"), pngHeader(6000, 3000));
  answers = [okAnswer("h1"), missing, okAnswer("h2")];
  await handler({ source: "big.png" });
  const resent = data(await handler({ source: "big.png" }));
  expect(resent.reused).toBe(false);
  expect(resent.originalSize).toEqual({ width: 6000, height: 3000 });
  expect(runnerOps).toHaveLength(2);
  expect(Buffer.from(calls[2].params.imageBase64 as string, "base64").toString()).toBe("shrunk");
});

const failing = (message: string) => () => ({
  type: "create_image",
  requestId: "r",
  error: message,
});
const throwing = (message: string) => () => {
  throw new Error(message);
};

test("an older leader's 400 on a hash resends bytes, then the scope sends bytes", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [okAnswer("h1"), throwing("Required"), okAnswer("h1"), okAnswer("h1")];
  await handler({ source: "a.png" });
  const second = data(await handler({ source: "a.png" }));
  expect(second.nodeId).toBe("1:2");
  expect(typeof calls[2].params.imageBase64).toBe("string");
  await handler({ source: "a.png" });
  expect(calls[3].params.imageHash).toBeUndefined();
  expect(typeof calls[3].params.imageBase64).toBe("string");
});

test("a real error fails on both attempts, returns the bytes error and marks nothing", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [
    okAnswer("h1"),
    failing("targetNodeId 1:9 not found"),
    failing("targetNodeId 1:9 not found (bytes)"),
    okAnswer("h1"),
  ];
  await handler({ source: "a.png" });
  const result = await handler({ source: "a.png", targetNodeId: "1:9" });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("(bytes)");
  expect(calls).toHaveLength(3);
  await handler({ source: "a.png" });
  expect(calls[3].params.imageHash).toBe("h1");
});

test("a hash cached for a closed file is not sent to the file that replaced it", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [okAnswer("h1"), okAnswer("h2")];
  await handler({ source: "a.png" });
  files = [{ fileKey: "relay-b", fileName: "B" }];
  await handler({ source: "a.png" });
  expect(calls[1].params.imageHash).toBeUndefined();
  expect(typeof calls[1].params.imageBase64).toBe("string");
});

test("a name lookup reaches the entry the exact key made", async () => {
  files = [
    { fileKey: "relay-a", fileName: "Alpha" },
    { fileKey: "relay-b", fileName: "Beta" },
  ];
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [okAnswer("h1"), okAnswer("h1")];
  await handler({ source: "a.png", fileKey: "relay-a" });
  const again = data(await handler({ source: "a.png", fileKey: "alpha" }));
  expect(again.reused).toBe(true);
  expect(calls[1].params.imageHash).toBe("h1");
});

test("with several files and no fileKey nothing is cached", async () => {
  files = [
    { fileKey: "relay-a", fileName: "Alpha" },
    { fileKey: "relay-b", fileName: "Beta" },
  ];
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [okAnswer("h1"), okAnswer("h1")];
  await handler({ source: "a.png" });
  await handler({ source: "a.png" });
  expect(typeof calls[1].params.imageBase64).toBe("string");
});

test("a sideways photo reports its upright size as originalSize", async () => {
  await writeFile(
    path.join(root, "phone.jpg"),
    jpegWithOrientation(6, { width: 6000, height: 4000 })
  );
  answers = [okAnswer("h1")];
  const result = data(await handler({ source: "phone.jpg" }));
  expect(runnerOps).toEqual([{ kind: "transform", maxSidePx: 4096, format: "jpeg" }]);
  expect(result.originalSize).toEqual({ width: 4000, height: 6000 });
  expect(result.finalSize).toEqual({ width: 2731, height: 4096 });
});

test("a plugin that ignored targetNodeId is reported with the stray rectangle's id", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [okAnswer("h1")];
  const result = await handler({ source: "a.png", targetNodeId: "1:9" });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("1:2");
  expect(result.content[0].text).toContain("too old to fill an existing layer");
  expect(result.content[0].text).toContain("Delete that rectangle");
});

test("an answer about some other node than the target is refused too", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [targetAnswer("h1", "7:7")];
  const result = await handler({ source: "a.png", targetNodeId: "1:9" });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("7:7");
});

test.each([
  "The image helper stopped while working on this image (it may have run out of memory). Try a smaller size or a crop.",
  "Image processing took longer than 150 seconds and was stopped. Try a smaller size, a crop, or a smaller image.",
  "The image could not be resized (oom). Try a smaller size or a crop.",
])("a runner resource failure points to process_image, not a crop: %s", async (message) => {
  await writeFile(path.join(root, "big.png"), pngHeader(6000, 3000));
  runnerError = new Error(message);
  const result = await handler({ source: "big.png" });
  expect(result.isError).toBe(true);
  const text = result.content[0].text as string;
  expect(text).toContain("Shrink it with process_image or another app first.");
  expect(text).not.toContain("crop");
  expect(text).not.toContain("Try a smaller");
  expect(calls).toHaveLength(0);
});

test("a decode failure keeps its own message", async () => {
  await writeFile(path.join(root, "big.png"), pngHeader(6000, 3000));
  runnerError = new Error("The PNG image could not be decoded. It may be damaged.");
  const result = await handler({ source: "big.png" });
  expect(result.content[0].text).toBe("The PNG image could not be decoded. It may be damaged.");
});
