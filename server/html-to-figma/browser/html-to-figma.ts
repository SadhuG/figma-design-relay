import { elementToFigma } from "./element-to-figma";
import { LayerNode, MetaLayerNode, PlainLayerNode, WithMeta } from "../types";
import { addConstraintToLayer } from "./add-constraints";
import { context } from "./utils";
import { traverse, traverseMap } from "../utils";
import { ElemTypes, isElemType, withPseudoMeasuring } from "./dom-utils";
// relay: the relay's patches
import { paintOrder } from "../paint-order";
import {
  addSkipped,
  countSkipped,
  elementSkipStyle,
  markRelayRoot,
  pseudoSkipped,
  type SkippedCounts,
} from "../skipped";

const removeMeta = (layerWithMeta: WithMeta<LayerNode>): LayerNode | undefined => {
  const { textValue, before, after, borders, ref, type, zIndex, ...rest } = layerWithMeta;

  if (!type) return;

  return { type, ...rest } as PlainLayerNode;
};

// relay: a plain frame, the size of the layers it will hold
const frameAround = (ref: Element, layers: MetaLayerNode[]): WithMeta<LayerNode> => {
  const x = Math.min(...layers.map((layer) => layer.x!));
  const y = Math.min(...layers.map((layer) => layer.y!));
  return {
    type: "FRAME",
    ref,
    x,
    y,
    width: Math.max(...layers.map((layer) => layer.x! + layer.width!)) - x,
    height: Math.max(...layers.map((layer) => layer.y! + layer.height!)) - y,
    clipsContent: false,
    fills: [],
    children: [],
    opacity: 1,
  } as WithMeta<FrameNode>;
};

const mapDOM = (root: Element): LayerNode => {
  const elems: WithMeta<LayerNode>[] = [];
  const walk = context.document.createTreeWalker(
    root,
    NodeFilter.SHOW_ALL,
    null
    // relay: dropped the obsolete 4th argument (`false`); browsers ignore it and the DOM lib
    // no longer declares it
  );
  const refs = new Map<Element, MetaLayerNode[]>();
  const layered = new Set<Node>(); // relay: the elements that became a layer
  const skipped: SkippedCounts = {}; // relay

  let n: Node | null = walk.currentNode;

  do {
    if (!n.parentElement) continue;
    const figmaEl = elementToFigma(n as Element);

    if (figmaEl) {
      addConstraintToLayer(figmaEl, n as HTMLElement);
      countLayerSkips(n, figmaEl, skipped); // relay

      // relay: under the nearest element that became a layer. Upstream used the direct parent, so
      // whatever sat in a parent with no box (display: contents, <picture>) was lost.
      let parent: Element = n.parentElement;
      while (!layered.has(parent) && parent !== root && parent.parentElement) {
        parent = parent.parentElement;
      }
      layered.add(n);
      const children = refs.get(parent) || [];
      refs.set(parent, [...children, figmaEl]);
      elems.push(figmaEl as WithMeta<LayerNode>);
    }
  } while ((n = walk.nextNode()));

  // relay: an exported element that is no layer itself (display: contents, zero size) can hold
  // several. Upstream returned only the first; a frame around them keeps them all.
  const tops = refs.get(root) || [];
  if (!layered.has(root) && tops.length > 1) {
    const frame = frameAround(root, tops);
    addConstraintToLayer(frame);
    elems.unshift(frame);
  }

  const result = elems[0];

  for (let i = 0; i < elems.length; i++) {
    const elem = elems[i];
    if (elem.type !== "FRAME") continue;

    // relay: upstream pushed [::before, ...children, borders, ::after] and sorted by z-index,
    // highest first, keeping that order within a tie. The Figma half reverses each children
    // array before appending, so equal-z siblings came out upside down. paintOrder lists them
    // top-most first. An element with a text value (an input) keeps only that text, the
    // borders and ::after, as upstream did.
    const children = refs.get(elem.ref as Element) || [];
    elem.children = paintOrder<WithMeta<LayerNode>>({
      borders: elem.borders ? ([] as WithMeta<LayerNode>[]).concat(elem.borders) : undefined,
      before: elem.textValue ? undefined : elem.before,
      children: elem.textValue
        ? [elem.textValue as WithMeta<LayerNode>]
        : [...(elem.children || []), ...children],
      after: elem.after,
    });
  }

  // @ts-expect-error
  const layersWithoutMeta = traverseMap<WithMeta<LayerNode>>(result, (layer) => {
    return removeMeta(layer);
  }) as LayerNode;
  // Update all positions and clean
  traverse(layersWithoutMeta, (layer) => {
    if (layer.type === "FRAME" || layer.type === "GROUP") {
      const { x, y } = layer;
      if (x || y) {
        traverse(layer, (child) => {
          if (child === layer) {
            return;
          }
          child.x = child.x! - x!;
          child.y = child.y! - y!;
        });
      }
    }
  });

  // relay: mark the root so the relay knows its serializer made the JSON, with the skip counts
  if (layersWithoutMeta && typeof layersWithoutMeta === "object") {
    markRelayRoot(layersWithoutMeta as Record<string, unknown>, skipped);
  }

  return layersWithoutMeta;
};

// relay: counts what a layer's CSS can't carry into Figma. Element features come from the
// element's own computed style; text-shadow (inherited) once per text layer, from its parent.
const countLayerSkips = (node: Node, layer: MetaLayerNode, skipped: SkippedCounts) => {
  const { getComputedStyle } = context.window;
  if (node.nodeType === Node.TEXT_NODE) {
    if (node.parentElement) {
      countSkipped({ textShadow: getComputedStyle(node.parentElement).textShadow }, skipped);
    }
    return;
  }
  const el = node as Element;
  countSkipped(elementSkipStyle(getComputedStyle(el)), skipped);
  for (const pseudo of ["before", "after"] as const) {
    const style = getComputedStyle(el, pseudo);
    const box = layer[pseudo];
    if (pseudoSkipped(style, !!box)) addSkipped(skipped, "pseudo-element");
    if (box) countSkipped(elementSkipStyle(style), skipped);
  }
};

export function htmlToFigma(selector: HTMLElement | string = "body") {
  let layers: LayerNode[] = [];
  const el = isElemType(selector as HTMLElement, ElemTypes.Element)
    ? (selector as HTMLElement)
    : context.document.querySelectorAll((selector as string) || "body")[0];

  if (!el) {
    throw Error(`Element not found`);
  }

  // Process SVG <use> elements
  for (const use of Array.from(el.querySelectorAll("use")) as SVGUseElement[]) {
    try {
      const symbolSelector = use.href.baseVal;
      const symbol: SVGSymbolElement | null = context.document.querySelector(symbolSelector);
      if (symbol) {
        use.outerHTML = symbol.innerHTML;
      }
    } catch (err) {
      console.warn("Error querying <use> tag href", err);
    }
  }

  // const els = (Array.from(el.querySelectorAll('*')) as Element[]).reduce(
  //     (memo, el) => {
  //         memo.push(el);
  //         memo.push(...getShadowEls(el));

  //         return memo;
  //     },
  //     [] as Element[]
  // );
  // relay: one measuring stylesheet for the whole run, removed afterwards
  const data = withPseudoMeasuring(() => mapDOM(el));

  return data ? data : [];
}
