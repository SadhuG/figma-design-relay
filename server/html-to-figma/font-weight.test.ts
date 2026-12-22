import { describe, expect, test } from "bun:test";
import { setContext } from "./browser/utils";
import { textToFigma } from "./browser/text-to-figma";
import { parseFontWeight } from "./font-weight";

describe("parseFontWeight", () => {
  test("numbers and keywords", () => {
    expect(parseFontWeight("600")).toBe(600);
    expect(parseFontWeight("450")).toBe(450);
    expect(parseFontWeight("bold")).toBe(700);
    expect(parseFontWeight("normal")).toBe(400);
  });

  test("bolder and lighter follow CSS's relative-weight table", () => {
    expect(parseFontWeight("bolder")).toBe(700); // from the default 400
    expect(parseFontWeight("bolder", 300)).toBe(400);
    expect(parseFontWeight("bolder", 700)).toBe(900);
    expect(parseFontWeight("lighter")).toBe(100); // from the default 400
    expect(parseFontWeight("lighter", 700)).toBe(400);
    expect(parseFontWeight("lighter", 900)).toBe(700);
  });

  test("anything else is unknown", () => {
    expect(parseFontWeight(undefined)).toBeUndefined();
    expect(parseFontWeight("")).toBeUndefined();
    expect(parseFontWeight("heavy")).toBeUndefined();
    expect(parseFontWeight("0")).toBeUndefined();
    expect(parseFontWeight("1200")).toBeUndefined();
  });
});

// textToFigma reads the DOM through the module's `context`; a minimal fake window stands in.
function fakeTextNode(style: Record<string, string>) {
  class FakeElementClass {}
  const fakeWindow = {
    getComputedStyle: () => style,
    document: {
      createRange: () => ({
        selectNode() {},
        detach() {},
        getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 20 }),
      }),
    },
    HTMLInputElement: FakeElementClass,
    HTMLTextAreaElement: FakeElementClass,
    HTMLPictureElement: FakeElementClass,
    HTMLImageElement: FakeElementClass,
    HTMLVideoElement: FakeElementClass,
    SVGSVGElement: FakeElementClass,
    SVGElement: FakeElementClass,
    HTMLElement: FakeElementClass,
  };
  setContext(fakeWindow as unknown as Window);
  const parent = { parentElement: null, getBoundingClientRect: () => ({ height: 20 }) };
  return { textContent: "Hello", parentElement: parent } as unknown as Element;
}

const baseStyle = {
  opacity: "1",
  display: "block",
  visibility: "visible",
  overflow: "visible",
  color: "rgb(17, 17, 17)",
  fontSize: "16px",
  lineHeight: "20px",
  fontFamily: "Inter",
  letterSpacing: "normal",
  textTransform: "none",
  textDecoration: "none",
  textAlign: "start",
};

describe("text layers carry fontWeight", () => {
  test("from the parent's computed font-weight", () => {
    for (const [fontWeight, expected] of [
      ["600", 600],
      ["bold", 700],
      ["normal", 400],
    ] as const) {
      const layer = textToFigma(fakeTextNode({ ...baseStyle, fontWeight }));
      expect(layer?.characters).toBe("Hello");
      expect((layer as { fontWeight?: number }).fontWeight).toBe(expected);
    }
  });

  test("an unreadable weight leaves the field out", () => {
    const layer = textToFigma(fakeTextNode({ ...baseStyle, fontWeight: "" }));
    expect(layer?.characters).toBe("Hello");
    expect(layer && "fontWeight" in layer).toBe(false);
  });
});
