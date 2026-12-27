import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadHtmlImport, resolveHtmlImages, type HtmlImageDeps } from "./html-images.js";
import { errorOf, tempDir } from "./testing/harness.js";
import { gif, pngOf, ihdr, toBase64, webp } from "./testing/images.js";

const dir = tempDir();
const MB = 1024 * 1024;

const b64 = (text: string) => toBase64(Buffer.from(text));
const dataUrl = (bytes: Uint8Array | string) =>
  `data:image/png;base64,${toBase64(Buffer.from(bytes))}`;
const web = (name: string | number) => `https://images.example/${name}.png`;
const imageFill = (url: string, more = {}): any => ({
  ...{ type: "IMAGE", url, scaleMode: "FILL", imageHash: null },
  ...more,
});
const solid = { type: "SOLID", color: { r: 1, g: 0, b: 0 } };
/** A root whose single child carries `fills`. */
const tree = (...fills: unknown[]): any => ({
  type: "FRAME",
  children: [{ type: "FRAME", fills }],
});
const nested = (layer: object, levels: number): any => {
  for (let i = 0; i < levels; i++) layer = { type: "FRAME", children: [layer] };
  return layer;
};
const skipped = (count: number) => ({ "image-not-loaded": count });
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** The image helper's requests; it answers with these bytes. */
const setup = ({ converted = "converted", ...extra }: any = {}) => {
  const ops: any[] = [];
  const fetched: string[] = [];
  const deps = {
    workspaceRoot: dir.path,
    runner: {
      async run(_bytes: Uint8Array, op: any) {
        ops.push(op);
        return { bytes: Buffer.from(converted), width: 4096, height: 2048, format: op.format };
      },
    },
    fetchImage: async (url: string) => {
      fetched.push(url);
      if (!extra.fetch) throw new Error("offline");
      return extra.fetch(url);
    },
    limits: extra.limits,
  } as HtmlImageDeps;
  return { deps, ops, fetched };
};

/** Resolves a tree's images; `left` holds what its first child's image fills carry. */
async function resolve(layers: any, options?: object) {
  const { deps, ops, fetched } = setup(options);
  const report = await resolveHtmlImages(layers, deps);
  const fills = layers.children?.[0].fills ?? layers.fills ?? [];
  const left = fills.map((fill: any) => layers.relayImages?.[fill.relayImageRef] ?? fill);
  return { ...report, notes: report.notes.join("\n"), left, ops, fetched };
}

describe("each image is sent once, by reference", () => {
  test("a fill's url becomes a reference into the root's table; other fills stay", async () => {
    // A table the JSON brought along is not trusted.
    const layers = { ...tree(solid, imageFill(dataUrl("pixels"))), relayImages: { i0: "Zm9y" } };
    expect(await resolve(layers)).toMatchObject({ skipped: {}, notes: "" });
    expect(layers.relayImages).toEqual({ i0: b64("pixels") });
    expect(layers.children[0].fills).toEqual([
      solid,
      { type: "IMAGE", scaleMode: "FILL", imageHash: null, relayImageRef: "i0" },
    ]);
  });

  test("one image used by 50 fills loads once and counts once against the limit", async () => {
    const layers = {
      type: "FRAME",
      fills: [imageFill(web("a"))],
      children: Array.from({ length: 49 }, () => ({ type: "FRAME", fills: [imageFill(web("a"))] })),
    };
    const fetch = async () => Buffer.from("x".repeat(30));
    // Room for the image once, not twice.
    const result = await resolve(layers, { fetch, limits: { maxBytes: 40 } });
    expect([result.skipped, result.fetched.length]).toEqual([{}, 1]);
    expect(JSON.stringify(layers).split(b64("x".repeat(30)))).toHaveLength(2);
    expect(JSON.stringify(layers).split('"relayImageRef":"i0"')).toHaveLength(51);
  });

  test("the export's inline table is used before a fill's url, and never sent on", async () => {
    const layers = tree(
      imageFill(web("hero"), { relayInlineRef: "r0" }),
      imageFill(web("hero"), { relayInlineRef: "r0" }),
      // Refs the table doesn't hold as a data URL fall back to the url.
      imageFill(dataUrl("own"), { relayInlineRef: "r1" }),
      imageFill(dataUrl("other"), { relayInlineRef: "r7" })
    );
    layers.relayInlineImages = { r0: dataUrl("hero"), r1: "not a data url" };
    const { skipped, left, fetched } = await resolve(layers);
    expect([skipped, fetched]).toEqual([{}, []]);
    expect(left).toEqual(["hero", "hero", "own", "other"].map(b64));
    expect(Object.keys(layers.relayImages)).toHaveLength(3);
    expect(JSON.stringify(layers)).not.toContain("relayInline");
  });

  test("fills that already carry bytes or a hash are left alone", async () => {
    const fills = [{ intArr: [1, 2] }, { bytesBase64: "AQI=" }, { imageHash: "abc" }].map((has) =>
      imageFill(web("x"), has)
    );
    const { skipped, left } = await resolve(tree(...fills));
    expect([skipped, left]).toEqual([{}, fills]);
  });
});

describe("what can't load is removed, counted and explained", () => {
  test("a file inside the workspace loads by path or file: url; one outside doesn't", async () => {
    await writeFile(dir.file("photo.png"), "local");
    const outside = await mkdtemp(path.join(tmpdir(), "relay-html-outside-"));
    const secret = path.join(outside, "secret.png");
    await writeFile(secret, "private");
    const files = [dir.file("photo.png"), secret];
    const urls = files.flatMap((file) => [file, pathToFileURL(file).href]);
    const layers = tree(...urls.map((url) => imageFill(url)));
    const { skipped, notes, left } = await resolve(layers);
    await rm(outside, { recursive: true, force: true });
    expect([left, skipped]).toEqual([[b64("local"), b64("local")], { "image-not-loaded": 2 }]);
    expect(notes).toContain("outside");
  });

  test("an unreachable url is named with its reason, for the first three", async () => {
    const layers = tree(solid, ...[1, 2, 3, 4, 5].map((n) => imageFill(web(n))));
    const { skipped, notes, left } = await resolve(layers);
    expect([left, skipped, layers.relayImages]).toEqual([
      [solid],
      { "image-not-loaded": 5 },
      undefined,
    ]);
    expect(notes.split("\n")).toEqual(
      [1, 2, 3].map((n) => `Image not loaded (${web(n)}): offline`)
    );
  });

  // [the image, what its note says, what it must not say]
  const avif = Buffer.from("\0\0\0\x10ftypavif\0\0\0\0", "latin1");
  test.each([
    [
      "SVG",
      '<svg xmlns="http://www.w3.org/2000/svg"/>',
      "inline the <svg> in the page or use create_svg",
    ],
    ["AVIF", avif, "convert it to PNG or JPEG"],
    ["oversized GIF", gif(6000, 6000), "GIF"],
  ])("%s images Figma won't take say what to do", async (_name, bytes, hint) => {
    const { skipped, notes, left } = await resolve(tree(solid, imageFill(dataUrl(bytes))));
    expect([left, skipped]).toEqual([[solid], { "image-not-loaded": 1 }]);
    expect(notes).toContain(hint);
    expect(notes).not.toContain("create_image");
  });

  test("a WebP becomes a PNG, and a 6000 px image is shrunk", async () => {
    const small = await resolve(tree(imageFill(dataUrl(webp.extended(800, 600)))));
    expect(small.ops).toEqual([{ kind: "transform", format: "png" }]);
    const large = await resolve(tree(imageFill(dataUrl(pngOf(ihdr(6000, 3000))))));
    expect(large.ops).toEqual([expect.objectContaining({ kind: "transform", maxSidePx: 4096 })]);
    for (const { skipped, left } of [small, large]) {
      expect([skipped, left]).toEqual([{}, [b64("converted")]]);
    }
  });
});

describe("limits", () => {
  // [limits, fills, images kept, fills removed, note]
  const text = (letter: string, size = 1) => imageFill(dataUrl(letter.repeat(size)));
  test.each<[string, object, any[], string[], number, string]>([
    [
      "images: distinct ones",
      { maxImages: 2 },
      [text("a"), text("b"), text("a"), text("c")],
      ["a", "b", "a"],
      ...[1, "2 images"],
    ] as any,
    [
      "images: failed ones count",
      { maxImages: 2 },
      [imageFill(web("a")), text("b"), text("c")],
      ["b"],
      ...[2, "2 images"],
    ] as any,
    [
      "bytes: nothing after the first that can't fit",
      { maxBytes: 50 },
      [text("x", 30), text("y", 30), text("z", 5)],
      ["x".repeat(30)],
      ...[2, "50-byte limit"],
    ] as any,
  ])("%s", async (_name, limits, fills, kept, removed, note) => {
    const { left, skipped, notes } = await resolve(tree(...fills), { limits });
    expect(left).toEqual(kept.map(b64));
    expect(skipped).toEqual({ "image-not-loaded": removed });
    expect(notes).toContain(note);
  });

  test("depth: deeper images are removed, in a tree of any depth", async () => {
    const deep = { type: "FRAME", fills: [solid, imageFill(dataUrl("deep"))] };
    const layers = { ...nested(deep, 3), fills: [imageFill(dataUrl("top"))] };
    const { skipped, notes } = await resolve(layers, { limits: { maxDepth: 2 } });
    expect([deep.fills, skipped]).toEqual([[solid], { "image-not-loaded": 1 }]);
    expect(layers.relayImages).toEqual({ i0: b64("top") });
    expect(notes).toContain("2 levels");
    const bottomless = nested({ type: "FRAME", fills: [imageFill(dataUrl("leaf"))] }, 50_000);
    expect((await resolve(bottomless)).skipped).toEqual({ "image-not-loaded": 1 });
  });
});

describe("loading", () => {
  const urls = Array.from({ length: 20 }, (_, i) => web(i));
  const layersOf = () => tree(...urls.map((url) => imageFill(url)));

  test("four at a time; a slow image holds up neither the pool nor the order", async () => {
    const layers = layersOf();
    let inFlight = 0;
    let most = 0;
    let started = 0;
    let release!: () => void;
    const slow = new Promise<void>((done) => (release = done));
    const result = resolve(layers, {
      limits: { deadlineMs: 2_000 },
      fetch: async (url: string) => {
        most = Math.max(most, ++inFlight);
        started++;
        await (url === urls[0] ? slow : tick(1));
        inFlight--;
        return Buffer.from(url);
      },
    });
    // The slow first image is placed first, so loading stops a few places ahead of it.
    await tick(80);
    expect(started).toBe(8);
    release();
    expect(await result).toMatchObject({ skipped: {}, notes: "", left: urls.map(b64) });
    expect([most, started]).toEqual([4, 20]);
    expect(Object.keys(layers.relayImages)).toEqual(urls.map((_, i) => `i${i}`));
  });

  test("once an image can't fit, no more are fetched", async () => {
    const fetch = async () => (await tick(1), Buffer.alloc(100, 1));
    const result = await resolve(layersOf(), { fetch, limits: { maxBytes: 250 } });
    expect([result.left.length, result.skipped]).toEqual([2, { "image-not-loaded": 18 }]);
    expect(result.fetched.length).toBeLessThanOrEqual(8);
  });

  test("what hasn't loaded by the deadline is left out, with one note", async () => {
    const fetch = (url: string) =>
      url === web(1) ? Promise.resolve(Buffer.from("fast")) : new Promise(() => {});
    const layers = tree(...urls.slice(0, 3).map((url) => imageFill(url)));
    expect(await resolve(layers, { fetch, limits: { deadlineMs: 50 } })).toMatchObject({
      left: [b64("fast")],
      skipped: skipped(2),
      notes:
        "2 images had not loaded after 0.05 s, the relay's limit for one import, and were left out.",
    });
  });
});

describe("layers files", () => {
  const load = async (layers: unknown, name = "layers.json") => {
    await writeFile(dir.file(name), typeof layers === "string" ? layers : JSON.stringify(layers));
    const { deps, fetched } = setup();
    return { ...(await loadHtmlImport(name, dir.path, deps)), fetched };
  };

  test("the export's own notes join the report; its counts go on to the plugin", async () => {
    const left = "2 image fills embedded in the page were left out.";
    const { layers, images } = await load({
      ...tree(solid),
      relaySkipped: skipped(2),
      // The file is data the agent didn't write: only strings, each cut short.
      relayExportNotes: [left, 7, "x".repeat(900)],
    });
    expect(images.notes).toEqual([left, `${"x".repeat(299)}…`]);
    expect([layers.relayExportNotes, layers.relaySkipped]).toEqual([undefined, skipped(2)]);
  });

  test("embedded images don't count as layer data: 20 MB loads", async () => {
    const payload = `data:image/png;base64,${toBase64(Buffer.alloc((19 * MB * 3) / 4, 7))}`;
    const inFill = tree(imageFill(payload));
    const inTable = tree(imageFill(web("a"), { relayInlineRef: "r0" }));
    inTable.relayInlineImages = { r0: payload };
    for (const layers of [inFill, inTable]) {
      const { images, layers: loaded } = await load(layers);
      expect([images.skipped, Object.keys(loaded.relayImages!)]).toEqual([{}, ["i0"]]);
    }
  });

  test("refusals say what to do, before any image loads", async () => {
    const wordy = { type: "FRAME", name: `data:image/png;base64,${"A".repeat(17 * MB)}` };
    const data = await errorOf(load(wordy));
    expect(data).toContain("and 17.1 MB of it is not image data; the relay accepts 16 MB");
    expect(data).toContain("Nothing was imported");
    expect(data).toContain("htmlToFigmaAsync('#main')");

    const { deps, fetched } = setup();
    await writeFile(dir.file("huge.json"), "");
    await truncate(dir.file("huge.json"), 80 * MB + 1);
    const huge = await errorOf(loadHtmlImport("huge.json", dir.path, deps));
    expect(huge).toContain("is 80.1 MB; the relay accepts layers files up to 80 MB");
    expect(huge).toContain("inlineImages: false");
    expect(huge).toContain("htmlToFigmaAsync('#main')");

    const deep = nested({ type: "FRAME", fills: [imageFill(web("x"))] }, 501);
    await writeFile(dir.file("deep.json"), JSON.stringify(deep));
    const tooDeep = await errorOf(loadHtmlImport("deep.json", dir.path, deps));
    expect(tooDeep).toContain("nested 501 levels deep; the relay imports at most 500");
    expect(fetched).toEqual([]);

    expect(await errorOf(load("{nope"))).toBe("Layers source is not valid JSON: layers.json");
    for (const layers of [null, [], { children: [] }]) {
      expect(await errorOf(load(layers))).toContain("must be an html-figma LayerNode tree");
    }
    // htmlToFigma() may hand over its root in a list.
    expect((await load([tree(solid)])).layers).toEqual(tree(solid));
  });

  test("the browser-made fidelity fixture loads, naming its file by path or file: url", async () => {
    const fixtures = new URL("../../plugin/src/html-figma/fixtures/", import.meta.url);
    const image = await readFile(new URL("fidelity.png", fixtures));
    await writeFile(dir.file("fidelity.png"), image);
    const json = await readFile(new URL("fidelity.json", fixtures), "utf8");
    const url = JSON.stringify(pathToFileURL(dir.file("fidelity.png")).href);
    for (const text of [json, json.replaceAll('"url": "fidelity.png"', `"url": ${url}`)]) {
      const { layers, images } = await load(text);
      expect(images).toEqual({ skipped: {}, notes: [] });
      // Three fills, two distinct images.
      expect(JSON.stringify(layers).match(/"relayImageRef"/g)).toHaveLength(3);
      expect(Object.values(layers.relayImages!)).toHaveLength(2);
      expect(Object.values(layers.relayImages!)).toContain(toBase64(image));
      expect(layers.relaySerializer).toBe(1);
    }
  });
});
