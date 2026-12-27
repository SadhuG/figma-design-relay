import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ImageAddressRefusal } from "./image-fetch.js";
import type { OutFormat } from "./image-math.js";
import { ImageRunner, type HelperLike } from "./image-runner.js";
import {
  base64Data,
  checkResult,
  IMAGE_HEADER_BYTES,
  loadImage,
  MAX_IMAGE_INPUT_BYTES,
  outputFormat,
} from "./process-image.js";
import { callTool, fakeNode, jsonOf, tempDir, textOf } from "./testing/harness.js";
import { jpeg, png, toBase64 } from "./testing/images.js";

const MB = 1024 * 1024;
const dir = tempDir({ chdir: true });

const load = (source: object, headBytes?: number, fetchImage: any = async () => png(3, 2)) =>
  loadImage(source, { cwd: dir.path, fetchImage }, headBytes);
const head = (source: object) => load(source, IMAGE_HEADER_BYTES);

describe("loading a source", () => {
  test("a file, base64 and a URL give the same bytes and facts", async () => {
    const bytes = png(3, 2);
    await writeFile(dir.file("a.png"), bytes);
    const facts = { width: 3, height: 2, format: "png" as const, bytes: bytes.length };
    const base64 = toBase64(bytes);
    for (const source of [
      { path: "a.png" },
      { base64 },
      { base64: `data:image/png;base64,${base64}` },
      { base64: base64.replace(/(.{7})/g, "$1\r\n ") },
      { base64: base64.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "") },
      { url: "HTTPS://example.com/a.png" },
    ]) {
      const image = (await load(source))!;
      expect(new Uint8Array(image.bytes)).toEqual(bytes);
      expect(image.facts).toEqual(facts);
      expect((await head(source))?.facts).toEqual("url" in source ? undefined : facts);
    }
  });

  test("measuring reads only the start of a large file or base64 text", async () => {
    const bytes = Buffer.concat([png(640, 480), Buffer.alloc(5 * MB)]);
    await writeFile(dir.file("large.png"), bytes);
    for (const source of [{ path: "large.png" }, { base64: toBase64(bytes) }]) {
      const image = (await head(source))!;
      expect(image.bytes.length).toBeLessThanOrEqual(IMAGE_HEADER_BYTES);
      expect(image.facts).toMatchObject({ width: 640, height: 480, bytes: bytes.length });
    }
  });

  test("a JPEG whose size comes later than the start is read whole", async () => {
    const block = [0xff, 0xe2, 0xff, 0xff, ...new Array(65_533).fill(0)];
    const late = jpeg(50, 40, new Array(5).fill(block).flat());
    const source = { base64: toBase64(late) };
    expect(await head(source)).toBeNull();
    expect((await load(source))!.facts).toMatchObject({ width: 50, height: 40 });
  });

  test("base64: only its data characters are kept, up to the most asked for", () => {
    expect(base64Data("data:image/png;base64,QU JD\nRA==ignored", 100)).toEqual({
      ...{ data: "QUJDRA", size: 4 },
    });
    expect(base64Data("QUJDRA==", 4)).toEqual({ data: "QUJD", size: 4 });
    expect(() => base64Data("é" + "QUJD", 4)).toThrow("(at position 0)");
  });

  test("64 MB is the most, for a file (unread), base64 and a download", async () => {
    const over = "This image file is 64.0 MB, over the 64 MB limit process_image reads.";
    const file = await open(dir.file("huge.png"), "w");
    await file.write(png(3, 2));
    await file.truncate(MAX_IMAGE_INPUT_BYTES + 1);
    await file.close();
    await expect(load({ path: "huge.png" })).rejects.toThrow(over);

    const whole = Buffer.alloc(MAX_IMAGE_INPUT_BYTES + 1);
    whole.set(png(3, 2));
    const exact = whole.subarray(0, MAX_IMAGE_INPUT_BYTES);
    expect((await load({ base64: toBase64(exact) }))!.bytes.length).toBe(MAX_IMAGE_INPUT_BYTES);
    await expect(load({ base64: toBase64(whole) })).rejects.toThrow(over);
    await expect(
      load({ url: "https://example.com" }, undefined, async () => whole)
    ).rejects.toThrow(over);
  }, 30_000);

  test("each refusal says what to do", async () => {
    await mkdir(dir.file("folder"));
    const outside = path.join(tmpdir(), "elsewhere.png");
    const cases: [object, string | RegExp][] = [
      [{ path: "gone.png" }, /Image file not found: gone\.png\. Check the path, relative to /],
      [{ path: "folder" }, "source.path is not a regular file: folder. Pass an image file"],
      [{ path: outside }, /source\.path .*Choose a path inside the workspace/],
      [{ url: "ftp://example.com/a.png" }, "source.url must start with http:// or https://"],
      [{ base64: "QUJD" }, "Could not read this image's size. process_image reads PNG, JPEG"],
      [
        { base64: toBase64(png(12000, 10000)) },
        "This image is 12000×10000 px (120 million pixels)",
      ],
      [{ base64: toBase64(png(8020, 5000)) }, "(40.1 million pixels)"],
      [{ base64: toBase64(png(40000, 10)) }, "40000×10 px"],
    ];
    for (const [source, message] of cases) await expect(load(source)).rejects.toThrow(message);
  });

  test("a failed download points to a file; a refused address never does", async () => {
    const failed = (error: Error) =>
      load({ url: "https://example.com" }, undefined, () => Promise.reject(error)).catch(
        ({ message }) => message
      );
    expect(await failed(new Error("HTTP 403"))).toBe(
      "HTTP 403. Download it into the working directory and pass source.path instead (up to 64 MB)."
    );
    expect(await failed(new ImageAddressRefusal("Private address"))).toBe(
      "Private address. Use a public image URL (http or https)."
    );
  });
});

test("the output format: asked for, else the file's extension", () => {
  const of = (file?: string, format?: OutFormat, info?: boolean) =>
    outputFormat({ output: file ? { path: file } : undefined, format, info });
  expect(of()).toBeUndefined();
  expect(of(undefined, "webp")).toBe("webp");
  expect(["a.PNG", "a.jpg", "a.jpeg", "a.webp"].map((file) => of(file))).toEqual([
    ...(["png", "jpeg", "jpeg", "webp"] as const),
  ]);
  expect(of("a.bin", "png")).toBe("png");
  expect(() => of("a.bin")).toThrow("does not end in .png, .jpg, .jpeg or .webp");
  expect(() => of("a.png", "webp")).toThrow("format webp conflicts with the output.path extension");
  expect(() => of("a.png", undefined, true)).toThrow("info only reports the size");
});

test("a result over 64 MB is refused; inline, over 5 MB of base64 or 8,000 px too", () => {
  const check = (bytes: number, inline: boolean, width = 10) =>
    checkResult(
      { bytes: { length: bytes } as Uint8Array, width, height: 10, format: "png" },
      inline
    );
  check(MAX_IMAGE_INPUT_BYTES, false, 9000);
  check((5 * MB * 3) / 4, true, 8000);
  expect(() => check(65 * MB, false)).toThrow("Result is 65.0 MB, over the 64 MB limit");
  expect(() => check((5 * MB * 3) / 4 + 1, true)).toThrow("Result is 5.1 MB once encoded");
  expect(() => check(4.5 * MB, true)).toThrow("Result is 6.0 MB once encoded for the reply. Pass");
  expect(() => check(10, true, 8001)).toThrow("8,000 px");
});

describe("the tool", () => {
  const source = { base64: toBase64(png(20, 10)) };
  const original = { width: 20, height: 10, format: "png", bytes: png(20, 10).length };
  let ops: any[];
  let error: Error | undefined;
  let busy: boolean;
  let held: number;
  const runner = {
    reserve() {
      if (busy) throw new Error("The relay is busy with 3 other images.");
      held++;
      return { release: () => held-- };
    },
    async run(bytes: Uint8Array, op: any) {
      ops.push(op);
      expect(bytes.constructor).toBe(Uint8Array);
      if (error) throw error;
      return { bytes: Buffer.from("ABC"), width: 5, height: 4, format: op.format ?? "png" };
    },
  };
  const node = fakeNode();
  const call = (args: object, imageRunner: any = runner) =>
    callTool(node, "process_image", { source, ...args }, { imageRunner });

  beforeEach(() => {
    ops = [];
    error = undefined;
    busy = false;
    held = 0;
  });
  afterEach(() => {
    expect(held).toBe(0);
    expect(node.sent).toEqual([]);
  });

  test("nothing asked for, or info, measures: no helper, and no place taken", async () => {
    busy = true;
    for (const args of [{}, { info: true }, { info: true, width: 5 }]) {
      expect(jsonOf(await call(args))).toEqual({ ...original, original });
    }
    expect(ops).toEqual([]);
    // A URL is downloaded whole, so it takes one.
    const url = await call({ source: { url: "https://example.com/a.png" }, info: true });
    expect(textOf(url)).toMatch(/busy/);
  });

  test("an inline result: its facts, then the image", async () => {
    const crop = { x: 1, y: 1, width: 5, height: 4 };
    const { content } = await call({ crop, format: "webp", quality: 0.5 });
    expect(ops).toEqual([{ kind: "transform", crop, format: "webp", quality: 0.5, inline: true }]);
    expect(JSON.parse((content[0] as any).text)).toEqual({
      ...{ width: 5, height: 4, format: "webp", bytes: 3, original },
    });
    expect(content[1]).toEqual({ type: "image", data: "QUJD", mimeType: "image/webp" });
  });

  test("a saved result: the file, its path and no image; a second is refused", async () => {
    const saved = await call({ output: { path: "out/small.webp" } });
    expect(saved.content).toHaveLength(1);
    const { savedTo } = jsonOf(saved);
    expect(savedTo).toBe(dir.file(path.join("out", "small.webp")));
    expect(await readFile(savedTo, "utf8")).toBe("ABC");
    expect(ops).toEqual([{ kind: "transform", format: "webp", inline: false }]);
    // Refused before the source is loaded: this one isn't there.
    const again = await call({ source: { path: "no.png" }, output: { path: "out/small.webp" } });
    expect(textOf(again)).toBe(
      `File already exists at output.path: ${savedTo}. Choose a new file name or delete the old file first.`
    );
  });

  test("an output it can't write is refused before the source is loaded", async () => {
    await mkdir(dir.file("pictures.png"));
    const cases: [object, string][] = [
      [
        { output: { path: "pictures.png" } },
        "output.path must name a file, such as out/result.webp",
      ],
      [{ output: { path: path.join(tmpdir(), "elsewhere.png") } }, "output.path"],
      [{ output: { path: "a.jpg" }, format: "png" }, "conflicts"],
      [{ output: { path: "a.bin" } }, "does not end in"],
      [{ output: { path: "a.png" }, info: true }, "info only reports"],
    ];
    for (const [args, message] of cases) {
      const result = await call({ source: { path: "no.png" }, ...args });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(message);
    }
  });

  test("a helper's failure is the answer", async () => {
    error = new Error("The image helper stopped. Try a smaller size.");
    const result = await call({ width: 5 });
    expect(result).toMatchObject({ isError: true, content: [{ text: error.message }] });
  });

  test("past the last place a call is refused before its source is loaded", async () => {
    const hang = () => ({ on() {}, send() {}, kill() {} }) as unknown as HelperLike;
    const limited = new ImageRunner({ spawn: hang, timeoutMs: 60, maxJobs: 2 });
    const held = [call({ width: 5 }, limited), call({ width: 5 }, limited)];
    const missing = { source: { path: "no.png" }, width: 5 };
    expect(textOf(await call(missing, limited))).toMatch(/busy with 2 other images/);
    // Both places come back when their calls fail, here on the time limit.
    for (const result of await Promise.all(held)) expect(result.isError).toBe(true);
    expect(textOf(await call(missing, limited))).toContain("not found");
  });
});
