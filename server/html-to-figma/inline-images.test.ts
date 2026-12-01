import { describe, expect, test } from "bun:test";
import { inlineImages, isInlinableUrl, readAsDataURL, type InlineImageDeps } from "./inline-images";

const image = (url?: string) => ({ type: "IMAGE", scaleMode: "FILL", imageHash: null, url });
const solid = { type: "SOLID", color: { r: 0, g: 0, b: 0 } };
/** The data URL the root's table holds for a fill, if it was inlined. */
const inlinedOf = (root: any, fill: any): string | undefined =>
  root.relayInlineImages?.[fill.relayInlineRef];

const MB = 1024 * 1024;

/** A response body: the text's bytes, or `size` zero bytes in 1 MB chunks. */
function bodyOf(content: string | number): ReadableStream<Uint8Array> {
  const bytes =
    typeof content === "string" ? new TextEncoder().encode(content) : new Uint8Array(content);
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      const chunk = bytes.subarray(at, Math.min(bytes.length, at + MB));
      at += chunk.length;
      controller.enqueue(chunk);
    },
  });
}

const ok = (content: string | number) => ({ ok: true, body: bodyOf(content) });
/** A reader that answers with the body's own text, base64-encoded. */
const textDataUrl = async (blob: Blob) => `data:image/png;base64,${btoa(await blob.text())}`;

function fakeDeps(responses: Record<string, "ok" | "404" | "throw" | "unreadable">) {
  const fetched: string[] = [];
  const deps: InlineImageDeps = {
    async fetch(url) {
      fetched.push(url);
      const outcome = responses[url] ?? "throw";
      if (outcome === "throw") throw new TypeError("Failed to fetch");
      return { ok: outcome !== "404", body: bodyOf(outcome === "unreadable" ? "!bad" : url) };
    },
    async readAsDataURL(blob) {
      const text = await blob.text();
      if (text === "!bad") throw new Error("read failed");
      return `data:image/png;base64,${btoa(text)}`;
    },
  };
  return { deps, fetched };
}

describe("isInlinableUrl", () => {
  test("http(s), protocol-relative, relative and blob urls; not data or file urls", () => {
    expect(isInlinableUrl("https://example.com/a.png")).toBe(true);
    expect(isInlinableUrl("http://localhost:3000/a.png")).toBe(true);
    expect(isInlinableUrl("//cdn.example.com/a.png")).toBe(true);
    expect(isInlinableUrl("/img/a.png")).toBe(true);
    expect(isInlinableUrl("img/a.png")).toBe(true);
    expect(isInlinableUrl("blob:https://example.com/1234")).toBe(true);
    expect(isInlinableUrl("data:image/png;base64,AAAA")).toBe(false);
    expect(isInlinableUrl("file:///C:/a.png")).toBe(false);
    expect(isInlinableUrl("")).toBe(false);
  });
});

describe("inlineImages", () => {
  test("puts a fetched image in the root's table; the fill names it and keeps its url", async () => {
    const root: any = {
      type: "FRAME",
      fills: [solid, image("https://example.com/a.png")],
      children: [],
    };
    const { deps, fetched } = fakeDeps({ "https://example.com/a.png": "ok" });
    expect(await inlineImages(root, deps)).toEqual({ inlined: 1, failed: 0 });
    expect(root.fills[0]).toBe(solid);
    expect(root.fills[1].url).toBe("https://example.com/a.png");
    expect(inlinedOf(root, root.fills[1])).toBe(
      `data:image/png;base64,${btoa("https://example.com/a.png")}`
    );
    expect(fetched).toEqual(["https://example.com/a.png"]);
  });

  test("fetches each url once and stores it once, however many fills use it", async () => {
    const url = "https://example.com/logo.png";
    const root: any = {
      type: "FRAME",
      fills: [image(url)],
      children: [
        { type: "FRAME", fills: [image(url)], children: [] },
        { type: "RECTANGLE", fills: [image(url)] },
      ],
    };
    const { deps, fetched } = fakeDeps({ [url]: "ok" });
    expect(await inlineImages(root, deps)).toEqual({ inlined: 3, failed: 0 });
    expect(fetched).toEqual([url]);
    const refs = [root.fills[0], root.children[0].fills[0], root.children[1].fills[0]].map(
      (fill) => fill.relayInlineRef
    );
    expect(new Set(refs).size).toBe(1);
    expect(Object.keys(root.relayInlineImages)).toEqual([refs[0]]);
    expect(inlinedOf(root, root.children[1].fills[0])).toStartWith("data:");
  });

  test("one 1 MiB image used by 70 fills adds about 1 MiB to the JSON, not 70", async () => {
    const big = `data:image/png;base64,${"A".repeat(1024 * 1024)}`;
    const url = "https://example.com/hero.png";
    const root = { type: "FRAME", fills: Array.from({ length: 70 }, () => image(url)) };
    const deps: InlineImageDeps = {
      fetch: async () => ok(768 * 1024),
      readAsDataURL: async () => big,
    };
    expect(await inlineImages(root, deps)).toEqual({ inlined: 70, failed: 0 });
    expect(JSON.stringify(root).length).toBeLessThan(big.length + 70 * 200);
  });

  test("a data: url the page wrote itself goes into the table once, however many fills use it", async () => {
    const own = `data:image/png;base64,${"B".repeat(4000)}`;
    const root: any = {
      type: "FRAME",
      fills: Array.from({ length: 30 }, () => image(own)),
    };
    const { deps, fetched } = fakeDeps({});
    expect(await inlineImages(root, deps)).toEqual({ inlined: 30, failed: 0 });
    expect(fetched).toEqual([]);
    expect(Object.values(root.relayInlineImages)).toEqual([own]);
    expect(root.fills.every((f: any) => inlinedOf(root, f) === own)).toBe(true);
    // The bytes are in the JSON once: the fills keep no copy.
    expect(JSON.stringify(root).split(own).length - 1).toBe(1);
  });

  test("the page's own data: urls count against the budget before anything is fetched", async () => {
    // 3 MB embedded leaves 1 MB of a 4 MB budget: a 2 MB fetched image no longer fits.
    const own = `data:image/png;base64,${"C".repeat(4 * MB)}`;
    const root: any = { type: "FRAME", fills: [image(own), image("https://example.com/b.png")] };
    const deps: InlineImageDeps = {
      fetch: async () => ok(2 * MB),
      readAsDataURL: async () => "data:image/png;base64,AAAA",
    };
    expect(await inlineImages(root, deps, { maxTotalBytes: 4 * MB })).toEqual({
      inlined: 1,
      failed: 1,
    });
    expect(root.fills[1].relayInlineRef).toBeUndefined();
  });

  test("a page data: url over 5 MB is removed from the export, and counted as not inlined", async () => {
    const huge = `data:image/png;base64,${"D".repeat(Math.ceil((5 * MB + 1) * (4 / 3)))}`;
    const root: any = { type: "FRAME", fills: [solid, image(huge), image(huge)] };
    const { deps } = fakeDeps({});
    expect(await inlineImages(root, deps)).toEqual({ inlined: 0, failed: 2 });
    expect(root.fills).toEqual([solid]);
    expect(root.relayInlineImages).toBeUndefined();
    expect(JSON.stringify(root)).not.toContain("DDDD");
    // The removed fills are reported, so the import's result says what is missing.
    expect(root.relaySkipped).toEqual({ "image-not-loaded": 2 });
    expect(root.relayExportNotes).toEqual([
      "2 image fills embedded in the page (data: urls) were left out of the export: over 5 MB each, or past 48 MB in all.",
    ]);
  });

  test.each([5 * MB, 5 * MB - 1, 5 * MB - 2])(
    "a page data: url of exactly %i bytes (padding not counted) is kept",
    async (size) => {
      const own = `data:image/png;base64,${Buffer.alloc(size, 1).toString("base64")}`;
      const root: any = { type: "FRAME", fills: [image(own)] };
      expect(await inlineImages(root, fakeDeps({}).deps)).toEqual({ inlined: 1, failed: 0 });
      expect(Object.values(root.relayInlineImages)).toEqual([own]);
    }
  );

  test("a page data: url of 5 MB plus one byte is left out", async () => {
    const own = `data:image/png;base64,${Buffer.alloc(5 * MB + 1, 1).toString("base64")}`;
    const root: any = { type: "FRAME", fills: [image(own)] };
    expect(await inlineImages(root, fakeDeps({}).deps)).toEqual({ inlined: 0, failed: 1 });
  });

  test("dropped embedded fills add to the serializer's own skipped counts", async () => {
    const huge = `data:image/png;base64,${"D".repeat(Math.ceil((5 * MB + 1) * (4 / 3)))}`;
    const root: any = {
      type: "FRAME",
      fills: [image(huge)],
      relaySkipped: { "image-not-loaded": 1, gradient: 2 },
    };
    await inlineImages(root, fakeDeps({}).deps);
    expect(root.relaySkipped).toEqual({ "image-not-loaded": 2, gradient: 2 });
  });

  test("page data: urls past the total budget are removed, in document order", async () => {
    const first = `data:image/png;base64,${"E".repeat(4 * MB)}`;
    const second = `data:image/png;base64,${"F".repeat(4 * MB)}`;
    const root: any = {
      type: "FRAME",
      fills: [image(first)],
      children: [{ type: "RECTANGLE", fills: [image(second), solid] }],
    };
    const { deps } = fakeDeps({});
    // Each is 3 MB once decoded; a 4 MB budget keeps the first only.
    expect(await inlineImages(root, deps, { maxTotalBytes: 4 * MB })).toEqual({
      inlined: 1,
      failed: 1,
    });
    expect(Object.values(root.relayInlineImages)).toEqual([first]);
    expect(root.children[0].fills).toEqual([solid]);
  });

  test("leaves the url when the fetch throws, is not ok, or cannot be read", async () => {
    const root = {
      type: "FRAME",
      fills: [image("https://blocked.example/a.png"), image("/missing.png"), image("/bad.png")],
      children: [],
    };
    const { deps } = fakeDeps({ "/missing.png": "404", "/bad.png": "unreadable" });
    expect(await inlineImages(root, deps)).toEqual({ inlined: 0, failed: 3 });
    expect(root.fills.map((f) => f.url)).toEqual([
      "https://blocked.example/a.png",
      "/missing.png",
      "/bad.png",
    ]);
  });

  test("a tree without image urls makes no requests", async () => {
    const root = { type: "FRAME", fills: [solid, image()], children: [{ type: "TEXT" }] };
    const { deps, fetched } = fakeDeps({});
    expect(await inlineImages(root, deps)).toEqual({ inlined: 0, failed: 0 });
    expect(fetched).toEqual([]);
  });
});

describe("inlineImages bounds", () => {
  const images = (urls: string[]) => ({ type: "FRAME", fills: urls.map((u) => image(u)) });

  test("a fetch that never settles times out, is aborted, and leaves the url", async () => {
    let signal: AbortSignal | undefined;
    const deps: InlineImageDeps = {
      fetch: (_url, init) => {
        signal = init?.signal;
        return new Promise(() => {});
      },
      readAsDataURL: async () => "data:never",
    };
    const root = images(["https://slow.example/a.png"]);
    expect(await inlineImages(root, deps, { timeoutMs: 20 })).toEqual({ inlined: 0, failed: 1 });
    expect(root.fills[0].url).toBe("https://slow.example/a.png");
    expect(signal?.aborted).toBe(true);
  });

  test("a body that never finishes downloading also times out", async () => {
    const deps: InlineImageDeps = {
      fetch: async () => ({
        ok: true,
        body: new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) }),
      }),
      readAsDataURL: async () => "data:never",
    };
    const root = images(["https://slow.example/b.png"]);
    expect(await inlineImages(root, deps, { timeoutMs: 20 })).toEqual({ inlined: 0, failed: 1 });
  });

  test("at most six fetches run at once by default", async () => {
    let inFlight = 0;
    let most = 0;
    const deps: InlineImageDeps = {
      async fetch() {
        inFlight++;
        most = Math.max(most, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return ok(10);
      },
      readAsDataURL: async () => "data:image/png;base64,AAAA",
    };
    const urls = Array.from({ length: 15 }, (_, i) => `https://example.com/${i}.png`);
    expect(await inlineImages(images(urls), deps)).toEqual({ inlined: 15, failed: 0 });
    expect(most).toBe(6);
  });

  test("a body over 5 MB is not read and its url stays", async () => {
    const read: number[] = [];
    const sizes: Record<string, number> = {
      "https://example.com/big.png": 5 * MB + 1,
      "https://example.com/limit.png": 5 * MB,
    };
    const deps: InlineImageDeps = {
      fetch: async (url) => ok(sizes[url]),
      async readAsDataURL(blob) {
        read.push(blob.size);
        return "data:image/png;base64,AAAA";
      },
    };
    const root: any = images(Object.keys(sizes));
    expect(await inlineImages(root, deps)).toEqual({ inlined: 1, failed: 1 });
    expect(root.fills[0].url).toBe("https://example.com/big.png");
    expect(root.fills[0].relayInlineRef).toBeUndefined();
    expect(inlinedOf(root, root.fills[1])).toBe("data:image/png;base64,AAAA");
    expect(read).toEqual([5 * MB]);
  });

  test("an endless body is cut off once it passes 5 MB, not downloaded whole", async () => {
    let pulled = 0;
    let cancelled = false;
    let signal: AbortSignal | undefined;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(MB));
      },
      cancel() {
        cancelled = true;
      },
    });
    const deps: InlineImageDeps = {
      fetch: async (_url, init) => {
        signal = init?.signal;
        return { ok: true, body: endless };
      },
      readAsDataURL: async () => {
        throw new Error("never read");
      },
    };
    const root = images(["https://example.com/endless.png"]);
    expect(await inlineImages(root, deps, { timeoutMs: 5_000 })).toEqual({
      inlined: 0,
      failed: 1,
    });
    expect(pulled).toBeLessThanOrEqual(8);
    expect(cancelled).toBe(true);
    expect(signal?.aborted).toBe(true);
  });
});

describe("inlineImages total budget", () => {
  const images = (urls: string[]) => ({ type: "FRAME", fills: urls.map((u) => image(u)) });

  test("stops inlining once the images would pass 48 MB in all; the rest keep their urls", async () => {
    const fetched: string[] = [];
    let read = 0;
    const deps: InlineImageDeps = {
      async fetch(url) {
        fetched.push(url);
        return ok(5 * MB);
      },
      async readAsDataURL() {
        read += 1;
        return "data:image/png;base64,AAAA";
      },
    };
    const urls = Array.from({ length: 12 }, (_, i) => `https://example.com/${i}.png`);
    const root: any = images(urls);
    // Nine 5 MB images make 45 MB; the tenth would pass 48 MB.
    expect(await inlineImages(root, deps, { concurrency: 1 })).toEqual({ inlined: 9, failed: 3 });
    expect(
      root.fills.slice(0, 9).every((f: any) => inlinedOf(root, f) === "data:image/png;base64,AAAA")
    ).toBe(true);
    expect(root.fills.slice(9).map((f: any) => f.relayInlineRef)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(root.fills.slice(9).map((f: any) => f.url)).toEqual(urls.slice(9));
    expect(read).toBe(9);
    // Once the budget is spent nothing more is downloaded.
    expect(fetched).toHaveLength(10);
  });

  test("the budget can be lowered", async () => {
    const deps: InlineImageDeps = {
      fetch: async () => ok(3 * MB),
      readAsDataURL: async () => "data:image/png;base64,AAAA",
    };
    const root = images(["/a.png", "/b.png"]);
    expect(await inlineImages(root, deps, { maxTotalBytes: 4 * MB })).toEqual({
      inlined: 1,
      failed: 1,
    });
  });

  test("the body's own type goes to the reader", async () => {
    let type = "";
    const deps: InlineImageDeps = {
      fetch: async () => ({
        ok: true,
        body: bodyOf("x"),
        headers: { get: (name: string) => (name === "content-type" ? "image/webp" : null) },
      }),
      readAsDataURL: async (blob) => {
        type = blob.type;
        return textDataUrl(blob);
      },
    };
    await inlineImages(images(["/a.webp"]), deps);
    expect(type).toBe("image/webp");
  });
});

describe("readAsDataURL", () => {
  test("resolves with the reader's result", async () => {
    class FakeReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(blob: Blob) {
        this.result = `data:text/plain;base64,${btoa(String(blob))}`;
        queueMicrotask(() => this.onload?.());
      }
    }
    const result = await readAsDataURL("hi" as unknown as Blob, FakeReader as never);
    expect(result).toBe(`data:text/plain;base64,${btoa("hi")}`);
  });

  test("rejects when the reader fails", async () => {
    class FailingReader {
      result: string | null = null;
      error = new Error("nope");
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL() {
        queueMicrotask(() => this.onerror?.());
      }
    }
    await expect(readAsDataURL({} as Blob, FailingReader as never)).rejects.toThrow("nope");
  });
});
