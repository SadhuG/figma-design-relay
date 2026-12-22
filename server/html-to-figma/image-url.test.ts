import { describe, expect, test } from "bun:test";
import { shownImageUrl, type PictureSource, type ShownImage } from "./image-url";

const BASE = "https://example.com/blog/";
const img = (over: Partial<ShownImage> = {}, sources: PictureSource[] = []): ShownImage => ({
  src: "https://example.com/fallback.png",
  currentSrc: "",
  baseURI: BASE,
  sources,
  ...over,
});
const source = (srcset: string, type = "", media = ""): PictureSource => ({ srcset, type, media });
const wide = (media: string) => media === "(min-width: 600px)";

describe("shownImageUrl", () => {
  test("the image the browser chose, else src", () => {
    const shown = img({ currentSrc: "https://example.com/blog/wide.png" }, [source("wide.png")]);
    expect(shownImageUrl(shown, wide)).toBe("https://example.com/blog/wide.png");
    expect(shownImageUrl(img(), wide)).toBe("https://example.com/fallback.png");
    expect(shownImageUrl(img({ src: "" }), wide)).toBe("");
  });

  test("an AVIF or SVG source gives way to the page's next usable source for this width", () => {
    for (const type of ["image/avif", "image/svg+xml"]) {
      const shown = img({ currentSrc: "https://cdn.example.com/1" }, [
        source("https://cdn.example.com/1", type),
        source("small.webp", "image/webp", "(max-width: 599px)"),
        source("wide-1x.webp 1x, wide-2x.webp 2x", "image/webp", "(min-width: 600px)"),
      ]);
      expect(shownImageUrl(shown, wide)).toBe("https://example.com/blog/wide-2x.webp");
    }
  });

  test("with no usable source it falls back to src, and to the shown image when src is no better", () => {
    const currentSrc = "https://example.com/blog/a.avif?w=2";
    expect(shownImageUrl(img({ currentSrc }, [source("a.avif?w=2")]), wide)).toBe(
      "https://example.com/fallback.png"
    );
    expect(shownImageUrl(img({ currentSrc, src: "" }), wide)).toBe(currentSrc);
    expect(shownImageUrl(img({ currentSrc, src: "https://example.com/b.avif" }), wide)).toBe(
      currentSrc
    );
  });

  test("a data: url in a srcset is read whole", () => {
    const shown = img({ currentSrc: "data:image/avif;base64,AAAA" }, [
      source("data:image/avif;base64,AAAA", "image/avif"),
      source("data:image/webp;base64,BBBB 2x", "image/webp"),
    ]);
    expect(shownImageUrl(shown, wide)).toBe("data:image/webp;base64,BBBB");
  });
});
