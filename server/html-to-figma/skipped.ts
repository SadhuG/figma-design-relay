// The relay's own module (not upstream): counts the CSS the importer cannot draw, so the agent
// is told what didn't come across instead of finding out in Figma.

export type SkippedCounts = Record<string, number>;

/** The computed-style properties `countSkipped` reads (a CSSStyleDeclaration fits). */
export interface SkippableStyle {
  backgroundImage?: string;
  transform?: string;
  clipPath?: string;
  filter?: string;
  backdropFilter?: string;
  mixBlendMode?: string;
  textShadow?: string;
}

const isSet = (value: string | undefined, unset: string) => !!value && value.trim() !== unset;

/** Each feature with the test that says a computed style uses it. */
const FEATURES: [feature: string, uses: (style: SkippableStyle) => boolean][] = [
  ["gradient", (s) => !!s.backgroundImage && s.backgroundImage.includes("gradient(")],
  ["transform", (s) => isSet(s.transform, "none")],
  ["clip-path", (s) => isSet(s.clipPath, "none")],
  ["filter", (s) => isSet(s.filter, "none")],
  ["backdrop-filter", (s) => isSet(s.backdropFilter, "none")],
  ["mix-blend-mode", (s) => isSet(s.mixBlendMode, "normal")],
  ["text-shadow", (s) => isSet(s.textShadow, "none")],
];

export function addSkipped(counts: SkippedCounts, feature: string, by = 1): SkippedCounts {
  counts[feature] = (counts[feature] ?? 0) + by;
  return counts;
}

/** Adds one to `counts` for each skipped feature `style` uses, and returns `counts`. */
export function countSkipped(style: SkippableStyle, counts: SkippedCounts = {}): SkippedCounts {
  for (const [feature, uses] of FEATURES) {
    if (uses(style)) addSkipped(counts, feature);
  }
  return counts;
}

/**
 * The non-inherited features of an element's computed style. `text-shadow` is inherited, so it
 * is counted once per text layer (from the text's parent) rather than on every element.
 */
export function elementSkipStyle(style: SkippableStyle): SkippableStyle {
  const { backgroundImage, transform, clipPath, filter, backdropFilter, mixBlendMode } = style;
  return { backgroundImage, transform, clipPath, filter, backdropFilter, mixBlendMode };
}

export interface PseudoStyle {
  content?: string;
  display?: string;
  visibility?: string;
  opacity?: string;
  width?: string;
  height?: string;
}

const EMPTY_STRING = /^(""|'')$/;
const isZeroPx = (value?: string) => !!value && /px$/.test(value) && parseFloat(value) === 0;

/**
 * Whether a `::before`/`::after` lost something on import: its generated content (text,
 * counters, attr(), images) is never imported, and a visible pseudo-element that produced no
 * box was dropped. Hidden ones and a zero-size empty one (the clearfix pattern) draw nothing.
 */
export function pseudoSkipped(style: PseudoStyle, producedBox: boolean): boolean {
  const content = (style.content ?? "none").trim();
  if (content === "none" || content === "normal") return false;
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
    return false;
  }
  if (!EMPTY_STRING.test(content)) return true;
  if (producedBox) return false;
  return !(isZeroPx(style.width) || isZeroPx(style.height));
}

/** Marks the root layer as made by the relay's serializer, with its non-zero skipped counts. */
export function markRelayRoot(root: Record<string, unknown>, counts: SkippedCounts): void {
  root.relaySerializer = 1;
  root.relaySkipped = Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0));
}
