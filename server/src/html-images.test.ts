import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  IMAGE_NOT_LOADED,
  MAX_HTML_IMAGE_BYTES,
  MAX_HTML_IMAGES,
  resolveHtmlImages,
  type HtmlImageDeps,
} from "./html-images.js";
import { readImageSize } from "./image-size.js";
import { registerTools } from "./tools.js";

let root: string;
let outside: string;
/** Every op the fake image runner was asked for. */
let runnerOps: any[];

const runner = {
  async run(bytes: Uint8Array, op: any) {
    runnerOps.push(op);
    const size = readImageSize(Buffer.from(bytes))!;
    const scale = op.maxSidePx / Math.max(size.width, size.height);
    return {
      bytes: Buffer.from("shrunk"),
      width: Math.round(size.width * scale),
      height: Math.round(size.height * scale),
      format: op.format,
    };
  },
} as any;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "relay-html-images-"));
  outside = await mkdtemp(path.join(tmpdir(), "relay-html-outside-"));
  runnerOps = [];
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

const deps = (extra: Partial<HtmlImageDeps> = {}): HtmlImageDeps => ({
  workspaceRoot: root,
  runner,
  fetchImage: async () => {
    throw new Error("no network in tests");
  },
  ...extra,
});

const dataUrl = (bytes: Uint8Array | string, mime = "image/png") =>
  `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;

const imageFill = (url: string) => ({ type: "IMAGE", url, scaleMode: "FILL", imageHash: null });
const solid = { type: "SOLID", color: { r: 1, g: 0, b: 0 } };

/** A root frame whose single child carries `fills`. */
const tree = (...fills: unknown[]) => ({
  type: "FRAME",
  children: [{ type: "FRAME", fills }],
});
const childFills = (root: any) => root.children[0].fills;

// Header-only PNG: just enough bytes for readImageSize.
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

test("data URL fill gains bytesBase64", async () => {
  const layers = tree(solid, imageFill(dataUrl("pixels")));
  const report = await resolveHtmlImages(layers, deps());
  expect(report).toEqual({ skipped: {}, notes: [] });
  const [kept, image] = childFills(layers);
  expect(kept).toEqual(solid);
  expect(image.bytesBase64).toBe(Buffer.from("pixels").toString("base64"));
  expect(image.url).toBeUndefined();
  expect(image).toMatchObject({ type: "IMAGE", scaleMode: "FILL" });
});

test("same url loads once", async () => {
  let fetches = 0;
  const url = "https://images.example/a.png";
  const layers = {
    type: "FRAME",
    fills: [imageFill(url)],
    children: [{ type: "RECTANGLE", fills: [imageFill(url)] }, { type: "FRAME" }],
  };
  await resolveHtmlImages(
    layers,
    deps({
      fetchImage: async () => {
        fetches += 1;
        return Buffer.from("remote");
      },
    })
  );
  expect(fetches).toBe(1);
  const expected = Buffer.from("remote").toString("base64");
  expect((layers.fills[0] as any).bytesBase64).toBe(expected);
  expect((layers.children[0].fills![0] as any).bytesBase64).toBe(expected);
});

test("file url inside the workspace loads", async () => {
  await writeFile(path.join(root, "photo.png"), "local");
  const layers = tree(imageFill(pathToFileURL(path.join(root, "photo.png")).href));
  const report = await resolveHtmlImages(layers, deps());
  expect(report.skipped).toEqual({});
  expect(childFills(layers)[0].bytesBase64).toBe(Buffer.from("local").toString("base64"));
});

test("path outside the workspace is removed and counted", async () => {
  await writeFile(path.join(outside, "secret.png"), "private");
  const layers = tree(
    solid,
    imageFill(pathToFileURL(path.join(outside, "secret.png")).href),
    imageFill(path.join(outside, "secret.png"))
  );
  const report = await resolveHtmlImages(layers, deps());
  expect(childFills(layers)).toEqual([solid]);
  expect(report.skipped).toEqual({ [IMAGE_NOT_LOADED]: 2 });
  expect(report.notes.join(" ")).toContain("outside");
});

test("unreachable url is removed and counted", async () => {
  const url = "https://unreachable.example/a.png";
  const layers = tree(imageFill(url), solid);
  const report = await resolveHtmlImages(
    layers,
    deps({
      fetchImage: async () => {
        throw new Error("connect ECONNREFUSED");
      },
    })
  );
  expect(childFills(layers)).toEqual([solid]);
  expect(report.skipped).toEqual({ [IMAGE_NOT_LOADED]: 1 });
  expect(report.notes).toHaveLength(1);
  expect(report.notes[0]).toContain(url);
  expect(report.notes[0]).toContain("ECONNREFUSED");
});

test("at most three failure reasons are kept", async () => {
  const layers = tree(
    ...[1, 2, 3, 4, 5].map((n) => imageFill(`https://unreachable.example/${n}.png`))
  );
  const report = await resolveHtmlImages(layers, deps());
  expect(report.skipped).toEqual({ [IMAGE_NOT_LOADED]: 5 });
  expect(report.notes).toHaveLength(3);
});

test("fills that already carry bytes or a hash are left alone", async () => {
  const intArr = { type: "IMAGE", url: "https://x.example/a.png", intArr: [1, 2] };
  const base64 = { type: "IMAGE", url: "https://x.example/b.png", bytesBase64: "AQI=" };
  const hashed = { type: "IMAGE", imageHash: "abc" };
  const layers = tree(intArr, base64, hashed);
  const report = await resolveHtmlImages(layers, deps());
  expect(report.skipped).toEqual({});
  expect(childFills(layers)).toEqual([intArr, base64, hashed]);
});

test("over 100 images the rest are removed and counted", async () => {
  const urls = ["a", "b", "c"].map((s) => dataUrl(s));
  // The first image twice: one image, two fills.
  const layers = tree(
    imageFill(urls[0]),
    imageFill(urls[1]),
    imageFill(urls[0]),
    imageFill(urls[2])
  );
  const report = await resolveHtmlImages(layers, deps({ maxImages: 2 }));
  const fills = childFills(layers);
  expect(fills).toHaveLength(3);
  expect(fills.every((f: any) => typeof f.bytesBase64 === "string")).toBe(true);
  expect(report.skipped).toEqual({ [IMAGE_NOT_LOADED]: 1 });
  expect(report.notes.join(" ")).toContain("2 images");
});

test("over 48 MB the rest are removed and counted", async () => {
  const layers = tree(
    imageFill(dataUrl("x".repeat(30))),
    imageFill(dataUrl("y".repeat(30))),
    imageFill(dataUrl("z".repeat(5)))
  );
  const report = await resolveHtmlImages(layers, deps({ maxBytes: 50 }));
  const fills = childFills(layers);
  expect(fills).toHaveLength(1);
  expect(fills[0].bytesBase64).toBe(Buffer.from("x".repeat(30)).toString("base64"));
  expect(report.skipped).toEqual({ [IMAGE_NOT_LOADED]: 2 });
  expect(report.notes.join(" ")).toContain("50-byte limit");
});

test("the default limits are 100 images and 48 MB", () => {
  expect(MAX_HTML_IMAGES).toBe(100);
  expect(MAX_HTML_IMAGE_BYTES).toBe(48 * 1024 * 1024);
});

test("a 6000 px image is shrunk", async () => {
  const layers = tree(imageFill(dataUrl(pngHeader(6000, 3000))));
  const report = await resolveHtmlImages(layers, deps());
  expect(report.skipped).toEqual({});
  expect(runnerOps).toHaveLength(1);
  expect(runnerOps[0]).toMatchObject({ kind: "transform", maxSidePx: 4096 });
  expect(childFills(layers)[0].bytesBase64).toBe(Buffer.from("shrunk").toString("base64"));
});

test("import_html_layers sends loaded image bytes, not urls", async () => {
  const previousCwd = process.cwd();
  process.chdir(root);
  try {
    await writeFile(path.join(root, "pic.png"), "local");
    const layers = {
      type: "FRAME",
      children: [
        { type: "FRAME", fills: [imageFill(pathToFileURL(path.join(root, "pic.png")).href)] },
        { type: "FRAME", fills: [solid, imageFill("https://unreachable.example/a.png")] },
      ],
    };
    await writeFile(path.join(root, "layers.json"), JSON.stringify(layers));
    let handler: ((args: any) => Promise<any>) | undefined;
    const sent: Array<Record<string, unknown>> = [];
    registerTools(
      {
        tool(name: string, ...args: any[]) {
          if (name === "import_html_layers") handler = args.at(-1);
        },
      } as any,
      {
        async sendWithParams(_type: string, _ids: unknown, params: Record<string, unknown>) {
          sent.push(params);
          return { type: "import_html_layers", requestId: "r", data: { layerCount: 3 } };
        },
      } as any,
      0,
      {
        imageRunner: runner,
        fetchImage: async () => {
          throw new Error("offline");
        },
      }
    );
    const result = await handler!({ source: "layers.json" });
    expect(result.isError).toBeUndefined();
    // The agent-visible result is the plugin's, unchanged.
    expect(JSON.parse(result.content[0].text)).toEqual({ layerCount: 3 });
    const sentLayers = sent[0].layers as any;
    expect(sentLayers.children[0].fills[0].bytesBase64).toBe(
      Buffer.from("local").toString("base64")
    );
    expect(sentLayers.children[0].fills[0].url).toBeUndefined();
    expect(sentLayers.children[1].fills).toEqual([solid]);
    // The file on disk is not rewritten.
    expect(JSON.parse(await readFile(path.join(root, "layers.json"), "utf8"))).toEqual(layers);
  } finally {
    process.chdir(previousCwd);
  }
});
