// The relay's own module (not upstream): the entry `bun build` bundles into
// dist/html-to-figma.js, which the leader serves at /html-to-figma.js. Loading the script in a
// page defines `window.htmlFigma`.
import { htmlToFigma } from "./browser/html-to-figma";
import { htmlToFigmaAsync } from "./html-to-figma-async";

const htmlFigma = { htmlToFigma, htmlToFigmaAsync };

(globalThis as typeof globalThis & { htmlFigma: typeof htmlFigma }).htmlFigma = htmlFigma;
