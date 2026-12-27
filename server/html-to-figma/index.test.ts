// The export against a fake page: bun has no DOM.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { htmlToFigma, htmlToFigmaAsync } from "./index";

type Styles = Record<string, string>;
type Box = [left: number, top: number, width: number, height: number];

const DEFAULTS: Styles = {
  ...{ opacity: "1", display: "block", visibility: "visible", overflow: "visible" },
  ...{ position: "static", zIndex: "auto", backgroundColor: "rgba(0, 0, 0, 0)" },
  ...{
    backgroundImage: "none",
    filter: "none",
    border: "0px none rgb(0, 0, 0)",
    boxShadow: "none",
  },
  ...{ borderTop: "", borderRight: "", borderBottom: "", borderLeft: "", content: "none" },
  ...{ width: "auto", height: "auto", marginLeft: "0px", verticalAlign: "baseline" },
  ...{ borderTopLeftRadius: "0px", borderTopRightRadius: "0px", textAlign: "start" },
  ...{ borderBottomLeftRadius: "0px", borderBottomRightRadius: "0px" },
  ...{ color: "rgb(17, 17, 17)", fontSize: "16px", lineHeight: "20px", fontFamily: "Inter" },
  ...{ letterSpacing: "normal", textTransform: "none", textDecoration: "none", fontWeight: "400" },
  ...{ borderLeftWidth: "0px", borderRightWidth: "0px", paddingLeft: "0px", paddingRight: "0px" },
  ...{ paddingTop: "0px", paddingBottom: "0px" },
};
const rectOf = ([left, top, width, height]: Box) => ({
  ...{ left, top, width, height, right: left + width, bottom: top + height },
});

class FakeNode {
  nodeType = 1;
  parentElement: FakeNode | null = null;
  textContent = "";
  attributes: Styles = {};
  styles: Record<string, Styles> = {};
  style: Styles = {};
  children: FakeNode[] = [];
  constructor(
    public box: Box = [0, 0, 0, 0],
    styles: Styles | Record<string, Styles> = {},
    ...children: FakeNode[]
  ) {
    this.styles = ("self" in styles ? styles : { self: styles }) as Record<string, Styles>;
    this.append(...children);
  }
  append(...children: FakeNode[]) {
    for (const child of children) child.parentElement = this;
    this.children.push(...children);
  }
  appendChild = (child: FakeNode) => this.append(child);
  prepend(child: FakeNode) {
    this.append(child);
    this.children.unshift(this.children.pop()!);
  }
  remove() {
    const siblings = this.parentElement!.children;
    siblings.splice(siblings.indexOf(this), 1);
  }
  setAttribute = (name: string, value: string) => void (this.attributes[name] = value);
  removeAttribute = (name: string) => void delete this.attributes[name];
  querySelectorAll = () => [];
  getBoundingClientRect = () => (this === measuring ? measure(this) : rectOf(this.box));
}
class Input extends FakeNode {}
class Textarea extends FakeNode {}
class Picture extends FakeNode {}
class Image extends FakeNode {}
class Video extends FakeNode {}
class Svg extends FakeNode {}
class SvgRoot extends Svg {}

/** The span standing in for a pseudo-element, and how the page looked when it was measured. */
let measuring: FakeNode;
let pseudoBox: Box;
let seen: Array<{ text: string; index: number; mark: string; sheets: string[]; font: string }>;
let measure: (copy: FakeNode) => ReturnType<typeof rectOf>;
const head = new FakeNode();
let sheetsAdded: number;

const fakes = {
  HTMLElement: { [Symbol.hasInstance]: (node: FakeNode) => node.nodeType === 1 },
  ...{ HTMLInputElement: Input, HTMLTextAreaElement: Textarea },
  ...{ HTMLPictureElement: Picture, HTMLImageElement: Image, HTMLVideoElement: Video },
  ...{ SVGElement: Svg, SVGSVGElement: SvgRoot, Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 } },
  window: { matchMedia: () => ({ matches: true }) },
  getComputedStyle: (el: FakeNode, pseudo = "self") => {
    const own: Styles = { ...DEFAULTS, ...el.styles[pseudo] };
    return Object.assign(
      ["font-weight"],
      { overflowX: own.overflow, overflowY: own.overflow },
      own,
      {
        getPropertyValue: () => own.fontWeight,
      }
    );
  },
  document: {
    head: Object.assign(head, {
      appendChild: (sheet: FakeNode) => {
        sheetsAdded++;
        head.append(sheet);
      },
    }),
    createElement: () => (measuring = new FakeNode()),
    createRange: () => {
      let node: FakeNode;
      return {
        selectNode: (n: FakeNode) => (node = n),
        getBoundingClientRect: () => rectOf(node.box),
      };
    },
    createTreeWalker: (root: FakeNode) => {
      const flat = (node: FakeNode): FakeNode[] => [node, ...node.children.flatMap(flat)];
      const nodes = flat(root).slice(1).values();
      return { nextNode: () => nodes.next().value ?? null };
    },
    querySelector: () => null,
  },
};
const saved = Object.keys(fakes).map((key) => [key, (globalThis as any)[key]]);
beforeAll(() => void Object.assign(globalThis, fakes));
afterAll(() => void Object.assign(globalThis, Object.fromEntries(saved)));
beforeEach(() => {
  [pseudoBox, seen, sheetsAdded] = [[170, 10, 40, 20], [], 0];
  measure = (copy) => {
    const parent = copy.parentElement!;
    seen.push({
      text: copy.textContent,
      index: parent.children.indexOf(copy),
      mark: parent.attributes["data-relay-measure"],
      sheets: head.children.map((sheet) => sheet.textContent),
      font: copy.style["font-weight"],
    });
    return rectOf(pseudoBox);
  };
});

const text = (content: string, box: Box = [10, 20, 100, 20]) =>
  Object.assign(new FakeNode(box), { nodeType: 3, textContent: content });
const box = (left: number, top: number, styles: Styles = {}) =>
  new FakeNode([left, top, 40, 24], { backgroundColor: "rgb(255, 0, 0)", ...styles });
/** Exports an element that sits in a page body. */
const exported = (el: FakeNode, body: Styles = {}): any => {
  new FakeNode([0, 0, 800, 600], body, el);
  return htmlToFigma(el as any);
};
const layerOf = (styles: Styles, parent: Styles = {}, el = new FakeNode([10, 10, 100, 40])) => {
  el.styles = { self: styles };
  return exported(new FakeNode([0, 0, 300, 100], parent, el)).children[0];
};

describe("the layer tree", () => {
  test("children come out top-most first, relative to their parent, with the relay's fields", () => {
    const parent = new FakeNode(
      [10, 10, 200, 100],
      {
        self: { borderLeft: "3px solid rgb(255, 0, 0)" },
        before: { content: '"New"', backgroundColor: "rgb(255, 255, 0)" },
        after: { content: '""' },
      },
      box(10, 10, { zIndex: "2", transform: "rotate(45deg)" }),
      box(30, 30),
      box(35, 30, { zIndex: "-1" }),
      box(40, 30)
    );
    const root = exported(parent);
    // z-index beats DOM order; within a tie ::after, children (later first), ::before, borders.
    expect(root.children.map((c: any) => [c.name ?? "", c.x, c.y])).toEqual([
      ...[
        ["", 0, 0],
        ["::after", 160, 0],
        ["", 30, 20],
        ["", 20, 20],
      ],
      ...[
        ["::before", 160, 0],
        ["::borders", 0, 0],
        ["", 25, 20],
      ],
    ]);
    expect(root).toMatchObject({ type: "FRAME", x: 10, y: 10, relaySerializer: 1 });
    expect(root.relaySkipped).toEqual({ transform: 1, "pseudo-element": 1 });
    expect(Object.keys(root).sort()).toEqual([
      ...["children", "clipsContent", "constraints", "fills", "height", "opacity"],
      ...["relaySerializer", "relaySkipped", "type", "width", "x", "y"],
    ]);
  });

  const contents = { display: "contents" };
  test("an element with no box keeps its children, unless it is hidden", () => {
    const wrap = (styles: Styles, ...children: FakeNode[]) =>
      new FakeNode(undefined, styles, ...children);
    const root = exported(
      new FakeNode(
        [10, 10, 300, 60],
        {},
        box(20, 20),
        wrap(contents, wrap(contents, box(80, 20)), box(140, 20)),
        wrap({ display: "none" }, box(200, 20))
      )
    );
    expect(root.children.map((c: any) => c.x)).toEqual([130, 70, 10]);

    // An exported element that is no layer itself: a frame around several, none around one.
    const several = exported(wrap(contents, box(20, 30), wrap(contents, box(100, 60))));
    expect(several).toMatchObject({ x: 20, y: 30, width: 120, height: 54, fills: [] });
    expect(several).toMatchObject({ constraints: { horizontal: "SCALE" }, relaySerializer: 1 });
    expect(several.children.map((c: any) => [c.x, c.y])).toEqual([
      [80, 30],
      [0, 0],
    ]);
    expect(exported(wrap(contents, box(20, 30)))).toMatchObject({ x: 20, width: 40 });
    expect(exported(wrap(contents))).toEqual([]);
  });

  const visibleX = { overflow: "visible clip", overflowX: "visible", overflowY: "clip" };
  test.each<[string, Box, Styles, Styles, number]>([
    ["0 wide", [0, 0, 0, 24], {}, {}, 0],
    ["0 high", [0, 0, 24, 0], {}, {}, 0],
    ["boxless", [0, 0, 0, 0], contents, {}, 1],
    // overflow: clip can apply to one axis and let content out along the other
    ["0 wide, clipping only down", [0, 0, 0, 24], visibleX, {}, 1],
    ["0 high, clipping down", [0, 0, 24, 0], visibleX, {}, 0],
    // absolutely positioned content is clipped only from its positioned ancestor up
    ["static around absolute", [0, 0, 0, 0], {}, { position: "absolute" }, 1],
    [
      "relative around absolute",
      [0, 0, 0, 0],
      { position: "relative" },
      { position: "absolute" },
      0,
    ],
    ["inline, 0 wide", [0, 0, 0, 18], { display: "inline" }, {}, 1],
  ])("what an overflow: hidden box clips stays out: %s", (_name, size, styles, child, kept) => {
    const clip = new FakeNode(size, { overflow: "hidden", ...styles }, box(20, 30, child));
    expect(exported(new FakeNode([10, 10, 300, 60], {}, clip)).children).toHaveLength(kept);
  });

  test.each([{ opacity: "0" }, { visibility: "hidden" }, { display: "none" }])(
    "%p hides an element",
    (styles) => {
      expect(
        exported(new FakeNode([0, 0, 9, 9], {}, box(1, 1, styles as Styles))).children
      ).toEqual([]);
    }
  );
});

describe("one element's layer", () => {
  const red = { type: "SOLID", color: { r: 1, g: 0, b: 0 }, opacity: 1 };

  test("carries its fill, border, corners and opacity", () => {
    const styles = {
      backgroundColor: "rgba(255, 0, 0, 0.5)",
      border: "1.6px solid rgb(255, 0, 0)",
    };
    const corners = { borderTopLeftRadius: "8px", borderBottomRightRadius: "50%" };
    const layer = layerOf({ ...styles, ...corners, opacity: "0.5", overflow: "hidden" });
    expect(layer).toEqual({
      ...{ type: "FRAME", x: 10, y: 10, width: 100, height: 40, children: [], opacity: 0.5 },
      ...{ fills: [{ ...red, opacity: 0.5 }], strokes: [red], strokeWeight: 2, clipsContent: true },
      ...{ topLeftRadius: 8, bottomRightRadius: 20 },
      constraints: { horizontal: "SCALE", vertical: "MIN" },
    });
  });

  test("draws borders that differ by side as pins under everything", () => {
    const side = "3.5px solid rgb(255, 0, 0)";
    const none = "0px none rgb(0, 0, 0)";
    const styles = { borderTop: side, borderLeft: side, borderRight: side, borderBottom: side };
    const [frame] = layerOf(styles).children;
    expect(frame).toMatchObject({ name: "::borders", type: "FRAME", fills: [], x: 0, width: 100 });
    expect(frame.children.map((c: any) => [c.x, c.y, c.width, c.height])).toEqual([
      ...[
        [0, -3.5, 100, 3.5],
        [0, 0, 3.5, 40],
        [96.5, 0, 3.5, 40],
        [0, 40, 100, 3.5],
      ],
    ]);
    expect(frame.children[0]).toMatchObject({ type: "RECTANGLE", fills: [red] });
    expect(layerOf({ ...styles, borderTop: none }).children[0].children).toHaveLength(3);
    expect(layerOf({ borderLeft: none }).children).toEqual([]);
  });

  test("a shadow's spread needs a frame that clips", () => {
    expect(layerOf({ boxShadow: "rgb(0, 0, 0) 0px 1px 2px 0px" })).toMatchObject({
      clipsContent: false,
      effects: [{ radius: 2, spread: 0 }],
    });
    expect(layerOf({ boxShadow: "rgb(0, 0, 0) 0px 1px 2px 3px" }).clipsContent).toBe(true);
  });

  test("background, <img> and <video> images become fills", () => {
    const image = { type: "IMAGE", scaleMode: "FILL", imageHash: null };
    const background = { backgroundImage: 'url("https://x.com/b.png")', backgroundSize: "contain" };
    const own = { src: "https://x.com/a.png", currentSrc: "", baseURI: "https://x.com" };
    const img = Object.assign(new Image([0, 0, 9, 9]), own);
    expect(layerOf(background, {}, img).fills).toEqual([
      { ...image, url: "https://x.com/b.png", scaleMode: "FIT" },
      { ...image, url: "https://x.com/a.png" },
    ]);
    const video = Object.assign(new Video([0, 0, 9, 9]), { poster: "https://x.com/p.png" });
    expect(layerOf({ objectFit: "contain" }, {}, video).fills[0]).toMatchObject({
      scaleMode: "FIT",
    });
    expect(layerOf({ backgroundImage: "url(data:image/png;base64,AA)" }).fills[0].url).toBe(
      "data:image/png;base64,AA"
    );
    // A <picture> is no layer; its <img> takes the source the browser chose.
    const sources = [{ srcset: "https://x.com/w.webp", type: "", media: "" }];
    const chosen = Object.assign(new Image([0, 0, 9, 9]), own, { currentSrc: sources[0].srcset });
    const picture = Object.assign(new Picture([0, 0, 9, 9], {}, chosen), {
      querySelectorAll: () => sources,
    });
    expect(layerOf({}, {}, picture).fills).toEqual([{ ...image, url: "https://x.com/w.webp" }]);
  });

  test("an svg keeps its markup in colours Figma reads; its parts are no layers", () => {
    const svg = Object.assign(new SvgRoot([1, 2, 9, 9], {}, new Svg([1, 1, 5, 5])), {
      outerHTML: '<svg width="9"><path stroke="currentColor"/></svg>',
    });
    const layer = layerOf({ fill: "rgb(255, 0, 0)" }, {}, svg);
    expect(layer).toEqual({
      ...{ type: "SVG", x: 1, y: 2, width: 9, height: 9 },
      svg: '<svg width="9" fill="#ff0000"><path stroke="#111111"/></svg>',
      constraints: { horizontal: "CENTER", vertical: "MIN" },
    });
  });
});

describe("text", () => {
  const textOf = (styles: Styles, node = text("  Hello \n world ")) =>
    exported(new FakeNode([0, 0, 300, 100], styles, node)).children[0];

  test("a text node carries its parent's type style", () => {
    const styles = { fontWeight: "600", letterSpacing: "1px", textTransform: "uppercase" };
    const layer = textOf({ ...styles, textAlign: "center", textDecoration: "underline" });
    const colour = { r: 17 / 255, g: 17 / 255, b: 17 / 255 };
    expect(layer).toEqual({
      ...{ type: "TEXT", x: 10, y: 20, width: 100, height: 20, characters: "Hello world" },
      ...{ fontFamily: "Inter", fontSize: 16, fontWeight: 600, textCase: "UPPER" },
      ...{ letterSpacing: { unit: "PIXELS", value: 1 }, lineHeight: { unit: "PIXELS", value: 20 } },
      ...{ textAlignHorizontal: "CENTER", textDecoration: "UNDERLINE" },
      fills: [{ type: "SOLID", color: colour, opacity: 1, blendMode: "NORMAL", visible: true }],
      constraints: { horizontal: "CENTER", vertical: "MIN" },
    });
    expect(textOf({ fontWeight: "" })).not.toHaveProperty("fontWeight");
    expect(exported(new FakeNode([0, 0, 9, 9], {}, text("  "))).children).toEqual([]);
  });

  test("a line taller than its glyphs is centred on them, 1.2 times the size by default", () => {
    expect(textOf({ lineHeight: "30px" })).toMatchObject({ y: 15, height: 30 });
    const normal = textOf({ lineHeight: "normal", fontSize: "21px" });
    expect(normal.lineHeight.value).toBe(25);
  });

  test("an input shows its value, or its placeholder in grey, inside its padding", () => {
    const styles = {
      ...{ height: "40px", lineHeight: "normal", borderLeftWidth: "1px", borderRightWidth: "2px" },
      ...{ paddingLeft: "8px", paddingRight: "6px", paddingTop: "4px", paddingBottom: "3px" },
    };
    const fake = (value: string) =>
      Object.assign(new Input([10, 10, 100, 40]), { value, placeholder: "Type" });
    const [typed] = layerOf(styles, {}, fake("Ada")).children;
    expect(typed).toMatchObject({ characters: "Ada", x: 9, y: 4, width: 92, height: 33 });
    expect(typed.lineHeight.value).toBe(40);
    const [hint] = layerOf(styles, {}, fake("")).children;
    expect([hint.characters, hint.fills[0].color.r]).toEqual(["Type", 178 / 255]);
  });

  test("a text-shadow is counted once per text layer", () => {
    const styles = { textShadow: "red 1px 1px" };
    const root = exported(new FakeNode([0, 0, 99, 99], styles, text("a"), text("b")));
    expect(root.relaySkipped).toEqual({ "text-shadow": 2 });
  });
});

describe("constraints", () => {
  const flex = { display: "flex", flexDirection: "row", justifyContent: "normal", alignItems: "" };
  const column = { ...flex, flexDirection: "column" };
  const inline = { display: "inline-block" };
  test.each<[string, Styles, Styles, string, string]>([
    ["plain", {}, {}, "SCALE", "MIN"],
    ["auto margins", { marginLeft: "auto", marginRight: "auto" }, {}, "CENTER", "MIN"],
    ["pushed right and down", { marginLeft: "auto", marginTop: "auto" }, {}, "MAX", "MAX"],
    [
      "centred inline",
      { ...inline, verticalAlign: "middle" },
      { textAlign: "center" },
      "CENTER",
      "CENTER",
    ],
    ["right inline", { ...inline, verticalAlign: "bottom" }, { textAlign: "right" }, "MAX", "MAX"],
    ["block in centred text", {}, { textAlign: "center" }, "SCALE", "MIN"],
    [
      "flex row",
      {},
      { ...flex, justifyContent: "center", alignItems: "flex-end" },
      "CENTER",
      "MAX",
    ],
    [
      "flex column",
      {},
      { ...column, justifyContent: "center", alignItems: "flex-end" },
      "MAX",
      "CENTER",
    ],
    [
      "flex row, reversed",
      {},
      { ...flex, flexDirection: "row-reverse", justifyContent: "center" },
      "SCALE",
      "MIN",
    ],
  ])("%s", (_name, styles, parent, horizontal, vertical) => {
    expect(layerOf(styles, parent).constraints).toEqual({ horizontal, vertical });
  });

  test("data says what is positioned, fixed in size or shrunk to its content", () => {
    expect(layerOf({ position: "absolute", width: "9px", height: "9px" }).data).toEqual({
      ...{ position: "absolute", widthType: "fixed", heightType: "fixed" },
    });
    expect(layerOf({ ...inline, width: "9px" }).data).toEqual({ widthType: "shrink" });
  });
});

describe("pseudo-elements", () => {
  const RULE =
    '[data-relay-measure="before"]::before, [data-relay-measure="after"]::after { content: none !important; }';
  const badge = () =>
    new FakeNode(
      [0, 0, 90, 20],
      {
        self: {},
        before: { content: '"NEW"', fontWeight: "700" },
        after: { content: "counter(n)" },
      },
      text("Label")
    );

  test("are measured with their text, in place, while the real one is switched off", () => {
    const el = badge();
    exported(new FakeNode([0, 0, 99, 99], {}, el, badge()));
    // One stylesheet serves the whole export.
    expect(seen.slice(0, 2)).toEqual([
      { text: "NEW", index: 0, mark: "before", sheets: [RULE], font: "700" },
      { text: "", index: 1, mark: "after", sheets: [RULE], font: "400" },
    ]);
    expect([seen.length, sheetsAdded]).toEqual([4, 1]);
    expect([el.children.length, el.attributes, head.children]).toEqual([1, {}, []]);
  });

  test("leave the page as it was when measuring throws", () => {
    const el = badge();
    measure = () => {
      throw new Error("layout failed");
    };
    expect(() => exported(el)).toThrow("layout failed");
    expect([el.children.length, el.attributes, head.children]).toEqual([1, {}, []]);
  });

  test("one that produced no box is counted as skipped", () => {
    pseudoBox = [0, 0, 0, 0];
    const root = exported(badge());
    expect(root.children.map((c: any) => c.type)).toEqual(["TEXT"]);
    expect(root.relaySkipped).toEqual({ "pseudo-element": 2 });
  });
});

test("<use> is replaced by its symbol; a selector that matches nothing is an error", () => {
  const use = { href: { baseVal: "#icon" }, outerHTML: "<use/>" };
  const el = Object.assign(box(0, 0), { querySelectorAll: () => [use] });
  document.querySelector = ((selector: string) =>
    selector === "#icon" ? { innerHTML: "<path/>" } : null) as any;
  exported(el);
  expect(use.outerHTML).toBe("<path/>");
  expect(() => htmlToFigma("#nope")).toThrow("Element not found");
});

test("htmlToFigmaAsync embeds the images unless told not to", async () => {
  const own = "data:image/png;base64,AAAA";
  const el = box(0, 0, { backgroundImage: `url(${own})` });
  new FakeNode([0, 0, 9, 9], {}, el);
  expect(await htmlToFigmaAsync(el as any)).toMatchObject({ relayInlineImages: { r0: own } });
  const plain: any = await htmlToFigmaAsync(el as any, { inlineImages: false });
  expect(plain.fills[1].url).toBe(own);
  expect((globalThis as any).htmlFigma).toEqual({ htmlToFigma, htmlToFigmaAsync });
});
