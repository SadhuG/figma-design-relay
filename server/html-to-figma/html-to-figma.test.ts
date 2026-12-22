import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { htmlToFigma } from "./browser/html-to-figma";
import { setContext } from "./browser/utils";

// A minimal fake DOM: just enough of Element, getComputedStyle, TreeWalker and the pseudo-element
// measuring span for the real htmlToFigma → mapDOM → removeMeta → position pass to run in bun.

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

type Styles = Record<string, string>;

const DEFAULT_STYLE: Styles = {
  opacity: "1",
  display: "block",
  visibility: "visible",
  overflow: "visible",
  position: "static",
  zIndex: "auto",
  backgroundColor: "rgba(0, 0, 0, 0)",
  backgroundImage: "none",
  border: "0px none rgb(0, 0, 0)",
  borderTop: "0px none rgb(0, 0, 0)",
  borderRight: "0px none rgb(0, 0, 0)",
  borderBottom: "0px none rgb(0, 0, 0)",
  borderLeft: "0px none rgb(0, 0, 0)",
  boxShadow: "none",
  transform: "none",
  content: "none",
  width: "auto",
  height: "auto",
};

const toClientRect = (r: Rect) => ({
  ...r,
  x: r.left,
  y: r.top,
  right: r.left + r.width,
  bottom: r.top + r.height,
});

class FakeElement {
  nodeType = 1;
  parentElement: FakeElement | null = null;
  childNodes: FakeElement[] = [];
  style = { display: "", setProperty() {} };
  constructor(
    public rect: Rect,
    public styles: Record<string, Styles> = {},
    children: FakeElement[] = []
  ) {
    for (const child of children) {
      child.parentElement = this;
      this.childNodes.push(child);
    }
  }
  getBoundingClientRect() {
    return toClientRect(this.rect);
  }
  querySelectorAll() {
    return [];
  }
  prepend() {}
  append() {}
  removeChild() {}
  setAttribute() {}
  removeAttribute() {}
}

class Unused {}

/** The <style> host getBoundingClientRectPseudo borrows while it measures. */
const fakeHead = { appendChild() {}, removeChild() {} };

let pseudoRect: Rect = { left: 0, top: 0, width: 0, height: 0 };

const fakeWindow = {
  getComputedStyle: (el: FakeElement, pseudo?: string) => {
    const own = { ...DEFAULT_STYLE, ...(el.styles[pseudo ?? "self"] ?? {}) };
    return { overflowX: own.overflow, overflowY: own.overflow, ...own, length: 0 };
  },
  document: {
    createTreeWalker(root: FakeElement) {
      const order: FakeElement[] = [];
      const visit = (n: FakeElement) => {
        order.push(n);
        n.childNodes.forEach(visit);
      };
      visit(root);
      let index = 0;
      return {
        currentNode: root,
        nextNode: () => order[++index] ?? null,
      };
    },
    // getBoundingClientRectPseudo measures a ::before/::after with a copied span
    createElement: () => ({ style: {}, getBoundingClientRect: () => toClientRect(pseudoRect) }),
    head: fakeHead,
  },
  HTMLInputElement: Unused,
  HTMLTextAreaElement: Unused,
  HTMLPictureElement: Unused,
  HTMLImageElement: Unused,
  HTMLVideoElement: Unused,
  SVGSVGElement: Unused,
  SVGElement: Unused,
  HTMLElement: FakeElement,
};

const globals = globalThis as Record<string, unknown>;
const saved = { Node: globals.Node, NodeFilter: globals.NodeFilter };

beforeAll(() => {
  globals.Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };
  globals.NodeFilter = { SHOW_ALL: 0xffffffff, SHOW_TEXT: 4 };
  setContext(fakeWindow as unknown as Window);
});

afterAll(() => {
  globals.Node = saved.Node;
  globals.NodeFilter = saved.NodeFilter;
});

type Layer = Record<string, unknown> & { children?: Layer[] };

describe("htmlToFigma's mapDOM wiring", () => {
  test("children come out top-most first and the root carries the relay fields", () => {
    pseudoRect = { left: 170, top: 10, width: 40, height: 20 };
    const raised = new FakeElement(
      { left: 10, top: 10, width: 50, height: 50 },
      { self: { backgroundColor: "rgb(255, 0, 0)", zIndex: "2", transform: "rotate(45deg)" } }
    );
    const later = new FakeElement(
      { left: 30, top: 30, width: 50, height: 50 },
      { self: { backgroundColor: "rgb(0, 0, 255)" } }
    );
    const parent = new FakeElement(
      { left: 10, top: 10, width: 200, height: 100 },
      {
        self: {
          backgroundColor: "rgb(240, 240, 240)",
          border: "",
          borderLeft: "3px solid rgb(255, 0, 0)",
        },
        before: { content: '"New"', backgroundColor: "rgb(255, 255, 0)" },
      },
      [raised, later]
    );
    new FakeElement({ left: 0, top: 0, width: 800, height: 600 }, {}, [parent]);

    const root = htmlToFigma(parent as unknown as HTMLElement) as Layer;
    const children = root.children ?? [];
    const colour = (layer: Layer) => {
      const fill = (layer.fills as { color?: { r: number; g: number; b: number } }[])?.[0];
      return fill?.color ? [fill.color.r, fill.color.g, fill.color.b].join(",") : "";
    };

    // z-index 2 beats DOM order; then the later sibling, ::before, and the border pins lowest
    expect(children.map((c) => (c.name as string) ?? colour(c))).toEqual([
      "1,0,0",
      "0,0,1",
      "::before",
      "::borders",
    ]);
    expect(root).toMatchObject({
      type: "FRAME",
      relaySerializer: 1,
      relaySkipped: { transform: 1, "pseudo-element": 1 },
    });
    // removeMeta stripped the meta fields at every level
    for (const layer of [root, ...children]) {
      for (const key of ["ref", "zIndex", "before", "after", "borders", "textValue"]) {
        expect(key in layer).toBe(false);
      }
    }
    // the position pass made children relative to the root
    expect(children[0]).toMatchObject({ x: 0, y: 0 });
    expect(children[1]).toMatchObject({ x: 20, y: 20 });
    expect(children[2]).toMatchObject({ x: 160, y: 0 });
    expect(children[3].children?.[0]).toMatchObject({ x: 0, y: 0, width: 3, height: 100 });
  });

  test("a wrapper with no box of its own (display: contents) keeps its children", () => {
    const box = (left: number, color: string) =>
      new FakeElement(
        { left, top: 20, width: 40, height: 20 },
        { self: { backgroundColor: color } }
      );
    const none = { left: 0, top: 0, width: 0, height: 0 };
    const contents = (...children: FakeElement[]) =>
      new FakeElement(none, { self: { display: "contents" } }, children);
    const parent = new FakeElement({ left: 10, top: 10, width: 300, height: 60 }, {}, [
      box(20, "rgb(255, 0, 0)"),
      contents(contents(box(80, "rgb(0, 255, 0)")), box(140, "rgb(0, 0, 255)")),
      new FakeElement(none, { self: { display: "none" } }, [box(200, "rgb(9, 9, 9)")]),
    ]);
    new FakeElement({ left: 0, top: 0, width: 800, height: 600 }, {}, [parent]);

    const root = htmlToFigma(parent as unknown as HTMLElement) as Layer;
    // Top-most first; the child of the hidden wrapper stays out.
    expect(root.children?.map((c) => c.x)).toEqual([130, 70, 10]);
  });

  const NONE: Rect = { left: 0, top: 0, width: 0, height: 0 };
  const red = (left: number, top: number, width = 40) =>
    new FakeElement(
      { left, top, width, height: 24 },
      { self: { backgroundColor: "rgb(255, 0, 0)" } }
    );
  const page = (...children: FakeElement[]) =>
    new FakeElement({ left: 0, top: 0, width: 800, height: 600 }, {}, children);

  test("an exported element with no box of its own keeps every layer in it", () => {
    const root = new FakeElement(NONE, { self: { display: "contents" } }, [
      red(20, 30),
      new FakeElement(NONE, { self: { display: "contents" } }, [red(100, 60)]),
    ]);
    page(root);
    const layer = htmlToFigma(root as unknown as HTMLElement) as Layer;
    expect(layer).toMatchObject({
      type: "FRAME",
      x: 20,
      y: 30,
      width: 120,
      height: 54,
      fills: [],
      clipsContent: false,
      relaySerializer: 1,
    });
    expect(layer.children?.map((c) => [c.x, c.y])).toEqual([
      [80, 30],
      [0, 0],
    ]);

    const single = new FakeElement(NONE, { self: { display: "contents" } }, [red(20, 30)]);
    page(single);
    // One layer needs no frame around it.
    expect(htmlToFigma(single as unknown as HTMLElement)).toMatchObject({ x: 20, width: 40 });
  });

  test("what a zero-size box clips stays out; a boxless wrapper can't clip", () => {
    const clipped = (rect: Partial<Rect>, styles: Styles) =>
      new FakeElement({ ...NONE, ...rect }, { self: { overflow: "hidden", ...styles } }, [
        red(20, 30),
      ]);
    const root = (child: FakeElement) => {
      const el = new FakeElement({ left: 10, top: 10, width: 300, height: 60 }, {}, [child]);
      page(el);
      return (htmlToFigma(el as unknown as HTMLElement) as Layer).children;
    };
    expect(root(clipped({ height: 24 }, {}))).toEqual([]); // width: 0
    expect(root(clipped({ width: 24 }, {}))).toEqual([]); // height: 0
    expect(root(clipped({}, { display: "contents" }))).toHaveLength(1);
    // overflow: clip can apply to one axis and let content out along the other
    const visibleX = { overflow: "visible clip", overflowX: "visible", overflowY: "clip" };
    expect(root(clipped({ height: 24 }, visibleX))).toHaveLength(1);
    expect(root(clipped({ width: 24 }, visibleX))).toEqual([]);
    // absolutely positioned content is clipped only from its positioned ancestor up
    for (const [position, kept] of [
      ["static", 1],
      ["relative", 0],
    ] as const) {
      const badge = red(20, 30);
      badge.styles.self.position = "absolute";
      const wrapper = new FakeElement(NONE, { self: { overflow: "hidden", position } }, [badge]);
      expect(root(wrapper)).toHaveLength(kept);
    }
    // overflow does nothing on an inline box, which is 0 wide when its content is positioned
    expect(root(clipped({ height: 18 }, { display: "inline" }))).toHaveLength(1);
  });
});
