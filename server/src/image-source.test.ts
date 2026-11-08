import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  MAX_IMAGE_INPUT_BYTES,
  buildProcessOp,
  loadImageSource,
  readProcessResult,
} from "./image-source.js";

const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const png = (w: number, h: number) =>
  new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...be32(13),
    0x49,
    0x48,
    0x44,
    0x52,
    ...be32(w),
    ...be32(h),
    8,
    6,
    0,
    0,
    0,
  ]);

let root: string;
let outside: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "img-src-"));
  outside = await mkdtemp(path.join(os.tmpdir(), "img-out-"));
  await writeFile(path.join(root, "a.png"), png(40, 30));
  await writeFile(path.join(outside, "b.png"), png(40, 30));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

const deps = () => ({
  cwd: root,
  fetchImage: async () => png(10, 10),
  readFile: (p: string) => readFile(p),
});

describe("loadImageSource", () => {
  test("exactly one source is required", async () => {
    await expect(loadImageSource({}, deps())).rejects.toThrow(/exactly one/);
    await expect(
      loadImageSource({ path: "a.png", url: "https://x/y.png" }, deps())
    ).rejects.toThrow(/exactly one/);
  });

  test("reads a file inside the workspace", async () => {
    const image = await loadImageSource({ path: "a.png" }, deps());
    expect(image).toMatchObject({ width: 40, height: 30, format: "png" });
  });

  test("path outside the workspace is refused", async () => {
    await expect(loadImageSource({ path: path.join(outside, "b.png") }, deps())).rejects.toThrow(
      /outside the MCP server working directory/
    );
  });

  test("a missing file says to check the path", async () => {
    await expect(loadImageSource({ path: "nope.png" }, deps())).rejects.toThrow(/not found/);
  });

  test("a URL goes through the injected fetch", async () => {
    const image = await loadImageSource({ url: "https://example.com/a.png" }, deps());
    expect(image.width).toBe(10);
  });

  test("base64 decodes, with or without a data URI prefix", async () => {
    const b64 = Buffer.from(png(7, 9)).toString("base64");
    expect(await loadImageSource({ base64: b64 }, deps())).toMatchObject({ width: 7, height: 9 });
    expect(await loadImageSource({ base64: `data:image/png;base64,${b64}` }, deps())).toMatchObject(
      { width: 7, height: 9 }
    );
  });

  test("over 64 MB is refused with both numbers", async () => {
    const big = new Uint8Array(MAX_IMAGE_INPUT_BYTES + 1024 * 1024);
    const error = await loadImageSource(
      { url: "https://x/y.png" },
      {
        ...deps(),
        fetchImage: async () => big,
      }
    ).catch((e: Error) => e);
    expect((error as Error).message).toContain("65.0 MB");
    expect((error as Error).message).toContain("64 MB");
  });

  test("a 12,000×10,000 PNG header (120 million pixels) is refused before it is sent", async () => {
    const b64 = Buffer.from(png(12_000, 10_000)).toString("base64");
    await expect(loadImageSource({ base64: b64 }, deps())).rejects.toThrow(
      "This image is 12000×10000 px (120 million pixels). process_image handles up to 32,767 px on a side and 100 million pixels."
    );
  });

  test("a 40,000 px wide header is refused", async () => {
    const b64 = Buffer.from(png(40_000, 100)).toString("base64");
    await expect(loadImageSource({ base64: b64 }, deps())).rejects.toThrow(/40000×100 px/);
  });

  test("a 30,000×3,000 header is accepted", async () => {
    const b64 = Buffer.from(png(30_000, 3_000)).toString("base64");
    expect(await loadImageSource({ base64: b64 }, deps())).toMatchObject({
      width: 30_000,
      height: 3_000,
    });
  });

  test("an unreadable header names the formats it reads", async () => {
    const b64 = Buffer.from("not an image at all").toString("base64");
    await expect(loadImageSource({ base64: b64 }, deps())).rejects.toThrow(
      /PNG, JPEG, WebP and GIF/
    );
  });
});

describe("buildProcessOp", () => {
  test("drops unset fields and takes the format from the output extension", () => {
    expect(buildProcessOp({ maxSidePx: 800, output: { path: "out/a.jpg" } })).toEqual({
      maxSidePx: 800,
      format: "jpeg",
    });
  });
  test("an explicit format wins when it agrees, and a conflict is refused", () => {
    expect(buildProcessOp({ format: "webp", output: { path: "a.webp" } }).format).toBe("webp");
    expect(() => buildProcessOp({ format: "png", output: { path: "a.jpg" } })).toThrow(/conflicts/);
  });
  test("an unknown extension needs a format, and info cannot be saved", () => {
    expect(() => buildProcessOp({ width: 10, output: { path: "a.bin" } })).toThrow(/pass format/);
    expect(buildProcessOp({ format: "png", output: { path: "a.bin" } })).toEqual({ format: "png" });
    expect(() => buildProcessOp({ info: true, output: { path: "a.png" } })).toThrow(
      /info only reports the size/
    );
  });
  test("output alone always converts to the extension's format", () => {
    expect(buildProcessOp({ output: { path: "a.png" } })).toEqual({ format: "png" });
  });
});

describe("readProcessResult", () => {
  const facts = { width: 1, height: 1, format: "png" };
  test("an info result has no image", () => {
    const r = readProcessResult({ ...facts, bytes: 10, original: { ...facts, bytes: 10 } }, true);
    expect(r.base64).toBeUndefined();
  });
  test("an inline image over 5 MB is refused, a saved one is not", () => {
    const data = {
      ...facts,
      bytes: 6 * 1024 * 1024,
      base64: "AAAA",
      original: { ...facts, bytes: 1 },
    };
    expect(() => readProcessResult(data, true)).toThrow(
      "Result is 6.0 MB. Pass output.path to save it as a file instead."
    );
    expect(readProcessResult(data, false).base64).toBe("AAAA");
  });
  test("a result over 64 MB is refused", () => {
    const data = {
      ...facts,
      bytes: 70 * 1024 * 1024,
      base64: "AAAA",
      original: { ...facts, bytes: 1 },
    };
    expect(() => readProcessResult(data, false)).toThrow(/over the 64 MB limit/);
  });
  test("the mime type follows the format", () => {
    const data = {
      ...facts,
      format: "webp",
      bytes: 4,
      base64: "AAAA",
      original: { ...facts, bytes: 1 },
    };
    expect(readProcessResult(data, true).mimeType).toBe("image/webp");
  });
});
