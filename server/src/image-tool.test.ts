import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { jpegWithOrientation } from "./image-orientation-fixture.test.js";
import { readImageSize } from "./image-size.js";
import { registerTools } from "./tools.js";
import { VERSION } from "./version.js";

let root: string;
let previousCwd: string;
let handler: (args: any) => Promise<any>;
let handlers: Map<string, (args: any) => Promise<any>>;
let calls: Array<{
  type: string;
  params: Record<string, unknown>;
  fileKey?: string;
  record?: boolean;
}>;
let closeListeners: Array<(fileKey: string) => void>;
/** What the fake plugin answers; each call shifts one. */
let answers: Array<(params: Record<string, unknown>) => any>;
/** Every transform the fake runner was asked for, and the size/format it answers with. */
let runnerOps: any[];
/** When set, the fake runner fails with it. */
let runnerError: Error | undefined;
/** The files the fake relay says are connected; this release's plugin unless a test says not. */
let files: Array<{ fileKey: string; fileName: string; pluginVersion?: string }>;
/** The version the (fake) leader reports in list_files. */
let leaderVersion: string | undefined;
/** Outcomes recorded in the call history without going through a send. */
let recorded: Array<{ tool: string; error?: string; how?: any }>;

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
const missing = () => ({
  type: "create_image",
  requestId: "r",
  error: "image-missing: gone",
  code: "image-missing",
});

beforeEach(async () => {
  previousCwd = process.cwd();
  root = await mkdtemp(path.join(tmpdir(), "relay-image-tool-"));
  process.chdir(root);
  calls = [];
  answers = [];
  runnerOps = [];
  runnerError = undefined;
  closeListeners = [];
  handlers = new Map();
  recorded = [];
  leaderVersion = VERSION;
  files = [{ fileKey: "relay-a", fileName: "A", pluginVersion: VERSION }];
  const node = {
    listConnectedFiles: () => files,
    async sendWithParams(
      type: string,
      _ids: unknown,
      params: Record<string, unknown>,
      fileKey?: string,
      opts?: { record?: boolean }
    ) {
      calls.push({ type, params, fileKey, ...(opts?.record === false ? { record: false } : {}) });
      const next = answers.shift();
      if (!next) throw new Error("unexpected call");
      return next(params);
    },
    onFileClosed(listener: (fileKey: string) => void) {
      closeListeners.push(listener);
    },
    startCall(tool: string) {
      const finish = (error?: string, how?: any) => {
        recorded.push({ tool, ...(error === undefined ? {} : { error }), ...(how ? { how } : {}) });
      };
      return Object.assign(finish, { jobEnded: () => {} });
    },
  };
  registerTools(
    {
      tool(name: string, ...args: any[]) {
        handlers.set(name, args.at(-1));
        if (name === "create_image") handler = args.at(-1);
      },
    } as any,
    node as any,
    0,
    {
      listFiles: async () => ({ files, serverVersion: leaderVersion }),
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
  const first = data(await handler({ source: "a.png", fileKey: "relay-a" }));
  expect(first.reused).toBeUndefined();
  const second = data(await handler({ source: "a.png", fileKey: "relay-a" }));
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
    { fileKey: "f1", fileName: "One", pluginVersion: VERSION },
    { fileKey: "f2", fileName: "Two", pluginVersion: VERSION },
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

test("a plugin older than 0.15.0 is never offered a hash: every call sends bytes", async () => {
  files = [{ fileKey: "relay-a", fileName: "A", pluginVersion: "0.14.0" }];
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [okAnswer("hOld"), okAnswer("hOld")];
  await handler({ source: "a.png" });
  const second = data(await handler({ source: "a.png" }));
  expect(second.reused).toBeUndefined();
  expect(calls.map((c) => typeof c.params.imageBase64)).toEqual(["string", "string"]);
  expect(calls.every((c) => c.params.imageHash === undefined)).toBe(true);
});

test("a plugin that reports no version is never offered a hash", async () => {
  files = [{ fileKey: "relay-a", fileName: "A" }];
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [okAnswer("h1"), okAnswer("h1")];
  await handler({ source: "a.png" });
  await handler({ source: "a.png" });
  expect(calls[1].params.imageHash).toBeUndefined();
});

test("a leader older than 0.15.0 is never sent a hash", async () => {
  leaderVersion = "0.14.0";
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [okAnswer("h1"), okAnswer("h1")];
  await handler({ source: "a.png" });
  await handler({ source: "a.png" });
  expect(calls[1].params.imageHash).toBeUndefined();
  expect(typeof calls[1].params.imageBase64).toBe("string");
});

test("targetNodeId on a plugin older than 0.15.0 is refused before anything is sent", async () => {
  files = [{ fileKey: "relay-a", fileName: "A", pluginVersion: "0.14.0" }];
  await writeFile(path.join(root, "a.png"), "pixels");
  const result = await handler({ source: "a.png", targetNodeId: "1:9" });
  expect(result.isError).toBe(true);
  const text = result.content[0].text as string;
  expect(text).toContain("0.14.0");
  expect(text).toContain("fill an existing layer");
  expect(text).toContain("Nothing was sent");
  expect(text).toMatch(/[Rr]elaunch/);
  expect(calls).toHaveLength(0);
});

test("targetNodeId through a leader older than 0.15.0 is refused before anything is sent", async () => {
  leaderVersion = "0.14.0";
  await writeFile(path.join(root, "a.png"), "pixels");
  const result = await handler({ source: "a.png", targetNodeId: "1:9" });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("leader relay session");
  expect(result.content[0].text).toContain("Restart");
  expect(calls).toHaveLength(0);
});

test("a leader from before list_files reported its version counts as too old for targetNodeId", async () => {
  leaderVersion = undefined;
  await writeFile(path.join(root, "a.png"), "pixels");
  const result = await handler({ source: "a.png", targetNodeId: "1:9" });
  expect(result.isError).toBe(true);
  expect(calls).toHaveLength(0);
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
/** A relay-made error, tagged with its kind the way the bridge and the follower tag them. */
const throwing = (message: string, errorKind?: string, code?: string) => (): never => {
  throw Object.assign(new Error(message), errorKind ? { errorKind } : {}, code ? { code } : {});
};

test("only the structured code triggers a resend, not the words image-missing", async () => {
  // A routing notice names the file the agent asked for, which can be "image-missing".
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [
    okAnswer("h1"),
    failing(
      'Parent 9:9 not found\n\nNote: "image-missing" is not a connected fileKey, so this call used "A".'
    ),
  ];
  await handler({ source: "a.png" });
  const result = await handler({ source: "a.png", fileKey: "image-missing" });
  expect(result.isError).toBe(true);
  expect(calls).toHaveLength(2);
});

test("a follower's thrown error with the image-missing code is resent once", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [okAnswer("h1"), throwing("gone", undefined, "image-missing"), okAnswer("h2")];
  await handler({ source: "a.png" });
  const result = data(await handler({ source: "a.png" }));
  expect(result.reused).toBe(false);
  expect(typeof calls[2].params.imageBase64).toBe("string");
});

test("a follower's thrown error that only says image-missing is not resent", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [okAnswer("h1"), throwing('Note: "image-missing" is not a connected fileKey')];
  await handler({ source: "a.png" });
  const result = await handler({ source: "a.png" });
  expect(result.isError).toBe(true);
  expect(calls).toHaveLength(2);
});

test("a leader's validation refusal of a hash (nothing sent to Figma) resends the bytes", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [okAnswer("h1"), throwing("Required", "validation"), okAnswer("h1")];
  await handler({ source: "a.png" });
  const second = data(await handler({ source: "a.png" }));
  expect(second.nodeId).toBe("1:2");
  expect(typeof calls[2].params.imageBase64).toBe("string");
});

test("a plugin's own error on the hash path is answered as it is, with no resend", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [okAnswer("h1"), failing("targetNodeId 1:9 not found in this file."), okAnswer("h1")];
  await handler({ source: "a.png" });
  const result = await handler({ source: "a.png", targetNodeId: "1:9" });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("targetNodeId 1:9 not found");
  expect(calls).toHaveLength(2);
  // The cached hash still holds for the next call.
  await handler({ source: "a.png" });
  expect(calls[2].params.imageHash).toBe("h1");
});

test("a follower's plugin error (thrown, untagged) is not resent either", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [okAnswer("h1"), throwing("Node 1:9 (GROUP) can't take an image fill.")];
  await handler({ source: "a.png" });
  const result = await handler({ source: "a.png", targetNodeId: "1:9" });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("can't take an image fill");
  expect(calls).toHaveLength(2);
});

test.each([
  ["timeout", "Request timed out (3 minutes)."],
  ["not-connected", "Plugin disconnected"],
])(
  "a hash placement whose outcome is unknown (%s) is not resent and says to check first",
  async (kind, message) => {
    await writeFile(path.join(root, "a.png"), "pixels");
    answers = [okAnswer("h1"), throwing(message, kind)];
    await handler({ source: "a.png" });
    const result = await handler({ source: "a.png" });
    expect(result.isError).toBe(true);
    const text = result.content[0].text as string;
    expect(text).toContain(message);
    expect(text).toContain("may or may not have been placed");
    expect(text).toMatch(/get_node|get_screenshot/);
    // No second rectangle: the bytes were not sent after a placement that may have landed.
    expect(calls).toHaveLength(2);
  }
);

test("a follower that can't reach the leader during a hash placement doesn't resend", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [okAnswer("h1"), throwing("fetch failed", "not-connected")];
  await handler({ source: "a.png" });
  const result = await handler({ source: "a.png" });
  expect(result.isError).toBe(true);
  expect(calls).toHaveLength(2);
});

test("20 simultaneous placements of one image upload it once; the rest use its hash", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  let uploads = 0;
  const answer = async (params: Record<string, unknown>) => {
    if (params.imageBase64 !== undefined) {
      uploads += 1;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return { type: "create_image", requestId: "r", data: { nodeId: "1:2", imageHash: "h1" } };
  };
  answers = Array.from({ length: 20 }, () => answer);
  const results = await Promise.all(Array.from({ length: 20 }, () => handler({ source: "a.png" })));
  expect(results.every((r) => !r.isError)).toBe(true);
  expect(uploads).toBe(1);
  expect(calls.filter((c) => c.params.imageHash === "h1")).toHaveLength(19);
  expect(results.filter((r) => data(r).reused === true)).toHaveLength(19);
});

test("4 simultaneous hits on a stale hash refresh it with one upload", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  let uploads = 0;
  const answer = async (params: Record<string, unknown>) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (params.imageHash === "h1") return missing();
    if (params.imageBase64 !== undefined) {
      uploads += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { type: "create_image", requestId: "r", data: { nodeId: "1:3", imageHash: "h2" } };
    }
    return { type: "create_image", requestId: "r", data: { nodeId: "1:4", imageHash: "h2" } };
  };
  answers = [okAnswer("h1"), ...Array.from({ length: 20 }, () => answer)];
  await handler({ source: "a.png" });
  uploads = 0;
  const results = await Promise.all(Array.from({ length: 4 }, () => handler({ source: "a.png" })));
  expect(results.every((r) => !r.isError)).toBe(true);
  expect(uploads).toBe(1);
  // The other three placed the refreshed hash.
  expect(calls.filter((c) => c.params.imageHash === "h2")).toHaveLength(3);
});

test("a refresh that brings back the same hash: 4 stale placements, 1 upload, no stall", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  // Figma lost h1, and the re-upload of the same bytes gives h1 again.
  let uploaded = false;
  let uploads = 0;
  const answer = async (params: Record<string, unknown>) => {
    if (params.imageBase64 !== undefined) {
      uploads += 1;
      await new Promise((resolve) => setTimeout(resolve, 40));
      uploaded = true;
      return { type: "create_image", requestId: "r", data: { nodeId: "1:3", imageHash: "h1" } };
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
    return uploaded
      ? { type: "create_image", requestId: "r", data: { nodeId: "1:4", imageHash: "h1" } }
      : missing();
  };
  answers = [okAnswer("h1"), ...Array.from({ length: 40 }, () => answer)];
  await handler({ source: "a.png" });
  uploads = 0;
  const results = await Promise.all(Array.from({ length: 4 }, () => handler({ source: "a.png" })));
  expect(results.every((r) => !r.isError)).toBe(true);
  expect(uploads).toBe(1);
}, 2_000);

test("simultaneous placements wait for a failed upload, then one of them uploads", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  const failFirst = async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    return { type: "create_image", requestId: "r", error: "Parent 9:9 not found" };
  };
  const slowOk = async (params: Record<string, unknown>) => {
    if (params.imageBase64 !== undefined) await new Promise((r) => setTimeout(r, 30));
    return { type: "create_image", requestId: "r", data: { nodeId: "1:2", imageHash: "h1" } };
  };
  answers = [failFirst, slowOk, slowOk, slowOk];
  const results = await Promise.all(Array.from({ length: 4 }, () => handler({ source: "a.png" })));
  expect(results.filter((r) => r.isError)).toHaveLength(1);
  expect(calls.filter((c) => c.params.imageBase64 !== undefined)).toHaveLength(2);
  expect(calls.filter((c) => c.params.imageHash === "h1")).toHaveLength(2);
});

describe("the call history", () => {
  test("a conflicting-arguments refusal is recorded once, as a validation failure", async () => {
    const result = await handler({ source: "a.png", targetNodeId: "1:2", x: 4 });
    expect(result.isError).toBe(true);
    expect(recorded).toEqual([
      { tool: "create_image", error: result.content[0].text, how: { errorKind: "validation" } },
    ]);
  });

  test("a missing source file is recorded once, though nothing reached Figma", async () => {
    const result = await handler({ source: "missing.png" });
    expect(result.isError).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ tool: "create_image", how: { errorKind: "validation" } });
    expect(calls).toHaveLength(0);
  });

  test("a version refusal is recorded once", async () => {
    files = [{ fileKey: "relay-a", fileName: "A", pluginVersion: "0.14.0" }];
    await writeFile(path.join(root, "a.png"), "pixels");
    await handler({ source: "a.png", targetNodeId: "1:9" });
    expect(recorded).toHaveLength(1);
  });

  test("an upload is left to the bridge's own record", async () => {
    await writeFile(path.join(root, "a.png"), "pixels");
    answers = [okAnswer("h1")];
    await handler({ source: "a.png" });
    expect(calls[0].record).toBeUndefined();
    expect(recorded).toEqual([]);
  });

  test("a hash placement is one recorded call, its send unrecorded", async () => {
    await writeFile(path.join(root, "a.png"), "pixels");
    answers = [okAnswer("h1"), okAnswer("h1")];
    await handler({ source: "a.png" });
    await handler({ source: "a.png" });
    expect(calls[1].record).toBe(false);
    expect(recorded).toEqual([{ tool: "create_image" }]);
  });

  test("an image-missing resend counts once: the hash try is unrecorded, the bytes send is", async () => {
    await writeFile(path.join(root, "a.png"), "pixels");
    answers = [okAnswer("h1"), missing, okAnswer("h2")];
    await handler({ source: "a.png" });
    await handler({ source: "a.png" });
    expect(calls.map((c) => c.record)).toEqual([undefined, false, undefined]);
    expect(recorded).toEqual([]);
  });

  test("a hash placement that times out is recorded once with the relay's kind", async () => {
    await writeFile(path.join(root, "a.png"), "pixels");
    answers = [okAnswer("h1"), throwing("Request timed out (3 minutes).", "timeout")];
    await handler({ source: "a.png" });
    await handler({ source: "a.png" });
    expect(recorded).toHaveLength(1);
    expect(recorded[0].how).toEqual({ errorKind: "timeout" });
  });

  test("a plugin error on the hash path is recorded once as the plugin's", async () => {
    await writeFile(path.join(root, "a.png"), "pixels");
    answers = [okAnswer("h1"), failing("Node 1:9 not found")];
    await handler({ source: "a.png" });
    await handler({ source: "a.png", targetNodeId: "1:9" });
    expect(recorded).toHaveLength(1);
    expect(recorded[0].how).toBeUndefined();
  });
});

describe("the checked file is the file that gets the call", () => {
  test("targetNodeId with a file's name (not its key) is refused, listing the connected files", async () => {
    files = [
      { fileKey: "relay-a", fileName: "Alpha", pluginVersion: VERSION },
      { fileKey: "relay-b", fileName: "Beta", pluginVersion: "0.14.0" },
    ];
    await writeFile(path.join(root, "a.png"), "pixels");
    const result = await handler({ source: "a.png", targetNodeId: "1:9", fileKey: "alpha" });
    expect(result.isError).toBe(true);
    const text = result.content[0].text as string;
    expect(text).toContain("Nothing was sent");
    expect(text).toContain("Alpha (relay-a)");
    expect(text).toContain("Beta (relay-b)");
    expect(calls).toHaveLength(0);
  });

  test("a mistyped key is never rewritten to the only open file", async () => {
    files = [{ fileKey: "relay-a", fileName: "Alpha", pluginVersion: VERSION }];
    await writeFile(path.join(root, "a.png"), "pixels");
    const result = await handler({ source: "a.png", targetNodeId: "1:9", fileKey: "Alhpa" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('"Alhpa"');
    expect(result.content[0].text).toContain("Alpha (relay-a)");
    expect(calls).toHaveLength(0);
    const script = await handlers.get("run_script")!({
      code: "return 1;",
      use: ["slug"],
      fileKey: "Alhpa",
    });
    expect(script.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("the exact key is sent as it was given", async () => {
    files = [{ fileKey: "relay-a", fileName: "Alpha", pluginVersion: VERSION }];
    await writeFile(path.join(root, "a.png"), "pixels");
    answers = [targetAnswer("h1", "1:9")];
    await handler({ source: "a.png", targetNodeId: "1:9", fileKey: "relay-a" });
    expect(calls[0].fileKey).toBe("relay-a");
  });

  test("an omitted key binds to the one connected file", async () => {
    await writeFile(path.join(root, "a.png"), "pixels");
    answers = [okAnswer("h1"), () => ({ type: "run_script", requestId: "r", data: {} })];
    await handler({ source: "a.png" });
    await handlers.get("run_script")!({ code: "return 1;", use: ["slug"] });
    expect(calls.map((c) => c.fileKey)).toEqual(["relay-a", "relay-a"]);
  });

  test("a plain create_image with a name still goes to the relay's own routing, without a hash", async () => {
    files = [{ fileKey: "relay-a", fileName: "Alpha", pluginVersion: VERSION }];
    await writeFile(path.join(root, "a.png"), "pixels");
    answers = [okAnswer("h1"), okAnswer("h1")];
    await handler({ source: "a.png" });
    await handler({ source: "a.png", fileKey: "Alpha" });
    expect(calls[1].fileKey).toBe("Alpha");
    expect(calls[1].params.imageHash).toBeUndefined();
    expect(typeof calls[1].params.imageBase64).toBe("string");
  });
});

describe("a guarded call whose target file is unknown is refused, not sent", () => {
  test("targetNodeId with no file connected", async () => {
    files = [];
    await writeFile(path.join(root, "a.png"), "pixels");
    const result = await handler({ source: "a.png", targetNodeId: "1:9" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Nothing was sent");
    expect(result.content[0].text).toContain("list_files");
    expect(calls).toHaveLength(0);
  });

  test("use with two files and no fileKey", async () => {
    files = [
      { fileKey: "relay-a", fileName: "Alpha", pluginVersion: VERSION },
      { fileKey: "relay-b", fileName: "Beta", pluginVersion: VERSION },
    ];
    const result = await handlers.get("run_script")!({ code: "return 1;", use: ["slug"] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("fileKey");
    expect(calls).toHaveLength(0);
  });

  test("a fileKey that matches no connected file", async () => {
    await writeFile(path.join(root, "a.png"), "pixels");
    files = [
      { fileKey: "relay-a", fileName: "Alpha", pluginVersion: VERSION },
      { fileKey: "relay-b", fileName: "Beta", pluginVersion: VERSION },
    ];
    const result = await handler({ source: "a.png", targetNodeId: "1:9", fileKey: "Gamma" });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("a plain create_image with no known file still goes to the relay's own routing", async () => {
    files = [];
    await writeFile(path.join(root, "a.png"), "pixels");
    answers = [okAnswer("h1")];
    await handler({ source: "a.png" });
    expect(calls).toHaveLength(1);
    expect(typeof calls[0].params.imageBase64).toBe("string");
  });
});

describe("run_script use", () => {
  test("a plugin older than 0.15.0 is refused before the script is sent", async () => {
    files = [{ fileKey: "relay-a", fileName: "A", pluginVersion: "0.14.0" }];
    const result = await handlers.get("run_script")!({ code: "return 1;", use: ["slug"] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("load script helpers");
    expect(result.content[0].text).toContain("Nothing was sent");
    expect(calls).toHaveLength(0);
    expect(recorded).toHaveLength(1);
  });

  test("a leader older than 0.15.0 (which would drop use) is refused before the script is sent", async () => {
    leaderVersion = "0.14.0";
    const result = await handlers.get("run_script")!({ code: "return 1;", use: ["slug"] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("leader relay session");
    expect(calls).toHaveLength(0);
  });

  test("a script without use goes to any plugin", async () => {
    leaderVersion = "0.14.0";
    files = [{ fileKey: "relay-a", fileName: "A", pluginVersion: "0.14.0" }];
    answers = [() => ({ type: "run_script", requestId: "r", data: { value: 1 } })];
    const result = await handlers.get("run_script")!({ code: "return 1;" });
    expect(result.isError).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  test("a current plugin and leader get use", async () => {
    answers = [() => ({ type: "run_script", requestId: "r", data: { value: 1 } })];
    await handlers.get("run_script")!({ code: "return 1;", use: ["slug"] });
    expect(calls[0].params.use).toEqual(["slug"]);
  });
});

test("a hash cached for a closed file is not sent to the file that replaced it", async () => {
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [okAnswer("h1"), okAnswer("h2")];
  await handler({ source: "a.png" });
  files = [{ fileKey: "relay-b", fileName: "B", pluginVersion: VERSION }];
  await handler({ source: "a.png" });
  expect(calls[1].params.imageHash).toBeUndefined();
  expect(typeof calls[1].params.imageBase64).toBe("string");
});

test("a hash goes only to the exact key that made it; a name sends bytes", async () => {
  files = [
    { fileKey: "relay-a", fileName: "Alpha", pluginVersion: VERSION },
    { fileKey: "relay-b", fileName: "Beta", pluginVersion: VERSION },
  ];
  await writeFile(path.join(root, "a.png"), "pixels");
  answers = [okAnswer("h1"), okAnswer("h1"), okAnswer("h1")];
  await handler({ source: "a.png", fileKey: "relay-a" });
  await handler({ source: "a.png", fileKey: "alpha" });
  expect(calls[1].params.imageHash).toBeUndefined();
  const again = data(await handler({ source: "a.png", fileKey: "relay-a" }));
  expect(again.reused).toBe(true);
  expect(calls[2].params.imageHash).toBe("h1");
});

test("with several files and no fileKey nothing is cached", async () => {
  files = [
    { fileKey: "relay-a", fileName: "Alpha", pluginVersion: VERSION },
    { fileKey: "relay-b", fileName: "Beta", pluginVersion: VERSION },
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
