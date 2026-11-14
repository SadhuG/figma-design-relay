// The relay's own module (not upstream): SVG colour clean-up before Figma parses the markup.
// Figma's SVG importer drops `rgb()`/`rgba()` colours and `currentColor`, so they become hex
// (with the alpha moved to the matching *-opacity attribute).

const NUM = String.raw`(\d*\.?\d+)(%?)`;
const SEP = String.raw`(?:\s*,\s*|\s+)`;

/** `rgb()`/`rgba()` in comma or space syntax, with an optional alpha. */
export const RGB_FUNCTION = new RegExp(
  String.raw`^rgba?\(\s*${NUM}${SEP}${NUM}${SEP}${NUM}\s*(?:[,/]\s*${NUM}\s*)?\)$`,
  "i"
);

/** A colour attribute inside a tag: leading space, name, `=`, double- or single-quoted value. */
export const COLOUR_ATTRIBUTE = new RegExp(
  String.raw`(\s)(fill|stroke|stop-color|flood-color)(\s*=\s*)(?:"([^"]*)"|'([^']*)')`,
  "gi"
);

const OPACITY_ATTRIBUTE: Record<string, string> = {
  fill: "fill-opacity",
  stroke: "stroke-opacity",
  "stop-color": "stop-opacity",
  "flood-color": "flood-opacity",
};

const OPENING_TAG = /<[A-Za-z][^<>]*>/g;
const CURRENT_COLOR = /^currentcolor$/i;

const attributeRegex = (name: string) =>
  new RegExp(String.raw`(\s)${name}(\s*=\s*)(?:"([^"]*)"|'([^']*)')`, "i");

const clamp = (value: number, max: number) => Math.min(max, Math.max(0, value));
const formatAlpha = (alpha: number) => String(Math.round(alpha * 1000) / 1000);

export function parseRgb(value: string): { hex: string; alpha: number } | null {
  const match = RGB_FUNCTION.exec(value.trim());
  if (!match) return null;
  const channel = (index: number) => {
    const n = parseFloat(match[index]);
    const v = match[index + 1] ? n * 2.55 : n;
    return Math.round(clamp(v, 255)).toString(16).padStart(2, "0");
  };
  const alphaText = match[7];
  const alpha =
    alphaText === undefined
      ? 1
      : clamp(match[8] ? parseFloat(alphaText) / 100 : parseFloat(alphaText), 1);
  return { hex: `#${channel(1)}${channel(3)}${channel(5)}`, alpha };
}

function rewriteTag(tag: string, currentColour: string | undefined): string {
  const merges: Record<string, number> = {};
  let out = tag.replace(
    COLOUR_ATTRIBUTE,
    (match, space: string, name: string, eq: string, dq?: string, sq?: string) => {
      const value = (dq ?? sq ?? "").trim();
      const quote = dq !== undefined ? '"' : "'";
      const colour = CURRENT_COLOR.test(value)
        ? currentColour
          ? parseRgb(currentColour)
          : null
        : parseRgb(value);
      if (!colour) return match;

      let result = `${space}${name}${eq}${quote}${colour.hex}${quote}`;
      if (colour.alpha < 1) {
        const opacityName = OPACITY_ATTRIBUTE[name.toLowerCase()];
        if (attributeRegex(opacityName).test(tag)) merges[opacityName] = colour.alpha;
        else result += ` ${opacityName}="${formatAlpha(colour.alpha)}"`;
      }
      return result;
    }
  );
  for (const [name, alpha] of Object.entries(merges)) {
    out = out.replace(
      attributeRegex(name),
      (_m, space: string, eq: string, dq?: string, sq?: string) => {
        const existing = parseFloat(dq ?? sq ?? "");
        const value = Number.isFinite(existing) ? clamp(existing, 1) * alpha : alpha;
        return `${space}${name}${eq}"${formatAlpha(value)}"`;
      }
    );
  }
  return out;
}

/**
 * Rewrites `rgb()`/`rgba()` colours in fill, stroke, stop-color and flood-color attributes to hex
 * (alpha → the matching *-opacity attribute, multiplied into one that is already there), and
 * `currentColor` to `currentColour` (the element's computed `color`) when it is given. Text
 * content and other attributes are left alone; markup without these colours is unchanged.
 */
export function svgColours(markup: string, currentColour?: string): string {
  return markup.replace(OPENING_TAG, (tag) => rewriteTag(tag, currentColour));
}

const ROOT_FILL = attributeRegex("fill");

/**
 * Sets the root tag's `fill` to `fillColor` (the svg element's computed fill), so Figma gets
 * the colour CSS gave it. Replaces upstream's version, which missed a `fill` that was the last
 * attribute, glued an added `fill` to the previous attribute without a space and repeated the
 * root's `>`.
 */
export function replaceSvgFill(svg: string, fillColor: string): string {
  const start = svg.indexOf("<");
  const end = svg.indexOf(">");
  if (start < 0 || end < start || !fillColor) return svg;

  let body = svg.slice(start, end);
  const selfClosing = body.endsWith("/");
  if (selfClosing) body = body.slice(0, -1);
  body = body.trimEnd();

  const value = fillColor.replace(/"/g, "'");
  body = ROOT_FILL.test(body)
    ? body.replace(ROOT_FILL, (_m, space: string, eq: string) => `${space}fill${eq}"${value}"`)
    : `${body} fill="${value}"`;

  return `${svg.slice(0, start)}${body}${selfClosing ? "/" : ""}${svg.slice(end)}`;
}
