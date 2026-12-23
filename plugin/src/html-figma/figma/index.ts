import { isRecord } from "../../main/util";
import {
  checkDeadline,
  deadlinePassed,
  processImages,
  raceDeadline,
  type RetryTally,
} from "./images";

/** One layer of the serialized page: Figma node properties, plus what the font lookup needs. */
export interface HtmlLayer extends Record<string, unknown> {
  type?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  svg?: string;
  lineHeight?: LineHeight;
  fontFamily?: string;
  fontWeight?: number;
  children?: unknown;
}

type Parent = Pick<ChildrenMixin, "appendChild">;

const DEFAULT_FONT: FontName = { family: "Roboto", style: "Regular" };

let matchedFonts = new Map<string, FontName>();
let availableFonts: Font[] | undefined;

/** Forgets the cached font list and matches; for tests, which swap the `figma` global. */
export const clearFontCaches = (): void => {
  matchedFonts = new Map();
  availableFonts = undefined;
};

/** Figma names weights by style, and which names a family ships varies: the ones to try, in order. */
const styleCandidates = (weight = 400): string[] => {
  if (weight >= 900) return ["Black", "ExtraBold", "Bold", "Regular"];
  if (weight >= 800) return ["ExtraBold", "Bold", "Regular"];
  if (weight >= 700) return ["Bold", "SemiBold", "Regular"];
  if (weight >= 600) return ["SemiBold", "Bold", "Medium", "Regular"];
  if (weight >= 500) return ["Medium", "SemiBold", "Regular"];
  return ["Regular"];
};

const normalizeName = (name: string) => name.toLowerCase().replace(/[^a-z]/g, "");

/** Finds and loads the best match for a CSS font stack; a late answer is dropped, never cached. */
async function getMatchingFont(
  stack: string,
  weight: number | undefined,
  tally?: RetryTally
): Promise<FontName> {
  const key = `${stack}|${weight ?? ""}`;
  const cached = matchedFonts.get(key);
  if (cached) return cached;

  checkDeadline(tally);
  availableFonts ??= await raceDeadline(figma.listAvailableFontsAsync(), tally);
  const fonts = availableFonts.map(({ fontName }) => fontName);
  const styles = styleCandidates(typeof weight === "number" ? weight : undefined);
  const match = stack
    .split(/\s*,\s*/)
    .map(normalizeName)
    .flatMap((wanted) => {
      const family = fonts.filter((font) => normalizeName(font.family) === wanted);
      return styles.flatMap((style) => family.find((font) => font.style === style) ?? []);
    })[0];
  const font = match ?? DEFAULT_FONT;
  checkDeadline(tally);
  await raceDeadline(figma.loadFontAsync(font), tally);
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
  throw Error(`${type} not implemented`);
};

/** Creates one layer's node inside `parent`. */
export async function processLayer(
  layer: HtmlLayer,
  parent: Parent,
  tally?: RetryTally
): Promise<SceneNode> {
  const { type, x, y, width, height, fontFamily } = layer;
  if (typeof x !== "number" || typeof y !== "number") throw Error("Layer coords not defined");

  // Images are uploaded and the font loaded before the node exists: a new node sits on the current
  // page until it is appended, so one made before the deadline passed would be left behind there.
  await processImages(layer, tally);
  const font =
    type === "TEXT" && fontFamily
      ? await getMatchingFont(fontFamily, layer.fontWeight, tally)
      : undefined;

  // Every await is behind us: the layer finishes as a whole.
  checkDeadline(tally);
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
 * skipped with a warning, its children going to `baseFrame`.
 */
export async function addLayerToFrame(
  layer: HtmlLayer,
  baseFrame: Parent,
  onLayer?: () => void,
  tally?: RetryTally,
  parent: Parent = baseFrame
): Promise<void> {
  let node: SceneNode | undefined;
  // Past the import's deadline, every remaining layer is skipped: no upload, no node.
  if (!deadlinePassed(tally)) {
    try {
      node = await processLayer(layer, parent, tally);
      onLayer?.();
    } catch (err) {
      console.warn("Error on layer:", layer, err);
    }
  }
  if (!Array.isArray(layer.children)) return;
  for (const child of (layer.children as Array<HtmlLayer | null>).reverse()) {
    if (child) {
      await addLayerToFrame(child, baseFrame, onLayer, tally, (node as FrameNode) ?? baseFrame);
    }
  }
}
