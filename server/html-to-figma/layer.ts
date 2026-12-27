// One element, pseudo-element or text node → one Figma layer.
import {
  getRgb,
  parseFontWeight,
  pixels,
  pseudoContentText,
  px,
  radius,
  replaceSvgFill,
  shadowsOf,
  solidPaint,
  svgColours,
  type Colour,
} from "./css";
import { shownImageUrl } from "./images";

export interface Fill {
  type: string;
  url?: string;
  /** The key of this fill's image in the root's `relayInlineImages` table. */
  relayInlineRef?: string;
  [key: string]: unknown;
}

/** A layer as the plugin's importer (`plugin/src/html-figma/figma/`) reads it. */
export interface Layer {
  type: string;
  name?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fills?: Fill[];
  children?: Layer[];
  [key: string]: unknown;
}

/** The layers beside an element's own, and what orders it among its siblings. */
export interface ElementLayers {
  layer: Layer;
  zIndex?: number;
  before?: ElementLayers;
  after?: ElementLayers;
  /** An input's or textarea's text: it replaces the element's children and `::before`. */
  textValue?: ElementLayers;
  /** The `::borders` frame, for borders that differ by side. */
  borders?: ElementLayers;
  children?: ElementLayers[];
}

type Pseudo = "before" | "after";

const roundedBox = ({
  left,
  top,
  width,
  height,
}: Record<"left" | "top" | "width" | "height", number>) => ({
  x: Math.round(left),
  y: Math.round(top),
  width: Math.round(width),
  height: Math.round(height),
});

export function isHidden(element: Element, pseudo?: Pseudo): boolean {
  let absolute = false; // absolutely positioned, and no positioned ancestor reached yet
  for (let el: Element | null = element; el; el = el.parentElement) {
    const style = getComputedStyle(el, pseudo);
    if (style.opacity === "0" || style.display === "none" || style.visibility === "hidden") {
      return true;
    }
    // Some sites hide things with overflow: hidden and height: 0 (or width: 0), each side by its
    // own axis' overflow. Overflow does nothing without a box (display: contents), nor on an
    // inline one, which is 0 wide when all it holds is positioned, nor to absolutely positioned
    // content whose containing block is further up.
    const passedOver = absolute && style.position === "static";
    if (style.overflow !== "visible" && style.display !== "contents" && !passedOver) {
      const { width, height } = el.getBoundingClientRect();
      if (height < 1 && style.overflowY !== "visible") return true;
      if (width < 1 && style.overflowX !== "visible" && style.display !== "inline") return true;
    }
    if (!passedOver) absolute = style.position === "absolute";
  }
  return false;
}

const MEASURE = "data-relay-measure";

/**
 * Runs one export with a stylesheet that switches off the pseudo-element being measured. One for
 * the whole export: adding a stylesheet restyles the whole page, setting an attribute only its
 * element. A page whose CSP blocks inline styles ignores it.
 */
export function withPseudoMeasuring<T>(run: () => T): T {
  const sheet = document.createElement("style");
  sheet.textContent = `[${MEASURE}="before"]::before, [${MEASURE}="after"]::after { content: none !important; }`;
  (document.head ?? document.documentElement).appendChild(sheet);
  try {
    return run();
  } finally {
    sheet.remove();
  }
}

/** Measures a `::before`/`::after` with a span that holds its style and text, in its place. */
function pseudoRect(el: Element, pseudo: Pseudo): DOMRect {
  const style = getComputedStyle(el, pseudo);
  const copy = document.createElement("span");
  // Read off the live style before the real pseudo-element is switched off, which changes it.
  for (const prop of Array.from(style)) {
    copy.style[prop as "color"] = style.getPropertyValue(prop) || style[prop as "color"];
  }
  copy.textContent = pseudoContentText(style.content);
  try {
    el.setAttribute(MEASURE, pseudo);
    if (pseudo === "after") el.append(copy);
    else el.prepend(copy);
    return copy.getBoundingClientRect();
  } finally {
    copy.remove();
    el.removeAttribute(MEASURE);
  }
}

/** Whether content sits in the middle or at the end of one axis, as `auto` margins would put it. */
interface Axis {
  start: boolean;
  end: boolean;
}

const alignAxis = (axis: Axis, value: string | false, atEnd: RegExp): void => {
  if (value === "center") axis.start = axis.end = true;
  else if (value && atEnd.test(value)) Object.assign(axis, { start: true, end: false });
};

/** Sets the layer's resizing constraints, and `data`, from how CSS places its element. */
export function addConstraints(layer: Layer, node: Node, pseudo?: Pseudo): void {
  if (layer.type === "SVG") {
    layer.constraints = { horizontal: "CENTER", vertical: "MIN" };
    return;
  }
  const el = node instanceof HTMLElement ? node : node.parentElement;
  const parent = el?.parentElement;
  if (!el || !parent) return;

  const style = getComputedStyle(el, pseudo);
  const around = getComputedStyle(parent);
  const horizontal = { start: style.marginLeft === "auto", end: style.marginRight === "auto" };
  const vertical = { start: style.marginTop === "auto", end: style.marginBottom === "auto" };
  const inline = style.display.includes("inline");
  const data: Record<string, string> = {};
  if (["absolute", "fixed"].includes(style.position)) data.position = style.position;
  if (style.height.endsWith("px")) data.heightType = "fixed";
  if (style.width.endsWith("px")) data.widthType = "fixed";
  if (inline) data.widthType = "shrink";
  if (Object.keys(data).length > 0) layer.data = data;

  if (inline) {
    if (around.textAlign === "center") horizontal.start = horizontal.end = true;
    if (around.textAlign === "right") horizontal.start = true;
    alignAxis(vertical, style.verticalAlign.replace("middle", "center"), /^bottom$/);
  }
  if (around.display === "flex") {
    const { flexDirection, justifyContent, alignItems } = around;
    const row = flexDirection === "row";
    const column = flexDirection === "column";
    alignAxis(horizontal, row ? justifyContent : column && alignItems, /end|right/);
    alignAxis(vertical, column ? justifyContent : row && alignItems, /end|bottom/);
  }
  if (layer.type === "TEXT") alignAxis(horizontal, style.textAlign, /^right$/);

  const pick = ({ start, end }: Axis, otherwise: string) =>
    start && end ? "CENTER" : start ? "MAX" : otherwise;
  layer.constraints = { horizontal: pick(horizontal, "SCALE"), vertical: pick(vertical, "MIN") };
}

const PLACEHOLDER: Colour = { r: 178 / 255, g: 178 / 255, b: 178 / 255, a: 1 };
const TEXT_CASES = { uppercase: "UPPER", lowercase: "LOWER", capitalize: "TITLE" };

/** A text node's layer, or the one for an input's value or placeholder. */
function textLayers(node: Node, field?: HTMLInputElement): ElementLayers | undefined {
  const text = (node.textContent || field?.value || field?.placeholder)?.trim();
  const parent = node.parentElement!;
  if (!text || isHidden(parent)) return;

  const style = getComputedStyle(field ?? parent);
  const range = document.createRange();
  range.selectNode(node);
  let { left, top, width, height } = range.getBoundingClientRect();
  const lineHeight =
    pixels(style.lineHeight) ??
    (node instanceof HTMLInputElement
      ? pixels(style.height)
      : pixels(`${Math.floor(px(style.fontSize) * 1.2)}px`));
  if (lineHeight && height < lineHeight.value) {
    top -= (lineHeight.value - height) / 2;
    height = lineHeight.value;
  }
  if (height < 1 || width < 1) return;

  const box = roundedBox({ left, top, width, height });
  if (field) {
    box.x += px(style.borderLeftWidth) + px(style.paddingLeft);
    box.y += px(style.paddingTop);
    box.width -= px(style.borderRightWidth) + px(style.paddingRight);
    box.height -= px(style.paddingTop) + px(style.paddingBottom);
  }
  const layer: Layer = { ...box, type: "TEXT", characters: text.replace(/\s+/g, " ") };
  const set = (key: string, value: unknown) => {
    if (value) layer[key] = value;
  };
  const colour = field && !field.value && field.placeholder ? PLACEHOLDER : getRgb(style.color);
  set("fills", colour && [{ ...solidPaint(colour), blendMode: "NORMAL", visible: true }]);
  set("letterSpacing", pixels(style.letterSpacing));
  set("lineHeight", lineHeight);
  set("textCase", TEXT_CASES[style.textTransform as keyof typeof TEXT_CASES]);
  if (px(style.fontSize)) layer.fontSize = Math.round(px(style.fontSize));
  set("fontFamily", style.fontFamily);
  // The plugin's getMatchingFont(family, weight) picks the style.
  set("fontWeight", parseFontWeight(style.fontWeight));
  if (/^(underline|strikethrough)$/.test(style.textDecoration)) {
    layer.textDecoration = style.textDecoration.toUpperCase();
  }
  if (/^(left|center|right|justified)$/.test(style.textAlign)) {
    layer.textAlignHorizontal = style.textAlign.toUpperCase();
  }
  return { layer };
}

/** A `1px solid rgb(…)` border that draws something. */
const parseBorder = (border: string) => {
  const [, width, style, text] = border.match(/^([\d.]+)px\s*(\w+)\s*(.*)$/) ?? [];
  const colour = width && width !== "0" && style !== "none" && getRgb(text);
  return colour ? { width: parseFloat(width), paint: solidPaint(colour) } : undefined;
};

/** A frame of thin rectangles, one for each side that has a border. */
function borderPins(rect: DOMRect, style: CSSStyleDeclaration): ElementLayers | undefined {
  const { left, top, right, bottom } = rect;
  const pin = (border: string, place: (size: number) => Partial<Layer>): ElementLayers[] => {
    const { width, paint } = parseBorder(border) ?? {};
    if (!width) return [];
    const box = { x: left, y: top, width: rect.width, height: rect.height, ...place(width) };
    return [{ layer: { type: "RECTANGLE", ...box, children: [], fills: [paint!] } }];
  };
  const children = [
    ...pin(style.borderTop, (size) => ({ y: top - size, height: size })),
    ...pin(style.borderLeft, (size) => ({ width: size })),
    ...pin(style.borderRight, (size) => ({ x: right - size, width: size })),
    ...pin(style.borderBottom, (size) => ({ y: bottom, height: size })),
  ];
  if (children.length === 0) return;
  const frame = { type: "FRAME", clipsContent: false, name: "::borders", fills: [] };
  return { layer: { ...frame, ...roundedBox(rect) }, children };
}

/** The image the browser shows, or the page's alternative when Figma can't use that format. */
const imageUrl = ({ src, currentSrc, baseURI, parentElement }: HTMLImageElement): string => {
  const picture = parentElement instanceof HTMLPictureElement ? parentElement : undefined;
  const sources = Array.from(picture?.querySelectorAll("source") ?? []);
  return shownImageUrl({ src, currentSrc, baseURI, sources }, (m) => window.matchMedia(m).matches);
};

const absoluteUrl = (url: string): string => (url.startsWith("data:") ? url : new URL(url).href);

/** An element's layers, or undefined when it draws nothing of its own. */
export function toLayers(node: Node, pseudo?: Pseudo): ElementLayers | undefined {
  if (node.nodeType === Node.TEXT_NODE) return textLayers(node);
  if (node.nodeType !== Node.ELEMENT_NODE) return;
  const el = node as Element;
  if (isHidden(el, pseudo) || el instanceof HTMLPictureElement) return;
  const style = getComputedStyle(el, pseudo);
  if (el instanceof SVGElement) {
    if (!(el instanceof SVGSVGElement)) return;
    // The computed fill gives the root its colour; hex is what Figma's SVG importer reads.
    const svg = svgColours(replaceSvgFill(el.outerHTML, style.fill), style.color);
    return { layer: { type: "SVG", svg, ...roundedBox(el.getBoundingClientRect()) } };
  }
  const rect = pseudo ? pseudoRect(el, pseudo) : el.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) return;

  const fills: Fill[] = [];
  const addImage = (url: string | undefined, fit: string) => {
    if (!url) return;
    const scaleMode = fit === "contain" ? "FIT" : "FILL";
    fills.push({ url, type: "IMAGE", scaleMode, imageHash: null });
  };
  const background = getRgb(style.backgroundColor);
  if (background) fills.push(solidPaint(background));
  const backgroundUrl = style.backgroundImage.match(/url\(['"]?(.*?)['"]?\)/)?.[1];
  addImage(backgroundUrl && absoluteUrl(backgroundUrl), style.backgroundSize);
  if (el instanceof HTMLImageElement) addImage(imageUrl(el), style.objectFit);
  if (el instanceof HTMLVideoElement) addImage(el.poster, style.objectFit);

  const layer: Layer = {
    type: "FRAME",
    ...roundedBox(rect),
    clipsContent: style.overflow !== "visible",
    fills,
    children: [],
    opacity: Number(style.opacity),
  };
  const zIndex = Number(style.zIndex);
  const result: ElementLayers = { layer, zIndex: Number.isFinite(zIndex) ? zIndex : undefined };

  const border = parseBorder(style.border);
  if (border) {
    layer.strokes = [border.paint];
    layer.strokeWeight = Math.round(border.width);
  } else {
    result.borders = borderPins(rect, style);
  }
  if (style.boxShadow && style.boxShadow !== "none") {
    const effects = shadowsOf(style.boxShadow);
    layer.effects = effects;
    // Figma applies a spread only to a frame that clips its content.
    if (effects.some(({ spread }) => spread)) layer.clipsContent = true;
  }
  for (const corner of ["TopLeft", "TopRight", "BottomRight", "BottomLeft"] as const) {
    const value = radius(style[`border${corner}Radius`], rect.height);
    if (value) layer[`${corner[0].toLowerCase()}${corner.slice(1)}Radius`] = value;
  }
  if (pseudo) return result;

  for (const each of ["before", "after"] as const) {
    if (getComputedStyle(el, each).content === "none") continue;
    const made = toLayers(el, each);
    if (!made) continue;
    addConstraints(made.layer, el, each);
    made.layer.name = `::${each}`;
    result[each] = made;
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    result.textValue = textLayers(el, el as HTMLInputElement);
  }
  return result;
}
