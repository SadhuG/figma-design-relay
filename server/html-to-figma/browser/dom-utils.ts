// relay: dropped `getImageFills`, `LayerNode`, `SvgNode` and `file-type`, used only by the
// removed processImages below.
import { parseUnits } from "../utils";
import { Unit } from "../types";
import { context } from "./utils";
import { pseudoContentText } from "../pseudo-content"; // relay

export function getAggregateRectOfElements(elements: Element[]) {
  if (!elements.length) {
    return null;
  }

  const top = getBoundingClientRect(getDirectionMostOfElements("top", elements)!).top;
  const left = getBoundingClientRect(getDirectionMostOfElements("left", elements)!).left;
  const bottom = getBoundingClientRect(getDirectionMostOfElements("bottom", elements)!).bottom;
  const right = getBoundingClientRect(getDirectionMostOfElements("right", elements)!).right;
  const width = right - left;
  const height = bottom - top;
  return {
    top,
    left,
    bottom,
    right,
    width,
    height,
  };
}
export function getBoundingClientRect(el: Element, pseudo?: string): ClientRect {
  const { getComputedStyle } = context.window;

  const computed = getComputedStyle(el, pseudo);
  const display = computed.display;
  if (pseudo) {
    return getBoundingClientRectPseudo(el, pseudo, computed);
  }
  // if (display && display.includes('inline') && el.children.length) {
  //     const elRect = el.getBoundingClientRect();
  //     const aggregateRect = getAggregateRectOfElements(
  //         Array.from(el.children)
  //     )!;

  //     if (elRect.width > aggregateRect.width) {
  //         return {
  //             ...aggregateRect,
  //             width: elRect.width,
  //             left: elRect.left,
  //             right: elRect.right,
  //         };
  //     }
  //     return aggregateRect;
  // }

  return el.getBoundingClientRect();
}

export function getBoundingClientRectPseudo(
  el: Element,
  pseudo: string,
  style: CSSStyleDeclaration
): ClientRect {
  // relay: context.document, like the rest of the module (the global ignored setContext)
  const doc = context.document;
  const copy = doc.createElement("span");

  // relay: read everything off the live computed style before switching the real pseudo-element
  // off below, which changes it.
  for (let i = 0, l = style.length; i < l; i++) {
    const prop = style[i];

    // @ts-ignore
    copy.style[prop] = style.getPropertyValue(prop) || style[prop];
  }

  // relay: upstream measured an empty copy beside the real pseudo-element, so the box came out
  // as the padding alone, after the real one. The copy now holds the pseudo-element's text, and
  // the real one is switched off while it is measured (the mark matches the run's stylesheet),
  // so the copy renders where it did. The page is restored whatever happens.
  copy.textContent = pseudoContentText(style.content);
  // Outside an export run (a direct call), the stylesheet lives for this one measurement.
  const own = measureSheet === null;
  if (own) addMeasureSheet();
  try {
    el.setAttribute(PSEUDO_MEASURE_ATTRIBUTE, pseudo);
    pseudo === "after" ? el.append(copy) : el.prepend(copy);
    return copy.getBoundingClientRect();
  } finally {
    if (copy.parentNode === el) el.removeChild(copy);
    el.removeAttribute(PSEUDO_MEASURE_ATTRIBUTE);
    if (own) removeMeasureSheet();
  }
}

// relay: marks the element whose pseudo-element is being measured, with "before" or "after"
const PSEUDO_MEASURE_ATTRIBUTE = "data-relay-measure";
// relay: switches off the real pseudo-element of the marked element. One stylesheet per export
// run: adding and removing a stylesheet restyles the whole page, so doing it per pseudo-element
// was slow on big pages; toggling an attribute restyles only that element. A page whose CSP
// blocks inline styles ignores it, and the box comes out where upstream measured it.
const MEASURE_RULE = `[${PSEUDO_MEASURE_ATTRIBUTE}="before"]::before, [${PSEUDO_MEASURE_ATTRIBUTE}="after"]::after { content: none !important; }`;
let measureSheet: { style: Element; host: Element } | null = null;

function addMeasureSheet(): void {
  const doc = context.document;
  const style = doc.createElement("style");
  style.textContent = MEASURE_RULE;
  const host = doc.head ?? doc.documentElement;
  host.appendChild(style);
  measureSheet = { style, host };
}

function removeMeasureSheet(): void {
  const sheet = measureSheet;
  measureSheet = null;
  if (sheet && sheet.style.parentNode === sheet.host) sheet.host.removeChild(sheet.style);
}

/**
 * relay: runs one export with the pseudo-element measuring stylesheet in place, removing it
 * afterwards whatever happens.
 */
export function withPseudoMeasuring<T>(run: () => T): T {
  if (measureSheet !== null) return run();
  addMeasureSheet();
  try {
    return run();
  } finally {
    removeMeasureSheet();
  }
}

export function getDirectionMostOfElements(
  direction: "left" | "right" | "top" | "bottom",
  elements: Element[]
) {
  if (elements.length === 1) {
    return elements[0];
  }
  return elements.reduce(
    (memo, value: Element) => {
      if (!memo) {
        return value;
      }

      if (direction === "left" || direction === "top") {
        if (getBoundingClientRect(value)[direction] < getBoundingClientRect(memo)[direction]) {
          return value;
        }
      } else {
        if (getBoundingClientRect(value)[direction] > getBoundingClientRect(memo)[direction]) {
          return value;
        }
      }
      return memo;
    },
    null as Element | null
  );
}

export function getAppliedComputedStyles(
  element: Element,
  pseudo?: string
): { [key: string]: string } {
  // @ts-ignore
  const { getComputedStyle, HTMLElement, SVGElement } = context.window;

  if (!(element instanceof HTMLElement || element instanceof SVGElement)) {
    return {};
  }

  const styles = getComputedStyle(element, pseudo);

  const list = [
    "opacity",
    "backgroundColor",
    "border",
    "borderTop",
    "borderLeft",
    "borderRight",
    "borderBottom",
    "borderRadius",
    "backgroundImage",
    "borderColor",
    "boxShadow",
  ];

  const color = styles.color;

  const defaults: any = {
    transform: "none",
    opacity: "1",
    borderRadius: "0px",
    backgroundImage: "none",
    backgroundPosition: "0% 0%",
    backgroundSize: "auto",
    backgroundColor: "rgba(0, 0, 0, 0)",
    backgroundAttachment: "scroll",
    border: "0px none " + color,
    borderTop: "0px none " + color,
    borderBottom: "0px none " + color,
    borderLeft: "0px none " + color,
    borderRight: "0px none " + color,
    borderWidth: "0px",
    borderColor: color,
    borderStyle: "none",
    boxShadow: "none",
    fontWeight: "400",
    textAlign: "start",
    justifyContent: "normal",
    alignItems: "normal",
    alignSelf: "auto",
    flexGrow: "0",
    textDecoration: "none solid " + color,
    lineHeight: "normal",
    letterSpacing: "normal",
    backgroundRepeat: "repeat",
    zIndex: "auto", // TODO
  };

  function pick<T extends { [key: string]: V }, V = any>(object: T, paths: (keyof T)[]) {
    const newObject: Partial<T> = {};
    paths.forEach((path) => {
      if (object[path]) {
        if (object[path] !== defaults[path]) {
          newObject[path] = object[path];
        }
      }
    });
    return newObject;
  }

  return pick(styles, list as any) as any;
}

export function textNodesUnder(el: Element) {
  let n: Node | null = null;
  const a: Node[] = [];
  const walk = context.document.createTreeWalker(
    el,
    NodeFilter.SHOW_TEXT,
    null
    // relay: dropped the obsolete 4th argument (`false`); browsers ignore it and the DOM lib
    // no longer declares it
  );

  while ((n = walk.nextNode())) {
    a.push(n);
  }
  return a;
}

export const getUrl = (url: string) => {
  if (!url) {
    return "";
  }
  let final = url.trim();
  if (final.startsWith("//")) {
    final = "https:" + final;
  }

  if (final.startsWith("/")) {
    final = "https://" + window.location.host + final;
  }

  return final;
};

export const prepareUrl = (url: string) => {
  if (url.startsWith("data:")) {
    return url;
  }
  const urlParsed = new URL(url);

  return urlParsed.toString();
};

export function isHidden(element: Element, pseudo?: string) {
  const { getComputedStyle } = context.window;

  let el: Element | null = element;
  let absolute = false; // relay: absolutely positioned, and no positioned ancestor reached yet
  do {
    const computed = getComputedStyle(el, pseudo);
    if (
      computed.opacity === "0" ||
      computed.display === "none" ||
      computed.visibility === "hidden"
    ) {
      return true;
    }
    // Some sites hide things by having overflow: hidden and height: 0, e.g. dropdown menus that animate height in
    // relay: or width: 0 (each side by its own axis' overflow), now that the content of a box too small to be a layer is kept. Overflow
    // does nothing without a box (display: contents), nor on an inline one, which is 0 wide when
    // all it holds is positioned, nor to absolutely positioned content whose containing block is
    // further up.
    const passedOver = absolute && computed.position === "static";
    if (computed.overflow !== "visible" && computed.display !== "contents" && !passedOver) {
      const { width, height } = el.getBoundingClientRect();
      if (height < 1 && computed.overflowY !== "visible") return true;
      if (width < 1 && computed.overflowX !== "visible" && computed.display !== "inline") {
        return true;
      }
    }
    if (!passedOver) absolute = computed.position === "absolute";
  } while ((el = el.parentElement));
  return false;
}

// relay: removed processImages (it needed the `file-type` package) and its private helpers
// convertDataURIToBinary and convertToSvg. See ../NOTICE.md.

export const getShadowEls = (el: Element): Element[] =>
  Array.from(el.shadowRoot?.querySelectorAll("*") || ([] as Element[])).reduce((memo, el) => {
    memo.push(el);
    memo.push(...getShadowEls(el));
    return memo;
  }, [] as Element[]);

export enum ElemTypes {
  Textarea,
  Input,
  Image,
  Picture,
  Video,
  SVG,
  SubSVG,
  Element,
}

export const getElemType = (el: Element): ElemTypes | undefined => {
  // @ts-expect-error
  if (el instanceof context.window.HTMLInputElement) {
    return ElemTypes.Input;
  }
  // @ts-expect-error
  if (el instanceof context.window.HTMLTextAreaElement) {
    return ElemTypes.Textarea;
  }
  // @ts-expect-error
  if (el instanceof context.window.HTMLPictureElement) {
    return ElemTypes.Picture;
  }
  // @ts-expect-error
  if (el instanceof context.window.HTMLImageElement) {
    return ElemTypes.Image;
  }
  // @ts-expect-error
  if (el instanceof context.window.HTMLVideoElement) {
    return ElemTypes.Video;
  }
  // @ts-expect-error
  if (el instanceof context.window.SVGSVGElement) {
    return ElemTypes.SVG;
  }
  // @ts-expect-error
  if (el instanceof context.window.SVGElement) {
    return ElemTypes.SubSVG;
  }

  // @ts-expect-error
  if (el instanceof context.window.HTMLElement) {
    return ElemTypes.Element;
  }
};

export const isElemType = (el: Element, type: ElemTypes): boolean => {
  return getElemType(el) === type;
};

export const getLineHeight = (
  el: HTMLElement,
  computedStyles: CSSStyleDeclaration
): Unit | null => {
  const computedLineHeight = parseUnits(computedStyles.lineHeight);

  if (computedLineHeight) {
    return computedLineHeight;
  }

  if (isElemType(el, ElemTypes.Input)) {
    return parseUnits(computedStyles.height);
  }

  const fontSize = parseUnits(computedStyles.fontSize)?.value;
  if (!fontSize) return null;

  return { value: Math.floor(fontSize * 1.2), unit: "PIXELS" };
};
