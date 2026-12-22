// The fidelity fixture: fidelity.html exported in a real browser with the relay's serializer
// (fidelity.json), checked as JSON and imported through the Figma half with a fake `figma`.
// The live import in Figma is phase 4d's check.
import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { addLayersToFrame } from "../figma";
import type { RetryTally } from "../figma/images";
import { takeRelayFields } from "../../main/html-import";

const previousFigma = globalThis.figma;
afterEach(() => {
  globalThis.figma = previousFigma;
});

type Layer = Record<string, any> & { children?: Layer[]; fills?: any[] };

const fixture = (name: string) => new URL(`./${name}`, import.meta.url);
/** A fresh copy each time: the Figma half reverses children arrays in place. */
const loadJson = (): Layer => JSON.parse(readFileSync(fixture("fidelity.json"), "utf8"));

const rgb = (paint: any) =>
  paint?.type === "SOLID"
    ? [paint.color.r, paint.color.g, paint.color.b]
        .map((v: number) => Math.round(v * 255))
        .join(",")
    : undefined;

function walk<T extends { children?: T[] }>(root: T, visit: (layer: T) => void) {
  visit(root);
  for (const child of root.children ?? []) walk(child, visit);
}

function all<T extends { children?: T[] }>(root: T, match: (layer: T) => boolean): T[] {
  const out: T[] = [];
  walk(root, (layer) => {
    if (match(layer)) out.push(layer);
  });
  return out;
}

/** The one layer whose solid fill is `colour` ("r,g,b"); each fixture section has its own. */
function byFill<T extends { children?: T[]; fills?: any }>(root: T, colour: string): T {
  const found = all(root, (layer) => (layer.fills ?? []).some((f: any) => rgb(f) === colour));
  expect(found).toHaveLength(1);
  return found[0];
}

const Z_STACK = "230,230,250";
const Z2_BLUE = "0,0,255";
const Z1_RED = "255,0,0";
const EQUAL_Z = "230,250,230";
const EARLIER_GREEN = "0,128,0";
const LATER_ORANGE = "255,165,0";
const childColours = (layer: { children?: any[] }) =>
  (layer.children ?? []).map((child) => rgb(child.fills?.[0]));

// ---- The exported JSON ----

test("the export comes from the relay's serializer and reports what it skipped", () => {
  const root = loadJson();
  expect(root.relaySerializer).toBe(1);
  expect(root.relaySkipped).toEqual({ gradient: 1, "pseudo-element": 1, transform: 1 });
});

test("text layers carry their CSS weights", () => {
  const texts = all(loadJson(), (layer) => layer.type === "TEXT");
  const weightOf = (characters: string) =>
    texts.find((t) => t.characters === characters)?.fontWeight;
  expect(weightOf("Weight 400")).toBe(400);
  expect(weightOf("Weight 500")).toBe(500);
  expect(weightOf("Weight 600")).toBe(600);
  expect(weightOf("Weight 700")).toBe(700);
  expect(weightOf("bold words")).toBe(700);
});

test("children are listed top-most first: z-index, then later DOM siblings", () => {
  const root = loadJson();
  // z-index 2 (first in the DOM) before z-index 1.
  expect(childColours(byFill(root, Z_STACK))).toEqual([Z2_BLUE, Z1_RED]);
  // Equal z-index: the later sibling first.
  expect(childColours(byFill(root, EQUAL_Z))).toEqual([LATER_ORANGE, EARLIER_GREEN]);
});

test("SVG colours arrive as hex: the polygon's rgb() fill and the icon's currentColor", () => {
  const svgs = all(loadJson(), (layer) => layer.type === "SVG").map((layer) => layer.svg as string);
  expect(svgs).toHaveLength(2);
  expect(svgs.some((svg) => svg.includes('<polygon points="24,4 44,44 4,44" fill="#ff8000"'))).toBe(
    true
  );
  // The section's `color: rgb(200, 40, 120)`.
  expect(svgs.some((svg) => svg.includes('stroke="#c82878"'))).toBe(true);
  for (const svg of svgs) expect(svg).not.toMatch(/rgba?\(|currentColor/i);
});

test("images are fills with urls: the data URL, and the file the serializer could not inline", () => {
  const urls = all(loadJson(), (layer) => (layer.fills ?? []).some((f) => f.type === "IMAGE"))
    .flatMap((layer) => layer.fills!.filter((f) => f.type === "IMAGE"))
    .map((fill) => fill.url as string);
  // A file:// page is not fetched in the page; the relay loads the file when it imports.
  expect(urls.filter((url) => url === "fidelity.png")).toHaveLength(2);
  expect(urls.filter((url) => url.startsWith("data:image/png;base64,"))).toHaveLength(1);
});

test("a ::before box sits where it renders, before the label, at its text's width", () => {
  // In Chromium the badge's "NEW" ::before starts after the 8 px padding and is 45.3 px wide;
  // "Label" starts 4 px (its margin) after it. Its text itself is not imported.
  const holders = all(loadJson(), (layer) =>
    (layer.children ?? []).some((child) => child.name === "::before")
  );
  expect(holders).toHaveLength(1);
  const badge = holders[0];
  const before = badge.children!.find((child) => child.name === "::before")!;
  const label = badge.children!.find((child) => child.characters === "Label")!;
  expect(before).toMatchObject({ x: 8, y: 4, width: 45, height: 17 });
  expect(rgb(before.fills![0])).toBe("220,0,0");
  expect(before.children).toEqual([]);
  expect(before.x + before.width + 4).toBe(label.x);
});

test("a wrapped paragraph of mixed inline text comes out as one text layer per run", () => {
  // Recorded, not fixed (the guide's "still needed" item): each run is its own layer, and a run
  // that wraps gets the box of both lines, starting at the left edge.
  const paragraph = byFill(loadJson(), "245,240,255").children![0];
  const runs = all(paragraph, (layer) => layer.type === "TEXT");
  expect(runs.map((run) => run.characters).sort()).toEqual(
    [
      "Plain text runs into",
      "bold words",
      "and then a",
      "coloured span",
      "before it wraps onto more lines.",
    ].sort()
  );
  const bold = runs.find((run) => run.characters === "bold words")!;
  const plain = runs.find((run) => run.characters === "Plain text runs into")!;
  expect(bold.height).toBeGreaterThan(plain.height);
});

// ---- Through the Figma half ----

const BAD_PAINT_KEYS = ["url", "intArr", "bytesBase64", "relayImageRef"];

/** A Figma-ish node: children bottom-most first, and fills refused like Figma refuses them. */
class FakeNode {
  children: FakeNode[] = [];
  parent: FakeNode | null = null;
  x = 0;
  y = 0;
  width = 0;
  height = 0;
  private paints: any[] = [];
  [key: string]: any;
  constructor(
    public type: string,
    private refusals: string[],
    extra: Record<string, unknown> = {}
  ) {
    Object.assign(this, extra);
  }
  appendChild(child: FakeNode) {
    if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1);
    child.parent = this;
    this.children.push(child);
  }
  resize(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
  private shared: Record<string, string> = {};
  getSharedPluginData(namespace: string, key: string) {
    return this.shared[`${namespace}/${key}`] ?? "";
  }
  setSharedPluginData(namespace: string, key: string, value: string) {
    this.shared[`${namespace}/${key}`] = value;
  }
  get fills() {
    return this.paints;
  }
  set fills(value: any[]) {
    const bad = value.find(
      (paint) =>
        paint.type === "IMAGE" &&
        (typeof paint.imageHash !== "string" || BAD_PAINT_KEYS.some((key) => key in paint))
    );
    if (bad) {
      this.refusals.push(JSON.stringify(bad).slice(0, 80));
      throw new Error("Invalid image paint");
    }
    this.paints = structuredClone(value);
  }
}

const FONT_STYLES = ["Regular", "Medium", "SemiBold", "Bold"];

function fakeFigma() {
  const refusals: string[] = [];
  const uploads: number[] = [];
  const svgs: string[] = [];
  globalThis.figma = {
    createFrame: () => new FakeNode("FRAME", refusals),
    createRectangle: () => new FakeNode("RECTANGLE", refusals),
    createText: () => new FakeNode("TEXT", refusals),
    createNodeFromSvg: (svg: string) => {
      svgs.push(svg);
      return new FakeNode("FRAME", refusals, { svgSource: svg });
    },
    base64Decode: (text: string) => new Uint8Array(Buffer.from(text, "base64")),
    createImage: (bytes: Uint8Array) => {
      uploads.push(bytes.length);
      return {
        hash: `hash-${bytes.length}`,
        getSizeAsync: async () => ({ width: 1, height: 1 }),
      };
    },
    listAvailableFontsAsync: async () =>
      FONT_STYLES.map((style) => ({ fontName: { family: "Arial", style } })),
    loadFontAsync: async () => {},
  } as any;
  return { refusals, uploads, svgs };
}

/**
 * What the relay's server does before sending (`resolveHtmlImages`): each distinct url's bytes go
 * into the root's `relayImages` table once, and each fill names its entry.
 */
function loadImagesLikeTheRelay(root: Layer) {
  const table: Record<string, string> = {};
  const refs = new Map<string, string>();
  walk(root, (layer) => {
    for (const fill of layer.fills ?? []) {
      if (fill.type !== "IMAGE" || typeof fill.url !== "string") continue;
      let ref = refs.get(fill.url);
      if (!ref) {
        ref = `i${refs.size}`;
        refs.set(fill.url, ref);
        table[ref] = fill.url.startsWith("data:")
          ? fill.url.slice(fill.url.indexOf(",") + 1)
          : readFileSync(fixture(fill.url)).toString("base64");
      }
      fill.relayImageRef = ref;
      delete fill.url;
    }
  });
  root.relayImages = table;
}

async function importFixture(prepare?: (root: Layer) => void) {
  const fake = fakeFigma();
  const root = loadJson();
  prepare?.(root);
  const { relayImages } = takeRelayFields(root);
  const tally: RetryTally = { imageRetries: 0, relayImages };
  const wrapper = new FakeNode("FRAME", fake.refusals);
  let rendered = 0;
  await addLayersToFrame([root as never], wrapper as never, () => (rendered += 1), tally);
  return { ...fake, wrapper, tally, rendered };
}

test("imported, the later of two overlapping siblings ends on top in Figma", async () => {
  const { wrapper } = await importFixture(loadImagesLikeTheRelay);
  // Figma lists children bottom-most first: the last one paints on top.
  expect(childColours(byFill(wrapper, Z_STACK))).toEqual([Z1_RED, Z2_BLUE]);
  expect(childColours(byFill(wrapper, EQUAL_Z))).toEqual([EARLIER_GREEN, LATER_ORANGE]);
});

test("imported with the relay's images, every image fill has a hash and each image uploads once", async () => {
  const { wrapper, refusals, uploads, tally, rendered } =
    await importFixture(loadImagesLikeTheRelay);
  expect(refusals).toEqual([]);
  const images = all(wrapper, () => true).flatMap((node) =>
    node.fills.filter((fill: any) => fill.type === "IMAGE")
  );
  expect(images).toHaveLength(3);
  for (const image of images) {
    expect(typeof image.imageHash).toBe("string");
    for (const key of BAD_PAINT_KEYS) expect(image).not.toHaveProperty(key);
  }
  // The data URL and fidelity.png: two uploads for three fills.
  expect(uploads.sort((a, b) => a - b)).toEqual([
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64"
    ).length,
    readFileSync(fixture("fidelity.png")).length,
  ]);
  expect(tally.imagesDropped).toBeUndefined();
  expect(rendered).toBe(all(loadJson(), () => true).length);
});

test("imported without the relay's images, the url fills are dropped and counted, never sent", async () => {
  const { wrapper, refusals, uploads, tally } = await importFixture();
  expect(refusals).toEqual([]);
  expect(uploads).toEqual([]);
  expect(tally.imagesDropped).toBe(3);
  const images = all(wrapper, () => true).flatMap((node) =>
    node.fills.filter((fill: any) => fill.type === "IMAGE")
  );
  expect(images).toEqual([]);
});

test("imported, text keeps its weight and the SVGs reach Figma in hex", async () => {
  const { wrapper, svgs } = await importFixture(loadImagesLikeTheRelay);
  const styleOf = (characters: string) =>
    all(wrapper, (node) => node.type === "TEXT" && node.characters === characters)[0]?.fontName;
  expect(styleOf("Weight 400")).toEqual({ family: "Arial", style: "Regular" });
  expect(styleOf("Weight 500")).toEqual({ family: "Arial", style: "Medium" });
  expect(styleOf("Weight 600")).toEqual({ family: "Arial", style: "SemiBold" });
  expect(styleOf("Weight 700")).toEqual({ family: "Arial", style: "Bold" });
  expect(svgs).toHaveLength(2);
  for (const svg of svgs) expect(svg).not.toMatch(/rgba?\(|currentColor/i);
});
