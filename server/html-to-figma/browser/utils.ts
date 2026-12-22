import { parseUnits } from "../utils";

interface ExtendedWindow extends Window {
  HTMLInputElement: HTMLInputElement;
}
interface FigmaToHtmlContext {
  window: ExtendedWindow;
  document: Document;
}

// relay: tolerate a missing `window`/`document` (bun tests import this module, then call
// setContext with a fake window)
export const context: FigmaToHtmlContext = {
  window: (typeof window === "undefined" ? undefined : window) as unknown as ExtendedWindow,
  document: (typeof document === "undefined" ? undefined : document) as Document,
};

export const setContext = (window: Window) => {
  context.document = window.document;
  // @ts-expect-error
  context.window = window;
};

// relay: upstream's replaceSvgFill missed a `fill` that was the root tag's last attribute, glued
// an added `fill` to the previous attribute and repeated the root's `>`; the fixed version lives
// in ../svg-colours.ts with its tests.
export { replaceSvgFill } from "../svg-colours";
