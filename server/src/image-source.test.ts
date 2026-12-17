import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, open, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ImageAddressRefusal } from "./image-fetch.js";
import type { SvgFileHandle, SvgFs } from "./svg.js";
import {
  MAX_IMAGE_INPUT_BYTES,
  buildProcessOp,
  loadImageSource,
  checkProcessResult,
  IMAGE_HEADER_BYTES,
  compactBase64,
  loadImageHeader,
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
});

/** The real filesystem, counting opens and reads, and the largest buffer a read was given. */
const countingFs = (over: Partial<SvgFs> = {}) => {
  const seen = { opens: [] as string[], buffer: 0, reads: 0 };
  const fs: SvgFs = {
    realpath: (p) => realpath(p),
    stat: (p) => stat(p),
    open: async (p) => {
      seen.opens.push(p);
      const handle = await open(p, "r");
      return {
        stat: () => handle.stat(),
        read: async (buffer, offset, length, position) => {
          seen.reads += 1;
          seen.buffer = Math.max(seen.buffer, buffer.length);
          return handle.read(buffer, offset, length, position);
        },
        close: () => handle.close(),
      } satisfies SvgFileHandle;
    },
    ...over,
  };
  return { fs, seen };
};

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

  test("opens the file once and reads only through that descriptor, never past its size + 1", async () => {
    const { fs, seen } = countingFs();
    const image = await loadImageSource({ path: "a.png" }, { ...deps(), fs });
    expect(image.bytes).toEqual(png(40, 30));
    expect(seen.opens).toHaveLength(1);
    // The read buffer is the bound: the size the descriptor reported, plus one byte.
    expect(seen.buffer).toBe(png(40, 30).length + 1);
  });

  test("a file swapped for another after it was opened is refused before any read", async () => {
    const other = await stat(path.join(outside, "b.png"));
    let opened = false;
    // The descriptor the loader gets is the counted one, so a read through it would show.
    const counted = countingFs();
    const { fs } = countingFs({
      open: async (p) => {
        opened = true;
        return counted.fs.open(p);
      },
    });
    const seen = counted.seen;
    // After the open, the path names a different file (another inode).
    fs.stat = async (p) => (opened ? other : stat(p));
    await expect(loadImageSource({ path: "a.png" }, { ...deps(), fs })).rejects.toThrow(
      /changed while it was being opened/
    );
    expect(seen.reads).toBe(0);
  });

  test("a path that names another file, or a changed one, once the read is done is refused", async () => {
    const real = await stat(path.join(root, "a.png"));
    const other = await stat(path.join(outside, "b.png"));
    const touched = Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
      mtimeMs: real.mtimeMs + 1000,
    });
    for (const after of [other, touched]) {
      const { fs, seen } = countingFs();
      const plain = fs.stat;
      fs.stat = async (p) => (seen.reads > 0 ? after : plain(p));
      await expect(loadImageSource({ path: "a.png" }, { ...deps(), fs })).rejects.toThrow(
        /changed while it was being read/
      );
      expect(seen.reads).toBeGreaterThan(0);
    }
  });

  test("a file that grows while it is read is refused, and the read stays bounded", async () => {
    const size = png(40, 30).length;
    let asked = 0;
    const fs: SvgFs = {
      ...countingFs().fs,
      open: async (p) => {
        const real = await countingFs().fs.open(p);
        return {
          stat: () => real.stat(),
          // Every read returns all it was asked for: the file keeps growing.
          read: async (_buffer, _offset, length) => {
            asked += length;
            return { bytesRead: length };
          },
          close: () => real.close(),
        };
      },
    };
    await expect(loadImageSource({ path: "a.png" }, { ...deps(), fs })).rejects.toThrow(
      /changed while it was being read/
    );
    expect(asked).toBe(size + 1);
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
    const { fs, seen } = countingFs();
    const error = await loadImageSource({ path: "big.bin" }, { ...deps(), fs }).catch(
      (e: Error) => e
    );
    expect((error as Error).message).toContain("64 MB");
    expect(seen.reads).toBe(0);
  });

  test("an opened file over 64 MB is refused from the descriptor's size, before it is read", async () => {
    const real = await stat(path.join(root, "a.png"));
    const huge = Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
      size: MAX_IMAGE_INPUT_BYTES + 1,
    });
    let reads = 0;
    const fs: SvgFs = {
      ...countingFs().fs,
      open: async (p) => {
        const handle = await countingFs().fs.open(p);
        return {
          stat: async () => huge,
          read: async (...args) => {
            reads += 1;
            return handle.read(...args);
          },
          close: () => handle.close(),
        };
      },
    };
    const error = await loadImageSource({ path: "a.png" }, { ...deps(), fs }).catch(
      (e: Error) => e
    );
    expect((error as Error).message).toContain("over the 64 MB limit");
    expect(reads).toBe(0);
  });

  // The count follows the decoder: spaces and line breaks carry no data, so a string of them is
  // not "over the cap" (it decodes to nothing), while real data over the cap is refused.
  test("a base64 string over the cap is refused, counting only what decodes", async () => {
    const spaces = " ".repeat(Math.ceil(((MAX_IMAGE_INPUT_BYTES + 1) * 4) / 3) + 4);
    const blank = await loadImageSource({ base64: spaces }, deps()).catch((e: Error) => e);
    expect((blank as Error).message).toContain("Could not read");
    const data = "A".repeat(Math.ceil(((MAX_IMAGE_INPUT_BYTES + 1) * 4) / 3) + 4);
    const over = await loadImageSource({ base64: data }, deps()).catch((e: Error) => e);
    expect((over as Error).message).toContain("over the 64 MB limit");
  });

  // 64 MiB is not a multiple of 3, so its base64 ends in "==": the padding is not data.
  test("base64 of exactly 64 MiB passes the size check, and one byte more does not", async () => {
    const exact = "A".repeat(Math.floor(MAX_IMAGE_INPUT_BYTES / 3) * 4 + 2) + "==";
    expect(Buffer.from(exact, "base64").length).toBe(MAX_IMAGE_INPUT_BYTES);
    // All zero bytes: past the size check, the header cannot be read.
    const passed = await loadImageSource({ base64: exact }, deps()).catch((e: Error) => e);
    expect((passed as Error).message).toContain("Could not read");

    const over = "A".repeat(Math.floor(MAX_IMAGE_INPUT_BYTES / 3) * 4 + 3) + "=";
    expect(Buffer.from(over, "base64").length).toBe(MAX_IMAGE_INPUT_BYTES + 1);
    const refused = await loadImageSource({ base64: over }, deps()).catch((e: Error) => e);
    expect((refused as Error).message).toContain("over the 64 MB limit");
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

// Measuring needs only the header, so it reads a bounded window: a large file is never held.
describe("loadImageHeader", () => {
  const bigPng = () => {
    const bytes = new Uint8Array(5 * 1024 * 1024);
    bytes.set(png(4000, 3000));
    return bytes;
  };

  test("reads a large file's size from its first bytes only", async () => {
    await writeFile(path.join(root, "big.png"), bigPng());
    const { fs, seen } = countingFs();
    const head = await loadImageHeader({ path: "big.png" }, { ...deps(), fs });
    expect(head).toEqual({ width: 4000, height: 3000, format: "png", bytes: 5 * 1024 * 1024 });
    expect(seen.opens).toHaveLength(1);
    expect(seen.buffer).toBeLessThanOrEqual(IMAGE_HEADER_BYTES);
  });

  test("base64 decodes only the header's window, and still reports the whole size", async () => {
    const b64 = Buffer.from(bigPng()).toString("base64");
    const head = await loadImageHeader({ base64: `data:image/png;base64,${b64}` }, deps());
    expect(head).toEqual({ width: 4000, height: 3000, format: "png", bytes: 5 * 1024 * 1024 });
  });

  test("a size not in the window, or a URL, gives null so the caller reads it whole", async () => {
    // A JPEG whose frame header sits past the window, behind one long APP1 segment run.
    const jpeg = new Uint8Array(IMAGE_HEADER_BYTES + 4096);
    jpeg.set([0xff, 0xd8]);
    for (let at = 2; at + 65_539 < jpeg.length; at += 65_537) {
      jpeg.set([0xff, 0xe1, 0xff, 0xff], at);
    }
    await writeFile(path.join(root, "late.jpg"), jpeg);
    expect(await loadImageHeader({ path: "late.jpg" }, deps())).toBeNull();
    expect(await loadImageHeader({ url: "https://example.com/a.png" }, deps())).toBeNull();
  });

  test("a header over the decode limit is refused, as a full read would be", async () => {
    const b64 = Buffer.from(png(40_000, 100)).toString("base64");
    await expect(loadImageHeader({ base64: b64 }, deps())).rejects.toThrow(/40000×100 px/);
  });
});

// Line-wrapped base64 (76 columns, as many encoders write it) decodes to the same bytes: the
// line breaks and padding are not data.
test("loadImageHeader counts wrapped base64 as the decoder does", async () => {
  const bytes = new Uint8Array(68);
  bytes.set(png(12, 8));
  const wrapped = (
    Buffer.from(bytes)
      .toString("base64")
      .match(/.{1,76}/g) ?? []
  ).join("\r\n");
  expect(wrapped).toContain("\r\n");
  expect(Buffer.from(wrapped, "base64").length).toBe(68);
  const head = await loadImageHeader({ base64: ` ${wrapped}\n` }, deps());
  expect(head).toEqual({ width: 12, height: 8, format: "png", bytes: 68 });
});

// The header window is the same decoded bytes however the base64 is wrapped: line breaks take
// encoded characters but carry no data.
test("a wrapped JPEG whose frame header is near the window's end is still measured from it", async () => {
  const sof = 259_010;
  const jpeg = new Uint8Array(sof + 32);
  jpeg.set([0xff, 0xd8]);
  // APP1 segments up to the frame header: three full ones, then one that ends at `sof`.
  let at = 2;
  for (const total of [65_537, 65_537, 65_537, sof - 2 - 3 * 65_537]) {
    jpeg.set([0xff, 0xe1, ((total - 2) >> 8) & 0xff, (total - 2) & 0xff], at);
    at += total;
  }
  expect(at).toBe(sof);
  // SOF0: length 17, precision 8, height 480, width 640.
  jpeg.set([0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80], sof);
  const oneLine = Buffer.from(jpeg).toString("base64");
  const wrapped = (oneLine.match(/.{1,76}/g) ?? []).join("\r\n");
  const want = { width: 640, height: 480, format: "jpeg", bytes: jpeg.length };
  expect(await loadImageHeader({ base64: oneLine }, deps())).toEqual(want);
  expect(await loadImageHeader({ base64: wrapped }, deps())).toEqual(want);
});

// Node's decoder reads only the low 8 bits of each character, so "A" + 256 decodes as "A" while
// the size count skips it: a source with such characters could pass the 64 MB check unmeasured.
// Base64 is ASCII, so anything else is refused before it is counted or decoded.
test("a base64 source with a non-ASCII character is refused, on both paths", async () => {
  const b64 = Buffer.from(png(12, 8)).toString("base64");
  const shifted = String.fromCharCode(b64.charCodeAt(0) + 256) + b64.slice(1);
  expect(Buffer.from(shifted, "base64")).toEqual(Buffer.from(b64, "base64"));
  for (const load of [loadImageHeader, loadImageSource]) {
    await expect(load({ base64: shifted }, deps())).rejects.toThrow(
      /source\.base64 has a character that is not base64 \(at position 0\)/
    );
  }
});

test("plain, wrapped, padded and base64url sources are still read on both paths", async () => {
  const bytes = new Uint8Array(70);
  bytes.set(png(12, 8));
  bytes.set([0xfb, 0xff, 0xfe], 40); // encodes to "+" and "/" in base64, "-" and "_" in base64url
  const plain = Buffer.from(bytes).toString("base64");
  const url = Buffer.from(bytes).toString("base64url");
  expect(plain).toMatch(/[+/]/);
  expect(url).toMatch(/[-_]/);
  const wrapped = (plain.match(/.{1,76}/g) ?? []).join("\r\n");
  for (const source of [plain, url, ` ${wrapped}\n`, `data:image/png;base64,${plain}`]) {
    expect(await loadImageHeader({ base64: source }, deps())).toMatchObject({
      width: 12,
      height: 8,
      bytes: 70,
    });
    expect(await loadImageSource({ base64: source }, deps())).toMatchObject({
      width: 12,
      height: 8,
    });
  }
});

// Whitespace between every data character ("Q U J D") must not cost one stored piece per
// character: the data is copied into one buffer of exactly its size.
describe("compactBase64", () => {
  test("keeps only data characters, base64url included, and stops at padding", () => {
    expect(compactBase64("Q U\r\nJ\tD")).toBe("QUJD");
    expect(compactBase64("ab-_cd")).toBe("ab-_cd");
    expect(compactBase64("QUJD\nRA==")).toBe("QUJDRA");
    expect(compactBase64("QUJD RA== ignored")).toBe("QUJDRA");
    expect(compactBase64("  ")).toBe("");
  });

  test("a header window stops after the data for that many bytes", () => {
    expect(compactBase64("Q U J D R E V G", 3)).toBe("QUJD");
    expect(compactBase64("Q U J D R E V G", 5)).toBe("QUJD");
    expect(compactBase64("Q U J D R E V G", 6)).toBe("QUJDREVG");
  });

  // Whole base64 groups decode 3 bytes per 4 characters: rounding the window up to a group
  // decoded 262,146 bytes, two past the documented 262,144.
  test("the header window decodes to at most IMAGE_HEADER_BYTES", () => {
    const big = Buffer.alloc(IMAGE_HEADER_BYTES + 4096, 9).toString("base64");
    const decoded = Buffer.from(compactBase64(big, IMAGE_HEADER_BYTES), "base64").length;
    expect(decoded).toBeLessThanOrEqual(IMAGE_HEADER_BYTES);
    expect(decoded).toBeGreaterThanOrEqual(IMAGE_HEADER_BYTES - 2);
  });

  test("an already compact string comes back as it is", () => {
    const plain = "QUJDREVG";
    expect(compactBase64(plain)).toBe(plain);
  });

  test("a large source with whitespace between every character compacts correctly", () => {
    const data = Buffer.alloc(3 * 1024 * 1024, 7).toString("base64");
    const spaced = data.split("").join(" ");
    const out = compactBase64(spaced);
    expect(out.length).toBe(data.length);
    expect(out).toBe(data);
  });
});

// Node sizes a base64 decode's buffer from the encoded length, whitespace included: a small
// image behind 4 MiB of spaces allocated about 3 MiB (the header read before taking a place,
// the full load past its 64 MB cap). The decoder only ever sees the compacted data.
test("the decoder gets only base64 data, never the whitespace around it, on both paths", async () => {
  const bytes = new Uint8Array(68);
  bytes.set(png(12, 8));
  const data = Buffer.from(bytes).toString("base64");
  const padded = " ".repeat(4 * 1024 * 1024) + data;
  const spy = spyOn(Buffer, "from");
  try {
    const head = await loadImageHeader({ base64: padded }, deps());
    const full = await loadImageSource({ base64: padded }, deps());
    expect(head).toMatchObject({ width: 12, height: 8, bytes: 68 });
    expect(full).toMatchObject({ width: 12, height: 8 });
    const decoded = spy.mock.calls.filter(([, encoding]) => encoding === "base64");
    expect(decoded.length).toBeGreaterThanOrEqual(2);
    for (const [input] of decoded) {
      expect((input as string).length).toBeLessThanOrEqual(data.length);
    }
  } finally {
    spy.mockRestore();
  }
});
