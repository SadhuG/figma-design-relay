import { fail, isRecord } from "../../main/util";
import type { HtmlImport } from "./images";

/** One layer of the serialized page: Figma node properties, plus what the font lookup needs. */
export interface HtmlLayer extends Record<string, unknown> {
  type?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  svg?: string;
  fills?: unknown;
  lineHeight?: LineHeight;
  fontFamily?: string;
  fontWeight?: number;
  children?: unknown;
}

type Parent = Pick<ChildrenMixin, "appendChild">;

let matchedFonts = new Map<string, FontName>();
let availableFonts: Font[] | undefined;

/** Forgets the cached font list and matches; for tests, which swap the `figma` global. */
export const clearFontCaches = (): void => {
  matchedFonts = new Map();
  availableFonts = undefined;
};

/** Figma names weights by style, and which names a family ships varies: the ones to try, in order. */
const STYLES_BY_WEIGHT: Array<[atLeast: number, styles: string[]]> = [
  [900, ["Black", "ExtraBold", "Bold", "Regular"]],
  [800, ["ExtraBold", "Bold", "Regular"]],
  [700, ["Bold", "SemiBold", "Regular"]],
  [600, ["SemiBold", "Bold", "Medium", "Regular"]],
  [500, ["Medium", "SemiBold", "Regular"]],
];

const normalizeName = (name: string) => name.toLowerCase().replace(/[^a-z]/g, "");

/** Finds and loads the best match for a CSS font stack; a late answer is dropped, never cached. */
async function getMatchingFont(stack: string, weight: unknown, run: HtmlImport): Promise<FontName> {
  const key = `${stack}|${String(weight ?? "")}`;
  const cached = matchedFonts.get(key);
  if (cached) return cached;

  availableFonts ??= await run.step(() => figma.listAvailableFontsAsync());
  const fonts = availableFonts.map(({ fontName }) => fontName);
  const styles = STYLES_BY_WEIGHT.find(([least]) => typeof weight === "number" && weight >= least);
  const [font = { family: "Roboto", style: "Regular" }] = stack
    .split(/\s*,\s*/)
    .map(normalizeName)
    .flatMap((wanted) => {
      const family = fonts.filter((font) => normalizeName(font.family) === wanted);
      return (styles?.[1] ?? ["Regular"]).flatMap(
        (style) => family.find((font) => font.style === style) ?? []
      );
    });
  await run.step(() => figma.loadFontAsync(font));
  matchedFonts.set(key, font);
  return font;
}

/** Handled apart, or never a node property: the relay's own keys start with `relay`. */
const NOT_ASSIGNED = /^(width|height|type|ref|children|svg|relay.*)$/;

/** Copies a layer's properties onto its node; one Figma refuses is skipped with a warning. */
function assign(node: SceneNode, layer: HtmlLayer) {
  for (const [key, value] of Object.entries(layer)) {
    if (key === "data" && isRecord(value)) {
      const current = JSON.parse(node.getSharedPluginData("builder", "data") || "{}");
      node.setSharedPluginData("builder", "data", JSON.stringify({ ...current, ...value }));
    } else if (value !== undefined && !NOT_ASSIGNED.test(key)) {
      try {
        (node as unknown as Record<string, unknown>)[key] = value;
      } catch (err) {
        console.warn(`Assign error for property "${key}"`, node, layer, err);
      }
    }
  }
}

const createNode = ({ type, svg }: HtmlLayer) => {
  if (type === "FRAME" || type === "GROUP") return figma.createFrame();
  if (type === "SVG" && svg) return figma.createNodeFromSvg(svg);
  if (type === "RECTANGLE") return figma.createRectangle();
  if (type === "TEXT") return figma.createText();
  if (type === "COMPONENT") return figma.createComponent();
  return fail(`${type} not implemented`);
};

/** Creates one layer's node inside `parent`. */
export async function processLayer(
  layer: HtmlLayer,
  parent: Parent,
  run: HtmlImport
): Promise<SceneNode> {
  const { type, x, y, width, height, fontFamily } = layer;
  if (typeof x !== "number" || typeof y !== "number") fail("Layer coords not defined");

  // Images are uploaded and the font loaded before the node exists: a new node sits on the current
  // page until it is appended, so one made before the deadline passed would be left behind there.
  await run.processImages(layer);
  const font =
    type === "TEXT" && fontFamily
      ? await getMatchingFont(fontFamily, layer.fontWeight, run)
      : undefined;

  // Every await is behind us: the layer finishes as a whole.
  run.checkDeadline();
  const node = createNode(layer);
  if (type !== "TEXT") {
    Object.assign(node, { x, y });
    node.resize(width || 1, height || 1);
    assign(node, layer);
    parent.appendChild(node);
    return node;
  }

  const text = node as TextNode;
  if (font) {
    text.fontName = font;
    delete layer.fontFamily;
  }
  // Consumed above; TextNode.fontWeight is read-only.
  delete layer.fontWeight;
  assign(text, layer);
  text.resize(width || 1, height || 1);
  text.textAutoResize = "HEIGHT";
  if (layer.lineHeight) text.lineHeight = layer.lineHeight;
  // Text that wraps taller here than it did in the browser gets a little more width.
  for (let tries = 0; typeof height === "number" && text.height > height; tries++) {
    if (tries > 5) {
      console.warn("Too many font adjustments", text, layer);
      break;
    }
    try {
      text.resize(text.width + 1, text.height);
    } catch (err) {
      console.warn("Error on resize text:", layer, text, err);
    }
  }
  parent.appendChild(text);
  return text;
}

/**
 * Renders a layer tree into `parent`, last child first, as html-figma does. A layer that fails is
 * skipped with a warning, its children going to `baseFrame`; so is every layer past the deadline.
 */
export async function addLayerToFrame(
  layer: HtmlLayer,
  baseFrame: Parent,
  run: HtmlImport,
  onLayer: () => void,
  parent = baseFrame
): Promise<void> {
  let node = baseFrame;
  if (!run.deadlinePassed()) {
    try {
      node = (await processLayer(layer, parent, run)) as FrameNode;
      onLayer();
    } catch (err) {
      console.warn("Error on layer:", layer, err);
    }
  }
  const children = Array.isArray(layer.children) ? (layer.children as unknown[]) : [];
  for (const child of children.reverse()) {
    if (child) await addLayerToFrame(child as HtmlLayer, baseFrame, run, onLayer, node);
  }
}
