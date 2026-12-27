// Counts the CSS the importer cannot draw, so the agent is told what didn't come across.

export type SkippedCounts = Record<string, number>;

/** The computed-style properties read here (a CSSStyleDeclaration fits). */
export type Style = Partial<
  Record<
    | "backgroundImage"
    | "transform"
    | "clipPath"
    | "filter"
    | "backdropFilter"
    | "mixBlendMode"
    | "maskImage"
    | "webkitMaskImage"
    | "textShadow"
    | "content"
    | "display"
    | "visibility"
    | "opacity"
    | "width"
    | "height",
    string
  >
>;

export const addSkipped = (counts: SkippedCounts, feature: string, by = 1): void => {
  counts[feature] = (counts[feature] ?? 0) + by;
};

const isSet = (value: string | undefined, unset = "none") => !!value && value.trim() !== unset;

/** A computed matrix that moves nothing (e.g. left by a finished animation). */
const isIdentity = (transform: string): boolean =>
  ["matrix(1,0,0,1,0,0)", "matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1)"].includes(
    transform.replace(/\s/g, "")
  );

/** Adds one for each feature an element's (or pseudo-element's) style uses. */
export const countSkipped = (style: Style, counts: SkippedCounts): void => {
  const uses = {
    gradient: style.backgroundImage?.includes("gradient("),
    transform: isSet(style.transform) && !isIdentity(style.transform!),
    "clip-path": isSet(style.clipPath),
    filter: isSet(style.filter),
    "backdrop-filter": isSet(style.backdropFilter),
    "mix-blend-mode": isSet(style.mixBlendMode, "normal"),
    // An icon drawn as a colour behind a mask arrives as a solid box.
    mask: isSet(style.maskImage || style.webkitMaskImage),
  };
  for (const [feature, used] of Object.entries(uses)) if (used) addSkipped(counts, feature);
};

/** `text-shadow` is inherited, so it is counted once per text layer, not on every element. */
export const countTextSkipped = (style: Style, counts: SkippedCounts): void => {
  if (isSet(style.textShadow)) addSkipped(counts, "text-shadow");
};

const isZeroPx = (value = "") => /px$/.test(value) && parseFloat(value) === 0;

/**
 * Whether a `::before`/`::after` lost something on import: its generated content is never
 * imported, and a visible pseudo-element that produced no box was dropped. Hidden ones and a
 * zero-size empty one (the clearfix pattern) draw nothing.
 */
export const pseudoSkipped = (style: Style, producedBox: boolean): boolean => {
  const content = style.content?.trim() ?? "none";
  if (content === "none" || content === "normal") return false;
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
    return false;
  }
  if (content !== '""' && content !== "''") return true;
  return !producedBox && !isZeroPx(style.width) && !isZeroPx(style.height);
};
