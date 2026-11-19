import { describe, expect, test } from "bun:test";
import { inlineImages, isInlinableUrl, readAsDataURL, type InlineImageDeps } from "./inline-images";

const image = (url?: string) => ({ type: "IMAGE", scaleMode: "FILL", imageHash: null, url });
const solid = { type: "SOLID", color: { r: 0, g: 0, b: 0 } };
/** The data URL the root's table holds for a fill, if it was inlined. */
const inlinedOf = (root: any, fill: any): string | undefined =>
  root.relayInlineImages?.[fill.relayInlineRef];

function fakeDeps(responses: Record<string, "ok" | "404" | "throw" | "unreadable">) {
  const fetched: string[] = [];
  const deps: InlineImageDeps = {
    async fetch(url) {
      fetched.push(url);
      const outcome = responses[url] ?? "throw";
      if (outcome === "throw") throw new TypeError("Failed to fetch");
      return { ok: outcome !== "404", blob: async () => ({ url, outcome }) as unknown as Blob };
    },
    async readAsDataURL(blob) {
      const { url, outcome } = blob as unknown as { url: string; outcome: string };
      if (outcome === "unreadable") throw new Error("read failed");
      return `data:image/png;base64,${btoa(url)}`;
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
      children: [{ type: "FRAME", fills: [image("data:image/png;base64,AAAA")], children: [] }],
    };
    const { deps, fetched } = fakeDeps({ "https://example.com/a.png": "ok" });
    expect(await inlineImages(root, deps)).toEqual({ inlined: 1, failed: 0 });
    expect(root.fills[0]).toBe(solid);
    expect(root.fills[1].url).toBe("https://example.com/a.png");
    expect(inlinedOf(root, root.fills[1])).toBe(
      `data:image/png;base64,${btoa("https://example.com/a.png")}`
    );
    expect(root.children[0].fills[0].url).toBe("data:image/png;base64,AAAA");
    expect(root.children[0].fills[0].relayInlineRef).toBeUndefined();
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
      fetch: async () => ({ ok: true, blob: async () => ({ size: 768 * 1024 }) as Blob }),
      readAsDataURL: async () => big,
    };
    expect(await inlineImages(root, deps)).toEqual({ inlined: 70, failed: 0 });
    expect(JSON.stringify(root).length).toBeLessThan(big.length + 70 * 200);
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
      fetch: async () => ({ ok: true, blob: () => new Promise<Blob>(() => {}) }),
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
        return { ok: true, blob: async () => ({ size: 10 }) as Blob };
      },
      readAsDataURL: async () => "data:image/png;base64,AAAA",
    };
    const urls = Array.from({ length: 15 }, (_, i) => `https://example.com/${i}.png`);
    expect(await inlineImages(images(urls), deps)).toEqual({ inlined: 15, failed: 0 });
    expect(most).toBe(6);
  });

  test("a blob over 5 MB is not read and its url stays", async () => {
    const read: number[] = [];
    const sizes: Record<string, number> = {
      "https://example.com/big.png": 5 * 1024 * 1024 + 1,
      "https://example.com/limit.png": 5 * 1024 * 1024,
    };
    const deps: InlineImageDeps = {
      fetch: async (url) => ({ ok: true, blob: async () => ({ size: sizes[url] }) as Blob }),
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
    expect(read).toEqual([5 * 1024 * 1024]);
  });
});

describe("inlineImages total budget", () => {
  const MB = 1024 * 1024;
  const images = (urls: string[]) => ({ type: "FRAME", fills: urls.map((u) => image(u)) });

  test("stops inlining once the images would pass 48 MB in all; the rest keep their urls", async () => {
    const fetched: string[] = [];
    const read: string[] = [];
    const deps: InlineImageDeps = {
      async fetch(url) {
        fetched.push(url);
        return { ok: true, blob: async () => ({ size: 5 * MB, url }) as unknown as Blob };
      },
      async readAsDataURL(blob) {
        read.push((blob as unknown as { url: string }).url);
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
    expect(read).toHaveLength(9);
    // Once the budget is spent nothing more is downloaded.
    expect(fetched).toHaveLength(10);
  });

  test("the budget can be lowered", async () => {
    const deps: InlineImageDeps = {
      fetch: async () => ({ ok: true, blob: async () => ({ size: 3 * MB }) as Blob }),
      readAsDataURL: async () => "data:image/png;base64,AAAA",
    };
    const root = images(["/a.png", "/b.png"]);
    expect(await inlineImages(root, deps, { maxTotalBytes: 4 * MB })).toEqual({
      inlined: 1,
      failed: 1,
    });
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
