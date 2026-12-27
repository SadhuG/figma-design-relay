// The entry `bun build` bundles into dist/html-to-figma.js, which the leader serves at
// /html-to-figma.js. Loading the script in a page defines `window.htmlFigma`.
import { inlineImages } from "./images";
import {
  addConstraints,
  toLayers,
  withPseudoMeasuring,
  type ElementLayers,
  type Layer,
} from "./layer";
import {
  addSkipped,
  countSkipped,
  countTextSkipped,
  pseudoSkipped,
  type SkippedCounts,
} from "./skipped";

/** Counts what a layer's CSS can't carry into Figma. */
const countLayerSkips = (node: Node, layers: ElementLayers, skipped: SkippedCounts): void => {
  if (node.nodeType === Node.TEXT_NODE) {
    countTextSkipped(getComputedStyle(node.parentElement!), skipped);
    return;
  }
  countSkipped(getComputedStyle(node as Element), skipped);
  for (const pseudo of ["before", "after"] as const) {
    const style = getComputedStyle(node as Element, pseudo);
    const made = layers[pseudo] !== undefined;
    if (pseudoSkipped(style, made)) addSkipped(skipped, "pseudo-element");
    if (made) countSkipped(style, skipped);
  }
};

/**
 * An element's child layers, top-most first, because the plugin reverses each children array
 * before appending and Figma paints the last-appended child on top. A higher z-index comes
 * first; within a tie, the later part of CSS paint order (borders, `::before`, children in DOM
 * order, `::after`).
 */
const stacked = (made: ElementLayers, children: ElementLayers[]): ElementLayers[] => {
  const { borders, before, textValue, after } = made;
  const inside = textValue ? [textValue] : [before, ...children];
  return [borders, ...inside, after]
    .filter((each) => each !== undefined)
    .reverse()
    .sort((a, b) => (b.zIndex ?? 0) - (a.zIndex ?? 0));
};

/** A plain frame around the layers of an exported element that is no layer itself. */
const frameAround = (tops: ElementLayers[]): ElementLayers => {
  const layers = tops.map(({ layer }) => layer);
  const x = Math.min(...layers.map((layer) => layer.x));
  const y = Math.min(...layers.map((layer) => layer.y));
  return {
    layer: {
      type: "FRAME",
      x,
      y,
      width: Math.max(...layers.map((layer) => layer.x + layer.width)) - x,
      height: Math.max(...layers.map((layer) => layer.y + layer.height)) - y,
      clipsContent: false,
      fills: [],
      opacity: 1,
      constraints: { horizontal: "SCALE", vertical: "MIN" },
    },
  };
};

const mapDOM = (root: Element): Layer | undefined => {
  const made = new Map<Node, ElementLayers>();
  const childrenOf = new Map<Node, ElementLayers[]>([[root, []]]);
  const skipped: SkippedCounts = {};
  const walk = document.createTreeWalker(root);
  for (let node: Node | null = root; node; node = walk.nextNode()) {
    const layers = node.parentElement && toLayers(node);
    if (!layers) continue;
    addConstraints(layers.layer, node);
    countLayerSkips(node, layers, skipped);
    // Under the nearest element that became a layer: a parent can have no box of its own
    // (display: contents, <picture>).
    let parent: Element = node.parentElement!;
    while (!made.has(parent) && parent !== root && parent.parentElement) {
      parent = parent.parentElement;
    }
    made.set(node, layers);
    childrenOf.set(node, []);
    childrenOf.get(parent)?.push(layers);
  }

  const tops = childrenOf.get(root)!;
  if (!made.has(root) && tops.length > 1) made.set(root, frameAround(tops));
  for (const [node, layers] of made) {
    if (layers.layer.type === "FRAME") layers.children = stacked(layers, childrenOf.get(node)!);
  }
  // Positions were read from the page; Figma's are relative to the parent.
  const build = ({ layer, children }: ElementLayers, from = { x: 0, y: 0 }): Layer => ({
    ...layer,
    x: layer.x - from.x,
    y: layer.y - from.y,
    ...(children && { children: children.map((child) => build(child, layer)) }),
  });
  const top = made.get(root) ?? tops[0];
  return top && { ...build(top), relaySerializer: 1, relaySkipped: skipped };
};

/** The layers of an element (or the first match of a selector), or `[]` when it draws nothing. */
export function htmlToFigma(selector: HTMLElement | string = "body"): Layer | [] {
  const el = typeof selector === "string" ? document.querySelector(selector || "body") : selector;
  if (!el) throw Error(`Element not found`);

  for (const use of Array.from(el.querySelectorAll("use"))) {
    try {
      const symbol = document.querySelector(use.href.baseVal);
      if (symbol) use.outerHTML = symbol.innerHTML;
    } catch (err) {
      console.warn("Error querying <use> tag href", err);
    }
  }
  return withPseudoMeasuring(() => mapDOM(el)) ?? [];
}

/** `htmlToFigma`, then (by default) each image fill's image is fetched in the page and embedded. */
export async function htmlToFigmaAsync(
  selector: HTMLElement | string = "body",
  { inlineImages: inline = true }: { inlineImages?: boolean } = {}
): Promise<Layer | []> {
  const root = htmlToFigma(selector);
  if (inline && !Array.isArray(root)) await inlineImages(root);
  return root;
}

Object.assign(globalThis, { htmlFigma: { htmlToFigma, htmlToFigmaAsync } });
