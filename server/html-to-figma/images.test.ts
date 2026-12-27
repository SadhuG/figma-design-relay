import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { INLINE_IMAGE_DEFAULTS, inlineImages, shownImageUrl, type ShownImage } from "./images";

describe("shownImageUrl", () => {
  const SRC = "https://example.com/fallback.png";
  const HERO = "https://example.com/hero.jpg";
  const AVIF = "https://example.com/blog/a.avif?w=2";
  const GIF = "data:image/gif;base64,R0lGOD";
  const source = (srcset: string, type = "", media = "") => ({ srcset, type, media });
  const others = [
    source("small.webp", "image/webp", "(max-width: 599px)"),
    source("wide-1x.webp 1x, wide-2x.webp 2x", "image/webp", "(min-width: 600px)"),
  ];
  test.each<[string, Partial<ShownImage>, string]>([
    ["nothing chosen", {}, SRC],
    ["no address at all", { src: "" }, ""],
    [
      "the source the browser chose",
      { currentSrc: "https://example.com/blog/wide.png", sources: [source("wide.png")] },
      "https://example.com/blog/wide.png",
    ],
    // An <img>'s own srcset is the same picture, sometimes in a format only the server names.
    ["an own srcset", { currentSrc: HERO }, SRC],
    [
      "a picture none of whose sources fits",
      { currentSrc: HERO, sources: [source(HERO, "", "(max-width: 1px)")] },
      SRC,
    ],
    ["an own srcset without src", { currentSrc: HERO, src: "" }, HERO],
    ["an SVG placeholder", { currentSrc: HERO, src: "https://example.com/p.svg" }, HERO],
    ["a data: placeholder", { currentSrc: HERO, src: GIF }, HERO],
    ["a placeholder with nothing better", { currentSrc: "", src: GIF }, GIF],
    ["an embedded src beside an AVIF", { currentSrc: AVIF, src: GIF }, GIF],
    [
      "an AVIF source",
      {
        currentSrc: "https://cdn.x/1",
        sources: [source("https://cdn.x/1", "image/avif"), ...others],
      },
      "https://example.com/blog/wide-2x.webp",
    ],
    [
      "an SVG source",
      {
        currentSrc: "https://cdn.x/1",
        sources: [source("https://cdn.x/1", "image/svg+xml"), ...others],
      },
      "https://example.com/blog/wide-2x.webp",
    ],
    ["no usable source", { currentSrc: AVIF, sources: [source("a.avif?w=2")] }, SRC],
    [
      "no usable source or src",
      { currentSrc: AVIF, src: "https://example.com/b.avif", sources: [source("a.avif?w=2")] },
      AVIF,
    ],
    [
      "a data: url read whole",
      {
        currentSrc: "data:image/avif;base64,AAAA",
        sources: [
          source("data:image/avif;base64,AAAA", "image/avif"),
          source("data:image/webp;base64,BBBB 2x", "image/webp"),
        ],
      },
      "data:image/webp;base64,BBBB",
    ],
  ])("%s", (_name, image, expected) => {
    const img = { src: SRC, currentSrc: "", baseURI: "https://example.com/blog/", sources: [] };
    const matches = (media: string) => media === "(min-width: 600px)";
    expect(shownImageUrl({ ...img, ...image }, matches)).toBe(expected);
  });
});

describe("inlineImages", () => {
  const MB = 1024 * 1024;
  const saved = { fetch: globalThis.fetch, FileReader: globalThis.FileReader };
  let fetched: string[];
  let read: Blob[];
  let signal: AbortSignal | undefined;
  /** What the page's fetch answers: a body, that many bytes, a stream, or a failure. */
  let answer: (url: string) => any;

  class FakeReader {
    result?: string;
    error = new Error("unreadable");
    onload?: () => void;
    onerror?: () => void;
    async readAsDataURL(blob: Blob) {
      read.push(blob);
      if ((await blob.slice(0, 4).text()) === "!bad") return this.onerror?.();
      this.result = `data:${blob.type};${blob.size}`;
      return this.onload?.();
    }
  }
  beforeEach(() => {
    [fetched, read, signal] = [[], [], undefined];
    answer = (url) => url;
    Object.assign(globalThis, {
      FileReader: FakeReader,
      fetch: async (url: string, init: { signal: AbortSignal }) => {
        fetched.push(url);
        signal = init.signal;
        const body = await answer(url);
        if (body instanceof ReadableStream) return { ok: true, body, headers: new Headers() };
        const content = typeof body === "number" ? new Uint8Array(body) : body;
        return new Response(content, {
          status: url.includes("missing") ? 404 : 200,
          headers: { "content-type": "image/webp" },
        });
      },
    });
  });
  afterAll(() => void Object.assign(globalThis, saved));

  const solid = { type: "SOLID" };
  const image = (url?: string) => ({ type: "IMAGE", url });
  const frame = (fills: any[], extra: object = {}): any => ({ type: "FRAME", fills, ...extra });
  const dataUrl = (bytes: number, letter = "A") =>
    `data:image/png;base64,${Buffer.alloc(bytes, letter).toString("base64")}`;
  const urls = (count: number) => Array.from({ length: count }, (_, i) => `/${i}.png`);
  const refsOf = (root: any) => root.fills.map((fill: any) => fill.relayInlineRef);

  test("stores each fetched image once in the root's table, whatever uses it", async () => {
    const url = "https://example.com/logo.png";
    const root = frame([solid, image(url), image()], {
      children: [frame([image(url)], { children: [frame([image(url)])] }), { type: "TEXT" }],
    });
    await inlineImages(root);
    const fill = { ...image(url), relayInlineRef: "r0" };
    expect(root.fills).toEqual([solid, fill, image()]);
    expect(root.children[0]).toEqual(frame([fill], { children: [frame([fill])] }));
    expect(root.relayInlineImages).toEqual({ r0: `data:image/webp;${url.length}` });
    expect(fetched).toEqual([url]);
  });

  test("fetches http(s), relative and blob urls, not file: or empty ones", async () => {
    const wanted = ["http://localhost:3000/a", "//cdn.x/a", "/a", "a", "blob:https://x/1"];
    await inlineImages(frame([...wanted, "file:///C:/a.png", "", "ftp://x/a"].map(image)));
    expect(fetched).toEqual(wanted);
  });

  test("a url that throws, is not ok, or can't be read keeps its url, with no ref", async () => {
    answer = (url) => (url === "/bad" ? "!bad" : url === "/throws" ? Promise.reject(url) : url);
    const root = frame(["/throws", "/missing", "/bad"].map(image));
    await inlineImages(root);
    expect(root).toEqual(frame(["/throws", "/missing", "/bad"].map(image)));
  });

  test("a data: url the page wrote goes into the table once, its fills keeping only the ref", async () => {
    const own = dataUrl(4000);
    const root = frame([image(own), image(own)]);
    await inlineImages(root);
    const fill = { type: "IMAGE", relayInlineRef: "r0" };
    expect(root).toEqual(frame([fill, fill], { relayInlineImages: { r0: own } }));
    expect(fetched).toEqual([]);
  });

  test("data: urls over 5 MB (padding not counted) are removed, counted and explained", async () => {
    for (const under of [0, 1, 2]) {
      const root = frame([image(dataUrl(5 * MB - under))]);
      await inlineImages(root);
      expect(refsOf(root)).toEqual(["r0"]);
    }
    const huge = image(dataUrl(5 * MB + 1));
    const root = frame([solid, huge, huge], { relaySkipped: { "image-not-loaded": 1, mask: 2 } });
    await inlineImages(root);
    const relayExportNotes = [
      "2 image fills embedded in the page (data: urls) were left out of the export: over 5 MB each, or past 48 MB in all.",
    ];
    const relaySkipped = { "image-not-loaded": 3, mask: 2 };
    expect(root).toEqual(frame([solid], { relaySkipped, relayExportNotes }));
  });

  test("the page's own data: urls use the total budget first, in document order", async () => {
    answer = () => 2 * MB;
    const [first, second] = [dataUrl(3 * MB, "E"), dataUrl(3 * MB, "F")];
    const root = frame([image(first), image("/b.png")], { children: [frame([image(second)])] });
    await inlineImages(root, { maxTotalBytes: 4 * MB });
    expect(root.relayInlineImages).toEqual({ r0: first });
    expect(root.fills[1]).toEqual(image("/b.png"));
    expect(root.children[0].fills).toEqual([]);
    expect(root.relayExportNotes[0]).toStartWith(
      "1 image fill embedded in the page (data: urls) was"
    );
  });

  test("stops once the images would pass 48 MB in all; the rest keep their urls", async () => {
    answer = () => 5 * MB;
    const root = frame(urls(12).map(image));
    await inlineImages(root, { concurrency: 1 });
    // Nine 5 MB images make 45 MB; the tenth would pass 48 MB, and nothing more is downloaded.
    expect(refsOf(root).filter(Boolean)).toHaveLength(9);
    expect(root.fills.slice(9)).toEqual(urls(12).slice(9).map(image));
    expect([fetched.length, read.length]).toEqual([10, 9]);
  });

  test("a body over 5 MB is cut off, not downloaded whole", async () => {
    let pulled = 0;
    let cancelled = false;
    const endless = new ReadableStream({
      pull: (controller) => {
        pulled++;
        controller.enqueue(new Uint8Array(MB));
      },
      cancel: () => void (cancelled = true),
    });
    answer = (url) => (url === "/0.png" ? 5 * MB : endless);
    const root = frame(urls(2).map(image));
    await inlineImages(root);
    expect(refsOf(root)).toEqual(["r0", undefined]);
    expect(pulled).toBeLessThanOrEqual(8);
    expect([cancelled, signal?.aborted]).toEqual([true, true]);
  });

  test.each([
    ["request", () => new Promise(() => {})],
    ["body", () => new ReadableStream({ pull: () => new Promise(() => {}) })],
  ])("a %s that never settles times out and is aborted", async (_name, never) => {
    answer = never;
    const root = frame([image("/slow.png")]);
    await inlineImages(root, { timeoutMs: 20 });
    expect(root).toEqual(frame([image("/slow.png")]));
    expect(signal?.aborted).toBe(true);
  });

  test("at most six fetches run at once, for ten seconds each", async () => {
    let [running, most] = [0, 0];
    answer = async () => {
      most = Math.max(most, ++running);
      await Bun.sleep(5);
      running--;
      return "x";
    };
    const root = frame(urls(15).map(image));
    await inlineImages(root);
    expect(refsOf(root).filter(Boolean)).toHaveLength(15);
    expect([most, INLINE_IMAGE_DEFAULTS.timeoutMs]).toEqual([6, 10_000]);
  });
});
