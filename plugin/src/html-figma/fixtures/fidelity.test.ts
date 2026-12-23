// The fidelity fixture: fidelity.html exported in a real browser with the relay's serializer
// (fidelity.json), checked as JSON and imported through the Figma half with a fake `figma`.
import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { addLayerToFrame } from "../figma";
import { HtmlImport } from "../figma/images";
import { takeRelayFields } from "../../main/html-import";

const previousFigma = globalThis.figma;
afterEach(() => {
  globalThis.figma = previousFigma;
});

type Layer = Record<string, any>;

const fixture = (name: string) => readFileSync(new URL(`./${name}`, import.meta.url));
/** A fresh copy each time: the Figma half reverses children arrays in place. */
const loadJson = (): Layer => JSON.parse(fixture("fidelity.json").toString());

const rgb = (paint?: Layer) =>
  paint?.type === "SOLID"
    ? [paint.color.r, paint.color.g, paint.color.b].map((v) => Math.round(v * 255)).join(",")
    : undefined;
const flat = (root: Layer): Layer[] => [root, ...(root.children ?? []).flatMap(flat)];
const images = (root: Layer) =>
  flat(root).flatMap((layer) => (layer.fills ?? []).filter((f: Layer) => f.type === "IMAGE"));
/** The one layer whose solid fill is `colour` ("r,g,b"); each fixture section has its own. */
const byFill = (root: Layer, colour: string): Layer => {
  const found = flat(root).filter((l) => (l.fills ?? []).some((f: Layer) => rgb(f) === colour));
  expect(found).toHaveLength(1);
  return found[0];
};
const childColours = (root: Layer, section: string) =>
  byFill(root, section).children.map((child: Layer) => rgb(child.fills?.[0]));

const Z_STACK = "230,230,250";
const EQUAL_Z = "230,250,230";
const [BLUE_Z2, RED_Z1, EARLIER_GREEN, LATER_ORANGE] = [
  "0,0,255",
  "255,0,0",
  "0,128,0",
  "255,165,0",
];

test("the export keeps weights, paint order, image urls and hex SVG colours", () => {
  const root = loadJson();
  expect(root.relaySerializer).toBe(1);
  expect(root.relaySkipped).toEqual({ gradient: 1, "pseudo-element": 1, transform: 1 });
  const weight = (text: string) => flat(root).find((l) => l.characters === text)?.fontWeight;
  expect(
    ["Weight 400", "Weight 500", "Weight 600", "Weight 700", "bold words"].map(weight)
  ).toEqual([400, 500, 600, 700, 700]);
  // Children are listed top-most first: by z-index, then later DOM siblings.
  expect(childColours(root, Z_STACK)).toEqual([BLUE_Z2, RED_Z1]);
  expect(childColours(root, EQUAL_Z)).toEqual([LATER_ORANGE, EARLIER_GREEN]);
  // The polygon's rgb() fill and the icon's currentColor, which the section sets.
  const svgs = flat(root).flatMap((layer) => (layer.type === "SVG" ? [layer.svg as string] : []));
  expect(svgs).toHaveLength(2);
  expect(svgs.join()).toContain('<polygon points="24,4 44,44 4,44" fill="#ff8000"');
  expect(svgs.join()).toContain('stroke="#c82878"');
  expect(svgs.join()).not.toMatch(/rgba?\(|currentColor/i);
  // A file:// page is not fetched in the page; the relay loads the file when it imports.
  const urls = images(root).map((fill) => fill.url.replace(/base64,.*/, "base64"));
  expect(urls.sort()).toEqual(["data:image/png;base64", "fidelity.png", "fidelity.png"]);
});

test("a ::before box sits where it renders, before the label, at its text's width", () => {
  const holders = flat(loadJson()).filter((layer) =>
    layer.children?.some((child: Layer) => child.name === "::before")
  );
  expect(holders).toHaveLength(1);
  const named = (match: Layer) =>
    holders[0].children.find((child: Layer) =>
      Object.entries(match).every(([key, value]) => child[key] === value)
    );
  const before = named({ name: "::before" });
  // In Chromium the badge's "NEW" starts after the 8 px padding, 45.3 px wide; its text is lost.
  expect(before).toMatchObject({ x: 8, y: 4, width: 45, height: 17, children: [] });
  expect(rgb(before.fills[0])).toBe("220,0,0");
  // "Label" starts 4 px, its margin, after it.
  expect(named({ characters: "Label" }).x).toBe(before.x + before.width + 4);
});

test("a wrapped paragraph of mixed inline text comes out as one text layer per run", () => {
  // Recorded, not fixed: a run that wraps gets the box of both lines, starting at the left edge.
  const runs = flat(byFill(loadJson(), "245,240,255").children[0]).filter((l) => l.type === "TEXT");
  const height = Object.fromEntries(runs.map((run) => [run.characters, run.height]));
  expect(Object.keys(height).sort()).toEqual([
    "Plain text runs into",
    "and then a",
    "before it wraps onto more lines.",
    "bold words",
    "coloured span",
  ]);
  expect(height["bold words"]).toBeGreaterThan(height["Plain text runs into"]);
});

/** A Figma-ish node: children bottom-most first, and fills refused like Figma refuses them. */
class FakeNode {
  children: FakeNode[] = [];
  private paints: Layer[] = [];
  constructor(public type: string) {}
  appendChild(child: FakeNode) {
    this.children.push(child);
  }
  resize(width: number, height: number) {
    Object.assign(this, { width, height });
  }
  getSharedPluginData = () => "";
  setSharedPluginData() {}
  get fills() {
    return this.paints;
  }
  set fills(value: Layer[]) {
    for (const paint of value.filter(({ type }) => type === "IMAGE")) {
      expect(Object.keys(paint).sort()).toEqual(["imageHash", "scaleMode", "type"]);
      expect(paint.imageHash).toBeString();
    }
    this.paints = structuredClone(value);
  }
}

const importFixture = async (root: Layer) => {
  const uploads: number[] = [];
  const svgs: string[] = [];
  globalThis.figma = {
    createFrame: () => new FakeNode("FRAME"),
    createRectangle: () => new FakeNode("RECTANGLE"),
    createText: () => new FakeNode("TEXT"),
    createNodeFromSvg: (svg: string) => (svgs.push(svg), new FakeNode("FRAME")),
    base64Decode: (text: string) => new Uint8Array(Buffer.from(text, "base64")),
    createImage: ({ length }: Uint8Array) => {
      uploads.push(length);
      return { hash: `hash-${length}`, getSizeAsync: async () => ({ width: 1, height: 1 }) };
    },
    listAvailableFontsAsync: async () =>
      ["Regular", "Medium", "SemiBold", "Bold"].map((style) => ({
        fontName: { family: "Arial", style },
      })),
    loadFontAsync: async () => {},
  } as never;
  const run = new HtmlImport(undefined, takeRelayFields(root).images);
  const wrapper = new FakeNode("FRAME");
  let rendered = 0;
  await addLayerToFrame(root, wrapper as never, run, () => rendered++);
  return { wrapper, run, rendered, uploads: uploads.sort((a, b) => a - b), svgs };
};

test("imported with the relay's images, the page keeps its order, pictures, weights and SVGs", async () => {
  // What the relay's server does before sending: each distinct url's bytes once, in one table.
  const root = loadJson();
  const bytes = new Map<string, Buffer>();
  for (const fill of images(root)) {
    const [, data] = fill.url.split("base64,");
    bytes.set(fill.url, data ? Buffer.from(data, "base64") : fixture(fill.url));
    fill.relayImageRef = fill.url;
    delete fill.url;
  }
  root.relayImages = Object.fromEntries([...bytes].map(([url, b]) => [url, b.toString("base64")]));

  const { wrapper, run, rendered, uploads, svgs } = await importFixture(root);
  expect(rendered).toBe(flat(loadJson()).length);
  // Figma lists children bottom-most first: the last one paints on top.
  expect(childColours(wrapper, Z_STACK)).toEqual([RED_Z1, BLUE_Z2]);
  expect(childColours(wrapper, EQUAL_Z)).toEqual([EARLIER_GREEN, LATER_ORANGE]);
  // Three fills, two pictures: each uploads once.
  expect(images(wrapper)).toHaveLength(3);
  expect(uploads).toEqual([...bytes.values()].map((b) => b.length).sort((a, b) => a - b));
  expect(run.imagesDropped).toBe(0);
  const style = (text: string) => flat(wrapper).find((n) => n.characters === text)?.fontName.style;
  expect(["Weight 400", "Weight 500", "Weight 600", "Weight 700"].map(style)).toEqual([
    "Regular",
    "Medium",
    "SemiBold",
    "Bold",
  ]);
  expect(svgs).toHaveLength(2);
});

test("imported without the relay's images, the url fills are dropped and counted", async () => {
  const { wrapper, run, uploads } = await importFixture(loadJson());
  expect([uploads.length, images(wrapper).length, run.imagesDropped]).toEqual([0, 0, 3]);
});
