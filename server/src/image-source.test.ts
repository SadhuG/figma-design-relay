import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ImageAddressRefusal } from "./image-fetch.js";
import {
  MAX_IMAGE_INPUT_BYTES,
  buildProcessOp,
  loadImageSource,
  checkProcessResult,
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
      "This image is 12000×10000 px (120 million pixels). process_image handles up to 32,767 px on a side and 40 million pixels."
    );
  });

  test("an over-limit pixel count never reads as exactly 40 million, and says what to do", async () => {
    const b64 = Buffer.from(png(8_001, 5_000)).toString("base64");
    await expect(loadImageSource({ base64: b64 }, deps())).rejects.toThrow(
      "This image is 8001×5000 px (40.1 million pixels). process_image handles up to 32,767 px on a side and 40 million pixels. Shrink it in an image editor first, or pass a smaller source."
    );
  });

  test("a URL download error keeps its message and adds the path fallback", async () => {
    const error = await loadImageSource(
      { url: "https://x/y.png" },
      {
        ...deps(),
        fetchImage: async () => {
          throw new Error("Download failed: HTTP 403");
        },
      }
    ).catch((e: Error) => e);
    expect((error as Error).message).toBe(
      "Download failed: HTTP 403. Download it into the working directory and pass source.path instead (up to 64 MB)."
    );
  });

  test("an address-safety refusal never suggests downloading the image yourself", async () => {
    for (const message of [
      "Image URL resolves to a blocked internal address",
      "Image URL must use http or https",
      "Image URL must include a hostname",
    ]) {
      const error = await loadImageSource(
        { url: "https://x/y.png" },
        {
          ...deps(),
          fetchImage: async () => {
            throw new ImageAddressRefusal(message);
          },
        }
      ).catch((e: Error) => e);
      const text = (error as Error).message;
      expect(text).toContain(message);
      expect(text).not.toContain("Download it");
      expect(text).not.toContain("source.path");
      expect(text).toContain("Use a public image URL");
    }
  });

  test("a 404 and an oversize download keep the path fallback", async () => {
    for (const message of [
      "Failed to fetch image: 404 Not Found",
      "Image exceeds 33554432 bytes",
    ]) {
      const error = await loadImageSource(
        { url: "https://x/y.png" },
        {
          ...deps(),
          fetchImage: async () => {
            throw new Error(message);
          },
        }
      ).catch((e: Error) => e);
      expect((error as Error).message).toContain("Download it into the working directory");
    }
  });

  test("a folder as source.path says to pass a file", async () => {
    await mkdir(path.join(root, "folder"));
    await expect(loadImageSource({ path: "folder" }, deps())).rejects.toThrow(
      /not a regular file.*pass an image file/i
    );
  });

  test("a file over 64 MB is refused from its size, before it is read", async () => {
    // A sparse file of cap + 1 bytes: stat sees the size, and nothing writes 64 MB.
    const handle = await open(path.join(root, "big.bin"), "w");
    try {
      await handle.truncate(MAX_IMAGE_INPUT_BYTES + 1);
    } finally {
      await handle.close();
    }
    let read = false;
    const error = await loadImageSource(
      { path: "big.bin" },
      {
        ...deps(),
        readFile: async () => {
          read = true;
          return new Uint8Array();
        },
      }
    ).catch((e: Error) => e);
    expect((error as Error).message).toContain("64 MB");
    expect(read).toBe(false);
  });

  test("a base64 string over the cap is refused from its length, without decoding", async () => {
    // Spaces are skipped by base64 decoding, so this decodes to 0 bytes. Only the length
    // estimate is over the cap: if the refusal came after decoding, the error would be the
    // unreadable-header one instead.
    const padded = " ".repeat(Math.ceil(((MAX_IMAGE_INPUT_BYTES + 1) * 4) / 3) + 4);
    expect(Buffer.from(padded, "base64").length).toBe(0);
    const error = await loadImageSource({ base64: padded }, deps()).catch((e: Error) => e);
    expect((error as Error).message).toContain("over the 64 MB limit");
    expect((error as Error).message).not.toContain("Could not read");
  });

  test("a 40,000 px wide header is refused", async () => {
    const b64 = Buffer.from(png(40_000, 100)).toString("base64");
    await expect(loadImageSource({ base64: b64 }, deps())).rejects.toThrow(/40000×100 px/);
  });

  test("a 30,000×1,300 header is accepted", async () => {
    const b64 = Buffer.from(png(30_000, 1_300)).toString("base64");
    expect(await loadImageSource({ base64: b64 }, deps())).toMatchObject({
      width: 30_000,
      height: 1_300,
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

describe("checkProcessResult", () => {
  const facts = { width: 1, height: 1, format: "png" };
  test("an inline image over 5 MB of base64 is refused, a saved one is not", () => {
    const summary = { ...facts, bytes: 4_718_592 };
    expect(() => checkProcessResult(summary, true)).toThrow(
      "Result is 6.0 MB once encoded for the reply. Pass output.path to save it as a file instead."
    );
    expect(checkProcessResult(summary, false).mimeType).toBe("image/png");
  });
  test("just over the inline cap rounds up, so it never reads as 5.0 MB", () => {
    // 3,932,161 bytes encode to 5,242,884 base64 characters: 4 over 5 MiB.
    const summary = { ...facts, bytes: 3_932_161 };
    expect(() => checkProcessResult(summary, true)).toThrow(
      "Result is 5.1 MB once encoded for the reply. Pass output.path to save it as a file instead."
    );
    // Exactly 5 MiB of base64 is allowed.
    expect(checkProcessResult({ ...facts, bytes: 3_932_160 }, true).mimeType).toBe("image/png");
  });
  test("an inline image over 8,000 px on a side is refused with the next step", () => {
    const summary = { width: 8001, height: 100, format: "png", bytes: 10 };
    expect(() => checkProcessResult(summary, true)).toThrow(
      "Result is 8001×100 px; inline images are limited to 8,000 px on a side. Pass output.path to save it as a file, or a smaller maxSidePx."
    );
    expect(checkProcessResult(summary, false).mimeType).toBe("image/png");
  });
  test("a result over 64 MB is refused", () => {
    expect(() => checkProcessResult({ ...facts, bytes: 70 * 1024 * 1024 }, false)).toThrow(
      /over the 64 MB limit/
    );
  });
  test("the mime type follows the format", () => {
    expect(checkProcessResult({ ...facts, format: "webp", bytes: 4 }, true).mimeType).toBe(
      "image/webp"
    );
  });
});
