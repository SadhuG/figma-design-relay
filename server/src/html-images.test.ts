import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  HTML_IMAGE_CONCURRENCY,
  HTML_IMAGE_DEADLINE_MS,
  HTML_IMAGE_PENDING,
  IMAGE_NOT_LOADED,
  MAX_HTML_IMAGE_BYTES,
  MAX_HTML_IMAGES,
  MAX_HTML_LAYER_DEPTH,
  resolveHtmlImages,
  type HtmlImageDeps,
} from "./html-images.js";
import { readImageSize } from "./image-size.js";
import { buildRelayReport } from "./html-report.js";
import { loadHtmlImport, registerTools } from "./tools.js";
import { VERSION } from "./version.js";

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
const b64 = (text: string | Uint8Array) => Buffer.from(text).toString("base64");

const imageFill = (url: string) => ({ type: "IMAGE", url, scaleMode: "FILL", imageHash: null });
/** A relay whose one file runs this release's plugin (the image table needs 0.15.0). */
const currentRelay = async () => ({
  files: [{ fileKey: "relay-a", fileName: "A", pluginVersion: VERSION }],
  serverVersion: VERSION,
});
const solid = { type: "SOLID", color: { r: 1, g: 0, b: 0 } };

/** A root frame whose single child carries `fills`. */
const tree = (...fills: unknown[]) => ({
  type: "FRAME",
  children: [{ type: "FRAME", fills }],
});
const childFills = (root: any) => root.children[0].fills;
/** The bytes the root's image table holds for a fill. */
const bytesOf = (root: any, fill: any) => root.relayImages?.[fill.relayImageRef];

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

test("data URL fill gains an image reference into the root's table", async () => {
  const layers = tree(solid, imageFill(dataUrl("pixels")));
  const report = await resolveHtmlImages(layers, deps());
  expect(report).toEqual({ skipped: {}, notes: [] });
  const [kept, image] = childFills(layers);
  expect(kept).toEqual(solid);
  expect(image).toEqual({ type: "IMAGE", scaleMode: "FILL", imageHash: null, relayImageRef: "i0" });
  expect((layers as any).relayImages).toEqual({ i0: b64("pixels") });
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
  expect(bytesOf(layers, layers.fills[0])).toBe(b64("remote"));
  expect(bytesOf(layers, layers.children[0].fills![0])).toBe(b64("remote"));
});

test("one image used by 50 fills is sent once and counts once against the cap", async () => {
  const url = dataUrl("x".repeat(30));
  const layers = {
    type: "FRAME",
    children: Array.from({ length: 50 }, () => ({ type: "FRAME", fills: [imageFill(url)] })),
  };
  // Room for the image once, not twice.
  const report = await resolveHtmlImages(layers, deps({ maxBytes: 40 }));
  expect(report.skipped).toEqual({});
  expect((layers as any).relayImages).toEqual({ i0: b64("x".repeat(30)) });
  const refs = layers.children.map((child: any) => child.fills[0].relayImageRef);
  expect(new Set(refs)).toEqual(new Set(["i0"]));
  // Bytes appear once in what is sent, whatever the number of fills.
  const sent = JSON.stringify(layers);
  expect(sent.split(b64("x".repeat(30))).length - 1).toBe(1);
});

describe("the export's inline image table", () => {
  /** A fill the relay's browser export made: its url, plus a ref into the root's table. */
  const inlineFill = (url: string, ref: string) => ({ ...imageFill(url), relayInlineRef: ref });

  test("each image loads once from the table and every fill that names it gets its bytes", async () => {
    let fetches = 0;
    const url = "https://images.example/hero.png";
    const layers: any = {
      type: "FRAME",
      relayInlineImages: { r0: dataUrl("hero") },
      fills: [inlineFill(url, "r0")],
      children: [{ type: "RECTANGLE", fills: [inlineFill(url, "r0")] }],
    };
    const report = await resolveHtmlImages(
      layers,
      deps({
        fetchImage: async () => {
          fetches += 1;
          return Buffer.from("network");
        },
      })
    );
    expect(report).toEqual({ skipped: {}, notes: [] });
    expect(fetches).toBe(0);
    expect(layers.relayInlineImages).toBeUndefined();
    expect(layers.relayImages).toEqual({ i0: b64("hero") });
    for (const fill of [layers.fills[0], layers.children[0].fills[0]]) {
      expect(fill).toEqual({
        type: "IMAGE",
        scaleMode: "FILL",
        imageHash: null,
        relayImageRef: "i0",
      });
    }
  });

  test("a ref the table doesn't hold falls back to the fill's url", async () => {
    const layers: any = {
      type: "FRAME",
      relayInlineImages: { r0: "not a data url" },
      fills: [inlineFill(dataUrl("own"), "r0"), inlineFill(dataUrl("other"), "r7")],
    };
    const report = await resolveHtmlImages(layers, deps());
    expect(report.skipped).toEqual({});
    expect(bytesOf(layers, layers.fills[0])).toBe(b64("own"));
    expect(bytesOf(layers, layers.fills[1])).toBe(b64("other"));
  });

  test("the export's own notes reach the import report and leave the tree", async () => {
    const layers: any = tree(solid);
    layers.relaySkipped = { "image-not-loaded": 2 };
    layers.relayExportNotes = [
      "2 image fills embedded in the page were left out.",
      7,
      "x".repeat(900),
    ];
    await writeFile(path.join(root, "export.json"), JSON.stringify(layers));
    const { layers: loaded, images } = await loadHtmlImport("export.json", root, deps());
    expect(images.notes[0]).toBe("2 image fills embedded in the page were left out.");
    // Only strings, each cut short: the file is data the agent didn't write.
    expect(images.notes).toHaveLength(2);
    expect(images.notes[1].length).toBeLessThanOrEqual(300);
    expect(loaded.relayExportNotes).toBeUndefined();
    // The count travels to the plugin, which merges it into the result's `skipped`.
    expect(loaded.relaySkipped).toEqual({ "image-not-loaded": 2 });
    const report = buildRelayReport(images, { relaySerializer: true, port: 1994 });
    expect(report?.notes?.[0]).toBe("2 image fills embedded in the page were left out.");
  });

  test("an older export's per-fill data URLs still load", async () => {
    const layers = tree(imageFill(dataUrl("old")), imageFill(dataUrl("old")));
    await resolveHtmlImages(layers, deps());
    expect((layers as any).relayImages).toEqual({ i0: b64("old") });
  });

  test("a 20 MB file whose images sit in the table counts them as image data", async () => {
    const MB = 1024 * 1024;
    const payload = Buffer.alloc(Math.floor((19 * MB * 3) / 4), 7).toString("base64");
    const layers: any = tree(inlineFill("https://images.example/a.png", "r0"));
    layers.relayInlineImages = { r0: `data:image/png;base64,${payload}` };
    await writeFile(path.join(root, "table.json"), JSON.stringify(layers));
    const { layers: loaded, images } = await loadHtmlImport("table.json", root, deps());
    expect(images.skipped).toEqual({});
    expect(Object.keys(loaded.relayImages as object)).toHaveLength(1);
  });
});

describe("loading stays inside the byte budget", () => {
  test("once an image can't fit, no more are fetched", async () => {
    const urls = Array.from({ length: 20 }, (_, i) => `https://images.example/${i}.png`);
    const fetched: string[] = [];
    const layers = tree(...urls.map(imageFill));
    const report = await resolveHtmlImages(
      layers,
      deps({
        maxBytes: 250,
        fetchImage: async (url) => {
          fetched.push(url);
          await new Promise((resolve) => setTimeout(resolve, 1));
          return Buffer.alloc(100, 1);
        },
      })
    );
    expect(Object.keys((layers as any).relayImages)).toEqual(["i0", "i1"]);
    expect(report.skipped).toEqual({ [IMAGE_NOT_LOADED]: 18 });
    // The third image is where the budget ran out; only loads already started go on.
    expect(fetched.length).toBeLessThanOrEqual(HTML_IMAGE_PENDING);
  });

  test("loaded images wait at most a few places ahead of the next one in document order", async () => {
    const urls = Array.from({ length: 20 }, (_, i) => `https://images.example/${i}.png`);
    let started = 0;
    let releaseFirst!: () => void;
    const first = new Promise<void>((resolve) => (releaseFirst = resolve));
    const layers = tree(...urls.map(imageFill));
    const done = resolveHtmlImages(
      layers,
      deps({
        deadlineMs: 2_000,
        fetchImage: async (url) => {
          started += 1;
          if (url === urls[0]) await first;
          return Buffer.from(url);
        },
      })
    );
    for (let i = 0; i < 50; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    // Image 0 holds up the commit, so only the window behind it has been loaded.
    expect(started).toBe(HTML_IMAGE_PENDING);
    releaseFirst();
    const report = await done;
    expect(report).toEqual({ skipped: {}, notes: [] });
    expect(started).toBe(urls.length);
    expect(Object.keys((layers as any).relayImages)).toHaveLength(urls.length);
  });
});

test("file url inside the workspace loads", async () => {
  await writeFile(path.join(root, "photo.png"), "local");
  const layers = tree(imageFill(pathToFileURL(path.join(root, "photo.png")).href));
  const report = await resolveHtmlImages(layers, deps());
  expect(report.skipped).toEqual({});
  expect(bytesOf(layers, childFills(layers)[0])).toBe(b64("local"));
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
  expect((layers as any).relayImages).toBeUndefined();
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

test("a table the JSON brought along is replaced", async () => {
  const layers: any = { ...tree(imageFill(dataUrl("own"))), relayImages: { i0: "Zm9yZWlnbg==" } };
  await resolveHtmlImages(layers, deps());
  expect(layers.relayImages).toEqual({ i0: b64("own") });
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
  expect(fills.every((f: any) => typeof bytesOf(layers, f) === "string")).toBe(true);
  expect(report.skipped).toEqual({ [IMAGE_NOT_LOADED]: 1 });
  expect(report.notes.join(" ")).toContain("2 images");
});

test("the image cap counts distinct urls, including ones that fail", async () => {
  const layers = tree(
    imageFill("https://unreachable.example/a.png"),
    imageFill(dataUrl("b")),
    imageFill(dataUrl("c"))
  );
  const report = await resolveHtmlImages(layers, deps({ maxImages: 2 }));
  const fills = childFills(layers);
  expect(fills).toHaveLength(1);
  expect(bytesOf(layers, fills[0])).toBe(b64("b"));
  expect(report.skipped).toEqual({ [IMAGE_NOT_LOADED]: 2 });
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
  expect(bytesOf(layers, fills[0])).toBe(b64("x".repeat(30)));
  expect(report.skipped).toEqual({ [IMAGE_NOT_LOADED]: 2 });
  expect(report.notes.join(" ")).toContain("50-byte limit");
});

test("the default limits are 100 images, 48 MB, 500 levels, 4 at once and 60 s", () => {
  expect(MAX_HTML_IMAGES).toBe(100);
  expect(MAX_HTML_IMAGE_BYTES).toBe(48 * 1024 * 1024);
  expect(MAX_HTML_LAYER_DEPTH).toBe(500);
  expect(HTML_IMAGE_CONCURRENCY).toBe(4);
  expect(HTML_IMAGE_DEADLINE_MS).toBe(60_000);
});

test("four images load at a time, and a slow one does not hold up the rest", async () => {
  const urls = Array.from({ length: 10 }, (_, i) => `https://images.example/${i}.png`);
  let inFlight = 0;
  let most = 0;
  let started = 0;
  let releaseSlow!: () => void;
  const slowDone = new Promise<void>((resolve) => (releaseSlow = resolve));
  const layers = tree(...urls.map(imageFill));
  const report = await resolveHtmlImages(
    layers,
    deps({
      // Lockstep batches would wait for the slow first image before starting the fifth, and
      // the slow one waits for the fifth to start: only a pool finishes.
      deadlineMs: 2_000,
      fetchImage: async (url) => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        started += 1;
        if (started === HTML_IMAGE_CONCURRENCY + 1) releaseSlow();
        if (url === urls[0]) await slowDone;
        else await new Promise((resolve) => setTimeout(resolve, 2));
        inFlight -= 1;
        return Buffer.from(url);
      },
    })
  );
  expect(report).toEqual({ skipped: {}, notes: [] });
  expect(most).toBe(4);
  // Results are committed in document order, whatever order they finished in.
  expect(Object.keys((layers as any).relayImages)).toEqual(urls.map((_, i) => `i${i}`));
  expect(bytesOf(layers, childFills(layers)[0])).toBe(b64(urls[0]));
});

test("images not loaded by the deadline are removed and counted, with one note", async () => {
  const fast = "https://images.example/fast.png";
  const layers = tree(
    imageFill(fast),
    imageFill("https://images.example/hangs-1.png"),
    imageFill("https://images.example/hangs-2.png")
  );
  const report = await resolveHtmlImages(
    layers,
    deps({
      deadlineMs: 50,
      fetchImage: (url) =>
        url === fast ? Promise.resolve(Buffer.from("fast")) : new Promise<Uint8Array>(() => {}),
    })
  );
  expect(childFills(layers)).toHaveLength(1);
  expect(bytesOf(layers, childFills(layers)[0])).toBe(b64("fast"));
  expect(report.skipped).toEqual({ [IMAGE_NOT_LOADED]: 2 });
  expect(report.notes).toEqual([
    "2 images had not loaded after 0.05 s, the relay's limit for one import, and were left out.",
  ]);
});

test("images below the depth limit are removed and counted", async () => {
  // root (depth 0) > a (1) > b (2) > c (3)
  const deep = { type: "FRAME", fills: [solid, imageFill(dataUrl("deep"))] };
  const layers = {
    type: "FRAME",
    fills: [imageFill(dataUrl("top"))],
    children: [{ type: "FRAME", children: [{ type: "FRAME", children: [deep] }] }],
  };
  const report = await resolveHtmlImages(layers, deps({ maxDepth: 2 }));
  expect(deep.fills).toEqual([solid]);
  expect(bytesOf(layers, layers.fills[0])).toBe(b64("top"));
  expect(report.skipped).toEqual({ [IMAGE_NOT_LOADED]: 1 });
  expect(report.notes.join(" ")).toContain("2 levels");
});

test("a very deep tree is walked without recursion", async () => {
  let layer: any = { type: "FRAME", fills: [imageFill(dataUrl("leaf"))] };
  for (let i = 0; i < 50_000; i++) layer = { type: "FRAME", children: [layer] };
  const report = await resolveHtmlImages(layer, deps());
  expect(report.skipped).toEqual({ [IMAGE_NOT_LOADED]: 1 });
});

test("a 6000 px image is shrunk", async () => {
  const layers = tree(imageFill(dataUrl(pngHeader(6000, 3000))));
  const report = await resolveHtmlImages(layers, deps());
  expect(report.skipped).toEqual({});
  expect(runnerOps).toHaveLength(1);
  expect(runnerOps[0]).toMatchObject({ kind: "transform", maxSidePx: 4096 });
  expect(bytesOf(layers, childFills(layers)[0])).toBe(b64("shrunk"));
});

test("import_html_layers sends loaded image bytes, not urls", async () => {
  const previousCwd = process.cwd();
  process.chdir(root);
  try {
    await writeFile(path.join(root, "pic.png"), "local");
    const layers = {
      type: "FRAME",
      relaySerializer: 1,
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
        listFiles: currentRelay,
        fetchImage: async () => {
          throw new Error("offline");
        },
      }
    );
    const result = await handler!({ source: "layers.json" });
    expect(result.isError).toBeUndefined();
    // The answer is the plugin's; the relay's half went to the plugin in the request.
    expect(JSON.parse(result.content[0].text)).toEqual({ layerCount: 3 });
    expect(sent[0].relayReport).toEqual({
      skipped: { "image-not-loaded": 1 },
      notes: [expect.stringContaining("Image not loaded (https://unreachable.example/a.png)")],
    });
    const sentLayers = sent[0].layers as any;
    expect(bytesOf(sentLayers, sentLayers.children[0].fills[0])).toBe(b64("local"));
    expect(sentLayers.children[0].fills[0].url).toBeUndefined();
    expect(sentLayers.children[1].fills).toEqual([solid]);
    // The file on disk is not rewritten.
    expect(JSON.parse(await readFile(path.join(root, "layers.json"), "utf8"))).toEqual(layers);
  } finally {
    process.chdir(previousCwd);
  }
});

describe("an import with an image table and the plugin's version", () => {
  /** Registers import_html_layers against a fake relay whose one file runs `pluginVersion`. */
  const importWith = (pluginVersion: string | undefined) => {
    let handler: ((args: any) => Promise<any>) | undefined;
    const sent: Array<{ params: Record<string, unknown>; fileKey?: string }> = [];
    registerTools(
      {
        tool(name: string, ...args: any[]) {
          if (name === "import_html_layers") handler = args.at(-1);
        },
      } as any,
      {
        async sendWithParams(
          _type: string,
          _ids: unknown,
          params: Record<string, unknown>,
          fileKey?: string
        ) {
          sent.push({ params, fileKey });
          return { type: "import_html_layers", requestId: "r", data: { layerCount: 2 } };
        },
      } as any,
      0,
      {
        imageRunner: runner,
        listFiles: async () => ({
          files: [
            { fileKey: "relay-a", fileName: "A", ...(pluginVersion ? { pluginVersion } : {}) },
          ],
          serverVersion: VERSION,
        }),
      }
    );
    return { handler: () => handler!, sent };
  };

  const writeLayers = async (fills: unknown[]) => {
    await writeFile(path.join(root, "layers.json"), JSON.stringify(tree(...fills)));
  };

  test("a plugin older than 0.15.0 is refused before the import is sent", async () => {
    const previousCwd = process.cwd();
    process.chdir(root);
    try {
      await writeLayers([imageFill(dataUrl("pixels"))]);
      const { handler, sent } = importWith("0.14.0");
      const result = await handler()({ source: "layers.json" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("0.14.0");
      expect(result.content[0].text).toContain("Nothing was sent");
      expect(result.content[0].text).toMatch(/[Rr]elaunch/);
      expect(sent).toHaveLength(0);
    } finally {
      process.chdir(previousCwd);
    }
  });

  test("a plugin that reports no version is refused too", async () => {
    const previousCwd = process.cwd();
    process.chdir(root);
    try {
      await writeLayers([imageFill(dataUrl("pixels"))]);
      const { handler, sent } = importWith(undefined);
      expect((await handler()({ source: "layers.json" })).isError).toBe(true);
      expect(sent).toHaveLength(0);
    } finally {
      process.chdir(previousCwd);
    }
  });

  test("an import with no images still goes to an older plugin", async () => {
    const previousCwd = process.cwd();
    process.chdir(root);
    try {
      await writeLayers([solid]);
      const { handler, sent } = importWith("0.14.0");
      expect((await handler()({ source: "layers.json" })).isError).toBeUndefined();
      expect(sent).toHaveLength(1);
    } finally {
      process.chdir(previousCwd);
    }
  });

  test("a current plugin gets the table, sent to the file that was checked", async () => {
    const previousCwd = process.cwd();
    process.chdir(root);
    try {
      await writeLayers([imageFill(dataUrl("pixels"))]);
      const { handler, sent } = importWith(VERSION);
      expect((await handler()({ source: "layers.json" })).isError).toBeUndefined();
      expect((sent[0].params.layers as any).relayImages).toEqual({ i0: b64("pixels") });
      expect(sent[0].fileKey).toBe("relay-a");
    } finally {
      process.chdir(previousCwd);
    }
  });
});

describe("formats Figma won't take", () => {
  // A VP8X WebP header: just enough for readImageSize.
  const u24 = (n: number) => Buffer.from([n & 255, (n >> 8) & 255, (n >> 16) & 255]);
  const webpHeader = (w: number, h: number) =>
    Buffer.concat([
      Buffer.from("RIFF"),
      Buffer.alloc(4),
      Buffer.from("WEBPVP8X"),
      Buffer.alloc(8),
      u24(w - 1),
      u24(h - 1),
    ]);
  const avif = Buffer.concat([
    Buffer.from([0, 0, 0, 16]),
    Buffer.from("ftypavif"),
    Buffer.alloc(4),
  ]);

  test("a WebP becomes a PNG on the relay", async () => {
    const converted: any[] = [];
    const layers = tree(imageFill(dataUrl(webpHeader(800, 600), "image/webp")));
    const report = await resolveHtmlImages(
      layers,
      deps({
        runner: {
          async run(_bytes: Uint8Array, op: any) {
            converted.push(op);
            return { bytes: pngHeader(800, 600), width: 800, height: 600, format: "png" };
          },
        },
      })
    );
    expect(report).toEqual({ skipped: {}, notes: [] });
    expect(converted).toEqual([{ kind: "transform", format: "png" }]);
    expect(bytesOf(layers, childFills(layers)[0])).toBe(pngHeader(800, 600).toString("base64"));
  });

  test("an SVG image is left out, with a note to inline it or use create_svg", async () => {
    const layers = tree(solid, imageFill(dataUrl('<svg xmlns="http://www.w3.org/2000/svg"/>')));
    const report = await resolveHtmlImages(layers, deps());
    expect(childFills(layers)).toEqual([solid]);
    expect(report.skipped).toEqual({ [IMAGE_NOT_LOADED]: 1 });
    expect(report.notes.join(" ")).toContain("inline the <svg> in the page or use create_svg");
  });

  test("an AVIF image is left out, with a note to convert it", async () => {
    const layers = tree(imageFill(dataUrl(avif, "image/avif")));
    const report = await resolveHtmlImages(layers, deps());
    expect(childFills(layers)).toEqual([]);
    expect(report.skipped).toEqual({ [IMAGE_NOT_LOADED]: 1 });
    expect(report.notes.join(" ")).toContain("convert it to PNG or JPEG");
  });
});

test("an oversized GIF's note does not tell the agent to call create_image", async () => {
  const gif = Buffer.concat([
    Buffer.from("GIF89a"),
    Buffer.from([0x70, 0x17, 0x70, 0x17, 0, 0, 0]),
  ]);
  const layers = tree(imageFill(dataUrl(gif, "image/gif")));
  const report = await resolveHtmlImages(layers, deps());
  expect(report.skipped).toEqual({ [IMAGE_NOT_LOADED]: 1 });
  expect(report.notes.join(" ")).toContain("GIF");
  expect(report.notes.join(" ")).not.toContain("create_image");
});

test("an import made without the relay's serializer says where to get it", async () => {
  const previousCwd = process.cwd();
  process.chdir(root);
  try {
    await writeFile(path.join(root, "plain.json"), JSON.stringify({ type: "FRAME", children: [] }));
    const sent: Array<Record<string, unknown>> = [];
    let handler: ((args: any) => Promise<any>) | undefined;
    registerTools(
      {
        tool(name: string, ...args: any[]) {
          if (name === "import_html_layers") handler = args.at(-1);
        },
      } as any,
      {
        async sendWithParams(_t: string, _i: unknown, params: Record<string, unknown>) {
          sent.push(params);
          return { type: "import_html_layers", requestId: "r", data: { layerCount: 1 } };
        },
      } as any,
      1994,
      { imageRunner: runner }
    );
    const result = await handler!({ source: "plain.json" });
    expect(JSON.parse(result.content[0].text)).toEqual({ layerCount: 1 });
    expect((sent[0].relayReport as any).note).toContain("http://127.0.0.1:1994/html-to-figma.js");
  } finally {
    process.chdir(previousCwd);
  }
});

test("a running job's answer is returned unchanged", async () => {
  const previousCwd = process.cwd();
  process.chdir(root);
  try {
    await writeFile(path.join(root, "plain.json"), JSON.stringify({ type: "FRAME" }));
    const stub = { state: "running", jobId: "j1", message: "working" };
    let handler: ((args: any) => Promise<any>) | undefined;
    registerTools(
      {
        tool(name: string, ...args: any[]) {
          if (name === "import_html_layers") handler = args.at(-1);
        },
      } as any,
      {
        async sendWithParams() {
          return { type: "import_html_layers", requestId: "r", data: stub };
        },
      } as any,
      1994,
      { imageRunner: runner }
    );
    const result = await handler!({ source: "plain.json" });
    expect(JSON.parse(result.content[0].text)).toEqual(stub);
  } finally {
    process.chdir(previousCwd);
  }
});

test("the call's dedupe hash comes from the agent's params and the file, not the loaded images", async () => {
  const previousCwd = process.cwd();
  process.chdir(root);
  try {
    const layers = { type: "FRAME", fills: [imageFill("https://flaky.example/a.png")] };
    await writeFile(path.join(root, "page.json"), JSON.stringify(layers));
    const sent: Array<Record<string, unknown>> = [];
    let online = true;
    let handler: ((args: any) => Promise<any>) | undefined;
    registerTools(
      {
        tool(name: string, ...args: any[]) {
          if (name === "import_html_layers") handler = args.at(-1);
        },
      } as any,
      {
        async sendWithParams(_t: string, _i: unknown, params: Record<string, unknown>) {
          sent.push(params);
          return { type: "import_html_layers", requestId: "r", data: {} };
        },
      } as any,
      1994,
      {
        imageRunner: runner,
        listFiles: currentRelay,
        fetchImage: async () => {
          if (!online) throw new Error("offline");
          return Buffer.from("remote");
        },
      }
    );
    await handler!({ source: "page.json", requestKey: "k" });
    online = false;
    await handler!({ source: "page.json", requestKey: "k" });
    await handler!({ source: "page.json", requestKey: "k", name: "Other" });
    await writeFile(path.join(root, "page.json"), JSON.stringify({ ...layers, name: "edited" }));
    await handler!({ source: "page.json", requestKey: "k" });

    const hashes = sent.map((params) => params.relayParamsHash);
    expect(hashes[0]).toMatch(/^[0-9a-f]{64}$/);
    // The second load lost its image, so the trees differ; the call is the same.
    expect(sent[0].layers).not.toEqual(sent[1].layers);
    expect(hashes[1]).toBe(hashes[0]);
    // Other params, or other file bytes: a different call.
    expect(hashes[2]).not.toBe(hashes[0]);
    expect(hashes[3]).not.toBe(hashes[0]);
    expect(sent[0].requestKey).toBe("k");
  } finally {
    process.chdir(previousCwd);
  }
});

test("a tree nested too deeply is refused before any image loads", async () => {
  let deep: Record<string, unknown> = { type: "FRAME", fills: [imageFill(dataUrl("x"))] };
  for (let i = 0; i < MAX_HTML_LAYER_DEPTH + 1; i++) deep = { type: "FRAME", children: [deep] };
  await writeFile(path.join(root, "deep.json"), JSON.stringify(deep));
  let fetched = 0;
  await expect(
    loadHtmlImport("deep.json", root, {
      runner,
      fetchImage: async () => {
        fetched += 1;
        return new Uint8Array();
      },
    })
  ).rejects.toThrow(/nested 501 levels deep; the relay imports at most 500/);
  expect(fetched).toBe(0);
});

describe("layers file size", () => {
  const MB = 1024 * 1024;

  test("a file over 16 MB loads when the rest is image data URLs", async () => {
    // 20 MB of JSON, 19 MB of it one embedded image: what a same-origin hero image makes.
    const payload = Buffer.alloc(Math.floor((19 * MB * 3) / 4), 7).toString("base64");
    const layers = tree(imageFill(`data:image/png;base64,${payload}`));
    (layers as any).name = "x".repeat(MB / 2);
    await writeFile(path.join(root, "heavy.json"), JSON.stringify(layers));
    const { layers: loaded, images } = await loadHtmlImport("heavy.json", root, deps());
    expect(images.skipped).toEqual({});
    expect(Object.keys(loaded.relayImages as object)).toHaveLength(1);
  });

  test("more than 16 MB that is not image data is refused, naming what to do", async () => {
    const layers = { type: "FRAME", name: "x".repeat(17 * MB) };
    await writeFile(path.join(root, "wordy.json"), JSON.stringify(layers));
    const err = await loadHtmlImport("wordy.json", root, deps()).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(
      /and 17.1 MB of it is not image data; the relay accepts 16 MB/
    );
    expect((err as Error).message).toContain("htmlToFigmaAsync('#main')");
    expect((err as Error).message).toContain("Nothing was imported");
  });

  test("data URLs outside image fills count as layer data", async () => {
    const layers = {
      type: "FRAME",
      name: `data:image/png;base64,${"A".repeat(17 * MB)}`,
    };
    await writeFile(path.join(root, "named.json"), JSON.stringify(layers));
    await expect(loadHtmlImport("named.json", root, deps())).rejects.toThrow(
      /not image data; the relay accepts 16 MB/
    );
  });

  test("a file over 80 MB is refused before it is read", async () => {
    const file = path.join(root, "huge.json");
    await writeFile(file, "");
    await truncate(file, 80 * MB + 1);
    const err = await loadHtmlImport("huge.json", root, deps()).catch((e: Error) => e);
    expect((err as Error).message).toMatch(
      /is 80.1 MB; the relay accepts layers files up to 80 MB/
    );
    expect((err as Error).message).toContain("inlineImages: false");
    expect((err as Error).message).toContain("htmlToFigmaAsync('#main')");
  });
});

/** The fidelity fixture, exported in a real browser (plugin/src/html-figma/fixtures). */
const FIXTURES = new URL("../../plugin/src/html-figma/fixtures/", import.meta.url);

test("the fidelity fixture's images all load: the data URL and the file, by path or file: url", async () => {
  const png = await readFile(new URL("fidelity.png", FIXTURES));
  await writeFile(path.join(root, "fidelity.png"), png);
  const json = await readFile(new URL("fidelity.json", FIXTURES), "utf8");
  await writeFile(path.join(root, "fidelity.json"), json);
  // The raw export from a file:// page names the file by a file: url.
  const fileUrl = pathToFileURL(path.join(root, "fidelity.png")).href;
  await writeFile(
    path.join(root, "fidelity-file-url.json"),
    json.replaceAll('"url": "fidelity.png"', `"url": ${JSON.stringify(fileUrl)}`)
  );

  for (const source of ["fidelity.json", "fidelity-file-url.json"]) {
    const { layers, images } = await loadHtmlImport(source, root, deps());
    expect(images).toEqual({ skipped: {}, notes: [] });
    const fills: any[] = [];
    const visit = (layer: any) => {
      for (const fill of layer.fills ?? []) if (fill.type === "IMAGE") fills.push(fill);
      for (const child of layer.children ?? []) visit(child);
    };
    visit(layers);
    expect(fills).toHaveLength(3);
    for (const fill of fills) {
      expect(fill.url).toBeUndefined();
      expect(typeof bytesOf(layers, fill)).toBe("string");
    }
    // Two distinct images, each sent once.
    expect(Object.keys(layers.relayImages as object)).toHaveLength(2);
    expect(fills.map((fill) => bytesOf(layers, fill))).toContain(png.toString("base64"));
    expect(layers.relaySerializer).toBe(1);
  }
});
