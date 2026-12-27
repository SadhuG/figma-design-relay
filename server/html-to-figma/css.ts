// Computed CSS values → what a Figma layer can hold.

export interface Colour {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** An `rgb()`/`rgba()` colour as Figma's 0–1 channels; null for a transparent or other one. */
export const getRgb = (text: string): Colour | null => {
  const [, r, g, b, a] =
    text.match(/rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)/)?.map(parseFloat) ?? [];
  if (r === undefined || a === 0) return null;
  const channel = (value: number) => Math.trunc(value) / 255;
  return { r: channel(r), g: channel(g), b: channel(b), a: Number.isNaN(a) ? 1 : a };
};

export const solidPaint = ({ r, g, b, a }: Colour) => ({
  type: "SOLID",
  color: { r, g, b },
  opacity: a,
});

/** The number in a `px` length; 0 for anything else. */
export const px = (text: string): number => (/px$/.test(text) && parseFloat(text)) || 0;

export const pixels = (text: string) => {
  const value = px(text);
  return value ? { unit: "PIXELS", value } : null;
};

/** A corner radius: pixels, or a percentage of `relative`. */
export const radius = (text: string, relative: number): number =>
  px(text) || (/%$/.test(text) && relative * (parseInt(text) / 100)) || 0;

const OUTSIDE_BRACKETS = String.raw`(?![^(]*\))`;

/** A computed `box-shadow` as Figma drop shadows. */
export const shadowsOf = (boxShadow: string) =>
  boxShadow.split(new RegExp(`,${OUTSIDE_BRACKETS}`)).map((shadow) => {
    // Browsers put the colour first; its place in the source syntax is last.
    const parts = shadow
      .trim()
      .replace(/^(rgba?\(.+?\))(.+)$/, "$2 $1")
      .trim()
      .split(new RegExp(String.raw`\s${OUTSIDE_BRACKETS}`))
      .filter((part) => part !== "inset");
    const last = parts[parts.length - 1];
    const text = /^(0|[0-9]+[a-zA-Z%]+)$/.test(last) ? "rgba(0, 0, 0, 1)" : last;
    const color = getRgb(text);
    if (!color) console.error("Parse color error: " + text);
    const [x, y, blur, spread] = parts.filter((part) => part !== text).map(px);
    return {
      color: color ?? { r: 0, g: 0, b: 0, a: 1 },
      type: "DROP_SHADOW",
      radius: blur,
      spread,
      blendMode: "NORMAL",
      visible: true,
      offset: { x, y },
    };
  });

/** A computed `font-weight` as a number from 1 to 1000, else undefined. */
export const parseFontWeight = (value = ""): number | undefined => {
  const weight = { normal: 400, bold: 700 }[value] ?? Number(value);
  return weight >= 1 && weight <= 1000 ? weight : undefined;
};

/**
 * The text a computed `content` draws: its quoted strings joined, with CSS escapes decoded.
 * Strings inside a function (`url("…")`, `counter(…, "…")`) and alternative text after a
 * top-level `/` draw nothing here; `counter()`, `attr()`, quotes and images add no text, though
 * the pseudo-element still has a box.
 */
export const pseudoContentText = (content = ""): string => {
  let text = "";
  let depth = 0;
  for (const [token, double, single] of content.matchAll(
    /"((?:\\[^]|[^"\\])*)"?|'((?:\\[^]|[^'\\])*)'?|[()/]/g
  )) {
    if (token === "(") depth++;
    else if (token === ")") depth = Math.max(0, depth - 1);
    else if (depth > 0) continue;
    else if (token === "/") break;
    else text += decodeEscapes(double ?? single);
  }
  return text;
};

/** Up to six hex digits are a code point (then one optional space); else the character itself. */
const decodeEscapes = (text: string): string =>
  text.replace(/\\(?:([0-9a-f]{1,6})\s?|([^]))/gi, (_, hex?: string, char?: string) => {
    if (!hex) return char === "\n" ? "" : char!;
    const code = parseInt(hex, 16);
    const valid = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
    return valid ? String.fromCodePoint(code) : "\ufffd";
  });

// ---------------------------------------------------------------- SVG colours
// Figma's SVG importer drops `rgb()`/`rgba()` colours and `currentColor`, so they become hex, with
// the alpha moved to the matching *-opacity attribute.

const NUM = String.raw`(\d*\.?\d+%?)`;
const SEP = String.raw`(?:\s*,\s*|\s+)`;
const RGB_FUNCTION = new RegExp(
  String.raw`^rgba?\(\s*${NUM}${SEP}${NUM}${SEP}${NUM}\s*(?:[,/]\s*${NUM}\s*)?\)$`,
  "i"
);

/** An attribute inside a tag: leading space, name, `=`, double- or single-quoted value. */
const attribute = (name: string, flags = "i") =>
  new RegExp(String.raw`(\s)(${name})(\s*=\s*)(?:"([^"]*)"|'([^']*)')`, flags);
const COLOUR_ATTRIBUTE = attribute("fill|stroke|stop-color|flood-color", "gi");

const clamp = (value: number, max: number) => Math.min(max, Math.max(0, value));

const parseRgb = (value: string): { hex: string; alpha: number } | null => {
  const [, ...parts] = RGB_FUNCTION.exec(value.trim()) ?? [];
  if (parts.length === 0) return null;
  const scaled = (part: string, max: number) =>
    clamp(part.endsWith("%") ? parseFloat(part) * (max / 100) : parseFloat(part), max);
  const [r, g, b] = parts.map((part) =>
    Math.round(scaled(part ?? "0", 255))
      .toString(16)
      .padStart(2, "0")
  );
  return { hex: `#${r}${g}${b}`, alpha: scaled(parts[3] ?? "1", 1) };
};

const rewriteTag = (tag: string, currentColour = ""): string => {
  let out = tag;
  for (const [match, space, name, eq, dq, sq] of tag.matchAll(COLOUR_ATTRIBUTE)) {
    const value = (dq ?? sq).trim();
    const colour = parseRgb(/^currentcolor$/i.test(value) ? currentColour : value);
    if (!colour) continue;
    const quote = dq === undefined ? "'" : '"';
    const opacity = `${name.toLowerCase().replace("-color", "")}-opacity`;
    const own = attribute(opacity).exec(tag);
    const existing = parseFloat(own?.[4] ?? own?.[5] ?? "1");
    const alpha = colour.alpha * (Number.isNaN(existing) ? 1 : clamp(existing, 1));
    const written = `${opacity}="${Math.round(alpha * 1000) / 1000}"`;
    out = out.replace(match, () => {
      const added = colour.alpha < 1 && !own ? ` ${written}` : "";
      return `${space}${name}${eq}${quote}${colour.hex}${quote}${added}`;
    });
    if (colour.alpha < 1 && own) out = out.replace(own[0], () => `${own[1]}${written}`);
  }
  return out;
};

/**
 * Rewrites `rgb()`/`rgba()` in fill, stroke, stop-color and flood-color attributes to hex, and
 * `currentColor` to `currentColour` (the element's computed `color`) when that is given.
 */
export const svgColours = (markup: string, currentColour?: string): string =>
  markup.replace(/<[A-Za-z][^<>]*>/g, (tag) => rewriteTag(tag, currentColour));

/** Sets the root tag's `fill` to the svg element's computed fill: the colour CSS gave it. */
export const replaceSvgFill = (svg: string, fill: string): string =>
  svg.replace(/<([^>]*?)\s*(\/?)>/, (tag, body: string, slash: string) => {
    if (!fill) return tag;
    const value = `fill="${fill.replace(/"/g, "'")}"`;
    const own = attribute("fill").exec(body);
    return own
      ? `<${body.replace(own[0], () => own[1] + value)}${slash}>`
      : `<${body} ${value}${slash}>`;
  });
