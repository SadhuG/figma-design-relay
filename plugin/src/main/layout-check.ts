/**
 * `check_layout`: the rules are pure functions over a plain `CheckNode` snapshot, and a walker
 * builds that snapshot from Figma-shaped nodes passed in.
 */
import {
  isCovered,
  isOutside,
  isTurned,
  reachPast,
  shapeOf,
  shapesClash,
  type Affine,
  type Box,
  type LocalFrame,
  type Shape,
} from "./layout-geometry";
import { compact, isRecord, messageOf, num, toHex } from "./util";

export type { Box } from "./layout-geometry";

export type FindingKind =
  | "text-overflow"
  | "overlap"
  | "outside-clip"
  | "missing-font"
  | "mixed-font"
  | "empty-frame"
  | "zero-size"
  | "hidden-exported"
  | "hardcoded-color";

export interface Finding {
  nodeId: string;
  name: string;
  kind: FindingKind;
  message: string;
}

/** What the rules need to know about one layer. Optional fields are absent when not relevant. */
export interface CheckNode {
  id: string;
  name: string;
  type: string;
  visible: boolean;
  /** Layout box, in the same coordinate space as the siblings' boxes. */
  box: Box;
  /** Where the glyphs or strokes actually paint (Figma's absoluteRenderBounds). */
  renderBox?: Box;
  /** Its absolute transform and own size, when Figma gave them: turned layers need them. */
  frame?: LocalFrame;
  clipsContent?: boolean;
  layoutMode?: string;
  textAutoResize?: string;
  /** The largest font size in a text layer; glyphs may overhang the line box by a share of it. */
  maxFontSize?: number;
  /** How many export settings the layer has. */
  exportSettings?: number;
  /** Fonts a text layer uses, as `fontKey` strings (family|style). */
  fontNames?: string[];
  /** The layer's whole fill stack, hidden paints included. Only read in a deep check. */
  paints?: PaintInfo[];
  /** A paint style is applied to the layer's fills: the colour rule leaves the layer alone. */
  fillStyled?: boolean;
  /** It has a visible fill or stroke. */
  painted?: boolean;
  /** Visible effects or strokes widen the render bounds, so text overflow cannot be judged. */
  decorated?: boolean;
  /** Figma gave no absolute bounding box, so geometry rules skip it. */
  boxless?: boolean;
  /** Its children were not all walked (the node limit was hit), so it may not really be empty. */
  partial?: boolean;
  /** On a requested root only: the clipping frames above it, nearest first. */
  ancestorClips?: ClipFrame[];
  /** On a requested root only: it sits inside an instance. */
  underInstance?: boolean;
  /** On a requested root only: its parent's layout mode, to tell a spacer. */
  parentLayout?: string;
  children: CheckNode[];
}

interface ClipFrame {
  name: string;
  shape: Shape;
}

/** One paint as the colour rule compares it. */
export interface PaintInfo {
  /** `SOLID`, `GRADIENT_LINEAR`, `IMAGE`, … */
  type: string;
  visible: boolean;
  /** A solid paint's RGB, 0-1 per channel. */
  color?: RGB;
  /** The opacity it paints with: the paint's opacity times its colour's alpha. */
  opacity: number;
  blendMode: string;
  /** Its colour is bound to a variable. */
  bound: boolean;
  /** A colour variable that resolves, for this very layer, to exactly this paint. */
  variable?: string;
  /** Some colour variable has this RGB in a mode, but it is not provably this paint here. */
  near?: boolean;
}

/** A local paint style and its whole paint stack, hidden paints included. */
export interface PaintStyleEntry {
  name: string;
  paints: PaintInfo[];
}

/** A local colour variable: every mode's value, and its value for one layer when the API has it. */
export interface VariableCandidate {
  name: string;
  values: unknown[];
  resolveForConsumer?: (node: unknown) => { value: unknown };
}

export interface CheckOptions {
  maxFindings?: number;
  deep?: boolean;
  /** `fontKey`s that the font catalogue does not have. */
  missingFonts?: Set<string>;
  /** Share of the smaller layer's area two siblings must overlap by to be flagged. */
  overlapThreshold?: number;
  paintStyles?: PaintStyleEntry[];
}

export interface CheckResult {
  findings: Finding[];
  total: number;
  truncated: boolean;
  /** Text layers left out of the overflow check because of effects or strokes; absent when 0. */
  skippedText?: number;
  /** Pairs with a turned layer judged by their boxes, past MAX_SHAPE_CHECKS; absent when 0. */
  boxCompared?: number;
}

export const DEFAULT_MAX_FINDINGS = 200;
export const MAX_CHECK_NODES = 5000;
const DEFAULT_OVERLAP_THRESHOLD = 0.1;
/** Slack, in px, for sub-pixel rounding in Figma's bounds. */
const TOLERANCE = 1;
/** Glyphs (descenders, ascenders, italics) may paint past the line box by this share of the size. */
const GLYPH_OVERHANG = 0.25;

/**
 * How many pairs with a turned layer one frame compares by shape, so a frame full of them stays
 * fast. The rest are judged by their boxes: that may report a pair that does not touch, but never
 * leaves out one that does.
 */
const MAX_SHAPE_CHECKS = 200_000;

export const fontKey = ({ family, style }: { family: string; style: string }): string =>
  `${family}|${style}`;

const px = (n: number): string => `${Math.round(n * 10) / 10} px`;
const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** How far a box reaches past another, per axis. */
const spill = (box: Box, outer: Box): { x: number; y: number } => ({
  x: Math.max(outer.x - box.x, box.x + box.w - (outer.x + outer.w), 0),
  y: Math.max(outer.y - box.y, box.y + box.h - (outer.y + outer.h), 0),
});

const contains = (outer: Box, inner: Box): boolean => {
  const { x, y } = spill(inner, outer);
  return Math.max(x, y) <= TOLERANCE;
};

/**
 * Overlapping sibling pairs, by index: the first `room` in layer order, and how many there are.
 * Two upright layers compare by their boxes, which is quick and exact.
 */
function overlappingPairs(kids: CheckNode[], threshold: number, room: number) {
  const entries = kids
    .map(({ visible, boxless, box, frame }, index) => {
      const shape = shapeOf(box, frame);
      return { box, index, shape, turned: isTurned(frame), skipped: !visible || boxless };
    })
    // A line has no area of its own, whichever way it runs: it cannot share any.
    .filter(({ skipped, shape }) => !skipped && shape.area > 1e-6)
    .sort((a, b) => a.box.x - b.box.x);
  type Entry = (typeof entries)[number];
  const boxesClash = (a: Entry, b: Entry, shared: number) => {
    const [outer, inner] = a.shape.area >= b.shape.area ? [a, b] : [b, a];
    if (shared / inner.shape.area <= threshold) return false;
    // A smaller layer sitting inside a bigger one is layering (a label on a card), not a clash.
    const inside = !outer.turned && contains(outer.box, inner.box);
    return !inside || inner.shape.area >= 0.9 * outer.shape.area;
  };

  /** Pairs as keys whose numeric order is layer order, trimmed as they grow. */
  let kept: number[] = [];
  let worst = Infinity;
  const trim = () => {
    kept = kept.sort((a, b) => a - b).slice(0, room);
  };
  let count = 0;
  let turnedPairs = 0;
  entries.forEach((a, i) => {
    for (let j = i + 1; j < entries.length && entries[j].box.x < a.box.x + a.box.w; j++) {
      const b = entries[j];
      const w = Math.min(a.box.x + a.box.w, b.box.x + b.box.w) - Math.max(a.box.x, b.box.x);
      const h = Math.min(a.box.y + a.box.h, b.box.y + b.box.h) - Math.max(a.box.y, b.box.y);
      if (w <= 0 || h <= 0) continue;
      const byShape = (a.turned || b.turned) && ++turnedPairs <= MAX_SHAPE_CHECKS;
      const clash = byShape
        ? shapesClash(a.shape, b.shape, threshold, TOLERANCE)
        : boxesClash(a, b, w * h);
      if (!clash) continue;
      count++;
      const key = Math.max(a.index, b.index) * kids.length + Math.min(a.index, b.index);
      if (key >= worst) continue;
      kept.push(key);
      if (kept.length < 2 * room + 1000) continue;
      trim();
      worst = kept[room - 1] ?? 0;
    }
  });
  trim();
  return {
    pairs: kept.map((key) => ({ upper: Math.floor(key / kids.length), lower: key % kids.length })),
    count,
    boxCompared: Math.max(0, turnedPairs - MAX_SHAPE_CHECKS),
  };
}

/** What `visit` carries down the tree. */
interface Above {
  /** Below an instance only text and font rules run: the rest is fixed in the main component. */
  inInstance?: boolean;
  parentLayout?: string;
  /** The clipping frames above a layer, nearest first, that it must stay inside. */
  clips: ClipFrame[];
  /** The spills already reported above, which may account for a child's past the same clip. */
  reported: ReadonlyArray<{ clip: ClipFrame; shape: Shape }>;
}

/** Runs every rule over the snapshot. Findings come in tree order; `total` counts all of them. */
export function checkLayout(root: CheckNode, opts: CheckOptions = {}): CheckResult {
  const {
    maxFindings = DEFAULT_MAX_FINDINGS,
    overlapThreshold = DEFAULT_OVERLAP_THRESHOLD,
    missingFonts,
    paintStyles = [],
  } = opts;
  const findings: Finding[] = [];
  let total = 0;
  let skippedText = 0;
  let boxCompared = 0;

  const add = ({ id, name }: CheckNode, kind: FindingKind, message: string) => {
    total++;
    if (findings.length < maxFindings) findings.push({ nodeId: id, name, kind, message });
  };

  const checkText = (node: CheckNode) => {
    const { box, renderBox, textAutoResize: mode, fontNames = [] } = node;
    if (node.decorated && !node.boxless) skippedText++;
    // Auto-width text grows itself, and auto-height text grows down.
    else if (renderBox && !node.boxless && mode !== "WIDTH_AND_HEIGHT") {
      const { x, y } = spill(renderBox, box);
      const allowed = TOLERANCE + GLYPH_OVERHANG * (node.maxFontSize ?? 0);
      const over = Math.max(x > TOLERANCE ? x : 0, mode !== "HEIGHT" && y > allowed ? y : 0);
      if (over > 0) {
        add(
          node,
          "text-overflow",
          `Text overflows its box by ${px(over)}. Set it to auto-height or widen the frame.`
        );
      }
    }
    for (const key of fontNames.filter((font) => missingFonts?.has(font))) {
      add(
        node,
        "missing-font",
        `Font ${key.replace("|", " / ")} is not available. Call list_fonts for the styles you can use, then change the font.`
      );
    }
    const families = [...new Set(fontNames.map((key) => key.split("|")[0]))];
    if (families.length > 1) {
      add(
        node,
        "mixed-font",
        `Text mixes ${families.length} font families (${families.join(", ")}). Pick one family unless the mix is intended.`
      );
    }
  };

  /**
   * A style or variable is recommended only in the one provably safe case: the layer's stack is a
   * single plain paint, and the style is one plain paint of exactly that RGB, or the variable
   * resolves to it here. A fill that some other colour comes near is reported without one.
   */
  const checkColours = (node: CheckNode, paints: PaintInfo[]) => {
    const single = isSinglePlain(paints);
    const style =
      single &&
      paintStyles.find(
        (s) => isSinglePlain(s.paints) && sameRgb(s.paints[0].color, paints[0].color)
      );
    for (const paint of paints.filter(isHardcoded)) {
      const near =
        paint.near || paintStyles.some((s) => s.paints.some((p) => sameRgb(p.color, paint.color)));
      const fix = style
        ? `The paint style "${style.name}" has exactly this fill; apply it.`
        : single && paint.variable
          ? `The variable "${paint.variable}" resolves to exactly this colour here; bind it.`
          : near &&
            "A local colour style or variable has a similar colour, but none is recommended: only a single opaque, unblended, unbound fill gets a recommendation.";
      if (!fix) continue;
      const percent = Math.round(Math.min(1, Math.max(0, paint.opacity)) * 100);
      const colour = toHex(paint.color!).toUpperCase() + (percent < 100 ? ` at ${percent}%` : "");
      add(node, "hardcoded-color", `Fill ${colour} is hard-coded. ${fix}`);
    }
  };

  /** Reports the clip that cuts a child the most, and returns it with the child's shape. */
  const checkClips = (child: CheckNode, { clips, reported }: Above): Above["reported"] => {
    // A line has no height or no width but still a length; only a point has nothing to cut.
    const sizeless = child.box.w <= 0 && child.box.h <= 0;
    if (clips.length === 0 || !child.visible || child.boxless || sizeless) return [];
    const shape = shapeOf(child.box, child.frame);
    const [hit] = clips
      .map((clip) => ({ clip, cut: reachPast(shape, clip.shape) }))
      .filter(({ clip, cut }) => {
        if (cut <= TOLERANCE) return false;
        return !reported.some(
          (above) => above.clip === clip && isCovered(shape, clip.shape, above.shape, TOLERANCE)
        );
      })
      .map((hit) => ({ ...hit, gone: isOutside(shape, hit.clip.shape) }))
      .sort((a, b) => Number(b.gone) - Number(a.gone) || b.cut - a.cut);
    if (!hit) return [];
    const { name } = hit.clip;
    add(
      child,
      "outside-clip",
      hit.gone
        ? `Layer is entirely outside "${name}", which clips its content, so it is invisible. Move it inside or turn off Clip content.`
        : `${px(hit.cut)} of the layer is cut off by "${name}", which clips its content. Move it inside or turn off Clip content.`
    );
    return [{ clip: hit.clip, shape }];
  };

  const visit = (node: CheckNode, above: Above) => {
    const { type, box, children, visible } = node;
    if (!visible) {
      if (node.exportSettings && !above.inInstance) {
        add(
          node,
          "hidden-exported",
          `Hidden layer has ${plural(node.exportSettings, "export setting")}, so it is exported while invisible. Show the layer or remove its export settings.`
        );
      }
      return;
    }
    /** A page or the selection has no size, and clips nothing. */
    const structural = type === "PAGE" || type === "ROOT";
    if (!above.inInstance && !structural && type !== "LINE" && type !== "VECTOR") {
      if (box.w <= 0 || box.h <= 0) {
        add(
          node,
          "zero-size",
          `Layer has no ${box.w <= 0 ? "width" : "height"}, so it draws nothing. Resize it or delete it.`
        );
      }
      const spacer = ["HORIZONTAL", "VERTICAL", "GRID"].includes(above.parentLayout ?? "");
      const empty = children.length === 0 && !node.painted && !node.partial;
      if (type === "FRAME" && empty && !spacer) {
        add(node, "empty-frame", "Frame is empty and has no fill or stroke. Delete it or fill it.");
      }
    }
    if (type === "TEXT") checkText(node);
    if (opts.deep && !above.inInstance && node.paints && !node.fillStyled) {
      checkColours(node, node.paints);
    }

    const inInstance = above.inInstance || type === "INSTANCE";
    // A frame that does not clip passes its ancestors' clips down.
    const clips = inInstance
      ? []
      : node.clipsContent && !structural && !node.boxless
        ? [{ name: node.name, shape: shapeOf(box, node.frame) }, ...above.clips]
        : above.clips;
    // A requested root brings its own clips and instance state from above the walk.
    const below = children.map((child): Above => {
      const own = child.underInstance ? [] : (child.ancestorClips ?? clips);
      const at = {
        inInstance: inInstance || child.underInstance,
        parentLayout: child.parentLayout ?? node.layoutMode,
        clips: own,
        reported: above.reported,
      };
      return { ...at, reported: [...checkClips(child, at), ...above.reported] };
    });
    if (!inInstance && node.layoutMode === "NONE") {
      const room = Math.max(0, maxFindings - findings.length);
      const found = overlappingPairs(children, overlapThreshold, room);
      total += found.count - found.pairs.length;
      boxCompared += found.boxCompared;
      for (const { upper, lower } of found.pairs) {
        add(
          children[upper],
          "overlap",
          `Layer overlaps "${children[lower].name}" in a frame without auto layout. Move one of them, or put the frame on auto layout.`
        );
      }
    }
    children.forEach((child, i) => visit(child, below[i]));
  };

  visit(root, { clips: [], reported: [] });
  return {
    findings,
    total,
    truncated: total > findings.length,
    ...(skippedText > 0 ? { skippedText } : {}),
    ...(boxCompared > 0 ? { boxCompared } : {}),
  };
}

// --- Colours ---

const isRgb = (value: unknown): value is RGB & { a?: unknown } =>
  isRecord(value) && [value.r, value.g, value.b].every((channel) => typeof channel === "number");

/** Channels must match exactly; this only absorbs floating-point noise. */
const sameRgb = (a: RGB | undefined, b: RGB | undefined): boolean =>
  !!a &&
  !!b &&
  (["r", "g", "b"] as const).every((channel) => Math.abs(a[channel] - b[channel]) <= 1e-6);

/** Compared before any rounding: a 99.9% fill must not pass, as a swap would visibly change it. */
const isOpaque = (alpha: number): boolean => Math.abs(alpha - 1) <= 1e-4;

/** A solid paint that shows and is not bound to a variable. */
const isHardcoded = (paint: PaintInfo): boolean =>
  paint.type === "SOLID" && paint.visible && !paint.bound && !!paint.color;

/** The one kind of paint stack a recommendation is offered for, or matched against. */
const isSinglePlain = ([paint, ...rest]: PaintInfo[]): boolean =>
  !!paint &&
  rest.length === 0 &&
  isHardcoded(paint) &&
  paint.blendMode === "NORMAL" &&
  isOpaque(paint.opacity);

/** A paint list as the colour rule compares it. Only a paint's own variable binding is read. */
const paintInfos = (paints: unknown): PaintInfo[] =>
  (Array.isArray(paints) ? (paints as unknown[]) : []).map((raw) => {
    const paint = isRecord(raw) ? raw : {};
    const { type, color, blendMode, boundVariables } = paint;
    const { a } = isRecord(color) ? color : {};
    const solid = type === "SOLID" && isRgb(color);
    return {
      type: typeof type === "string" ? type : "UNKNOWN",
      visible: paint.visible !== false,
      opacity:
        (typeof paint.opacity === "number" ? paint.opacity : 1) * (typeof a === "number" ? a : 1),
      blendMode: typeof blendMode === "string" ? blendMode : "NORMAL",
      bound: isRecord(boundVariables) && Boolean(boundVariables.color),
      ...(solid ? { color: { r: color.r, g: color.g, b: color.b } } : {}),
    };
  });

export const paintStyleEntries = (
  styles: { name: string; paints: readonly unknown[] }[]
): PaintStyleEntry[] => styles.map(({ name, paints }) => ({ name, paints: paintInfos(paints) }));

/**
 * What the variables say about one hard-coded paint on `consumer`: `near` when some variable has
 * its RGB in some mode and, when `eligible`, the first one that resolves to exactly it here.
 */
function matchVariables(
  { color }: PaintInfo,
  eligible: boolean,
  consumer: unknown,
  variables: readonly VariableCandidate[]
): Pick<PaintInfo, "near" | "variable"> {
  const matches = (value: unknown): value is RGB & { a?: unknown } =>
    isRgb(value) && sameRgb(value, color);
  const near = variables.filter(({ values }) => values.some(matches));
  if (near.length === 0) return {};
  const exact = near.find((candidate) => {
    try {
      const value = candidate.resolveForConsumer?.(consumer)?.value;
      return matches(value) && isOpaque(typeof value.a === "number" ? value.a : 1);
    } catch {
      return false;
    }
  });
  return { near: true, ...(eligible && exact ? { variable: exact.name } : {}) };
}

/** The slice of Figma's API the colour sources come from; FigJam has neither. */
export interface ColourSourceEnv {
  variables?: {
    getLocalVariablesAsync: (type: "COLOR") => Promise<
      Array<{
        name: string;
        variableCollectionId: string;
        valuesByMode: Record<string, unknown>;
        resolveForConsumer?: (node: never) => { value: unknown };
      }>
    >;
    getLocalVariableCollectionsAsync: () => Promise<{ id: string; defaultModeId: string }[]>;
  };
  getLocalPaintStylesAsync?: () => Promise<{ name: string; paints: readonly unknown[] }[]>;
}

/**
 * The colours a deep check matches hard-coded fills against. A source the editor lacks, or that
 * fails, is skipped and named in `notes`: the rest of the check still runs.
 */
export async function loadColourSources(env: ColourSourceEnv): Promise<{
  variables?: VariableCandidate[];
  paintStyles?: PaintStyleEntry[];
  notes: string[];
}> {
  let failed = false;
  const load = async <T>(read: (() => Promise<T>) | false | undefined): Promise<T | undefined> => {
    try {
      return read ? await read() : undefined;
    } catch {
      failed = true;
      return undefined;
    }
  };
  const list = await load(env.variables && (() => env.variables!.getLocalVariablesAsync("COLOR")));
  const styles = await load(
    env.getLocalPaintStylesAsync && (() => env.getLocalPaintStylesAsync!())
  );
  const variables = list?.map((variable) => ({
    name: variable.name,
    values: Object.values(variable.valuesByMode),
    ...(typeof variable.resolveForConsumer === "function"
      ? { resolveForConsumer: (node: unknown) => variable.resolveForConsumer!(node as never) }
      : {}),
  }));
  const why = failed ? "could not be read" : "are not available in this editor";
  const matchedOnly = (missing: string, had: string) =>
    `Colour ${missing} ${why}, so hard-coded colours were only matched against colour ${had}.`;
  const notes =
    list && styles
      ? []
      : list
        ? [matchedOnly("styles", "variables")]
        : styles
          ? [matchedOnly("variables", "styles")]
          : [
              `Colour variables and colour styles ${why}, so the hard-coded colour check was skipped.`,
            ];
  return { variables, paintStyles: styles && paintStyleEntries(styles), notes };
}

// --- The walk ---

type Rectangle = { x: number; y: number; width: number; height: number };

/** The slice of a Figma node the walker reads. */
export interface SourceNode extends Partial<Rectangle> {
  id: string;
  name: string;
  type: string;
  visible?: boolean;
  absoluteBoundingBox?: Rectangle | null;
  absoluteRenderBounds?: Rectangle | null;
  absoluteTransform?: Affine;
  clipsContent?: boolean;
  layoutMode?: string;
  textAutoResize?: string;
  exportSettings?: readonly unknown[];
  characters?: string;
  fontName?: unknown;
  fills?: unknown;
  fillStyleId?: unknown;
  fontSize?: unknown;
  getStyledTextSegments?: (
    fields: string[]
  ) => readonly { fontSize?: unknown; fontName?: { family: string; style: string } }[];
  strokes?: unknown;
  effects?: unknown;
  boundVariables?: { fills?: unknown } | undefined;
  children?: readonly SourceNode[];
  /** Read only for a requested root, to find the clips above the walk. */
  parent?: SourceNode | null;
}

const fromRect = (r: Rectangle): Box => ({ x: r.x, y: r.y, w: r.width, h: r.height });

/** Undefined for a value Figma refuses to give: the rules that need it then skip the layer. */
const attempt = <T>(read: () => T): T | undefined => {
  try {
    return read();
  } catch {
    return undefined;
  }
};

const localFrameOf = (source: SourceNode): LocalFrame | undefined =>
  attempt(() => {
    const { absoluteTransform: transform, width: w, height: h } = source;
    if (!transform || typeof w !== "number" || typeof h !== "number") return undefined;
    const valid =
      transform.length === 2 &&
      transform.every((row) => row.length === 3 && row.every(Number.isFinite));
    return valid ? { transform, w, h } : undefined;
  });

/** What sits above a requested root, as a walk from its page would pass it down. */
const contextAbove = (
  root: SourceNode
): Pick<CheckNode, "ancestorClips" | "underInstance" | "parentLayout"> => {
  const parents: SourceNode[] = [];
  let up = attempt(() => root.parent);
  for (; up && up.type !== "PAGE" && up.type !== "DOCUMENT"; up = up.parent) parents.push(up);
  const underInstance = parents.some(({ type }) => type === "INSTANCE");
  const clips = parents
    .filter((node) => node.clipsContent && node.visible !== false && node.absoluteBoundingBox)
    .map((node) => ({
      name: node.name,
      shape: shapeOf(fromRect(node.absoluteBoundingBox!), localFrameOf(node)),
    }));
  return compact({
    underInstance: underInstance || undefined,
    ancestorClips: !underInstance && clips.length > 0 ? clips : undefined,
    parentLayout: (!underInstance && parents[0]?.layoutMode) || undefined,
  });
};

const hasVisible = (list: unknown): boolean =>
  Array.isArray(list) && list.some((entry) => isRecord(entry) && entry.visible !== false);

const fontNamesOf = (node: SourceNode): string[] | undefined => {
  const segments = (node.characters && node.getStyledTextSegments?.(["fontName"])) || [];
  const keys = new Set(segments.flatMap(({ fontName }) => (fontName ? [fontKey(fontName)] : [])));
  if (keys.size > 0) return [...keys];
  return isRecord(node.fontName) ? [fontKey(node.fontName as never)] : undefined;
};

const maxFontSizeOf = (node: SourceNode): number | undefined => {
  if (typeof node.fontSize === "number") return node.fontSize;
  const sizes = (node.getStyledTextSegments?.(["fontSize"]) ?? []).flatMap(
    ({ fontSize }) => num(fontSize) ?? []
  );
  return sizes.length > 0 ? Math.max(...sizes) : undefined;
};

export interface WalkOptions {
  limit: number;
  deep: boolean;
  /** Called once per node; a returned promise is awaited, so the host can yield to Figma. */
  tick?: () => Promise<void> | undefined;
  /** Colour variables, resolved per layer in a deep walk. */
  variables?: readonly VariableCandidate[];
}

/** Builds the snapshot of `roots`, visiting at most `limit` nodes and never entering hidden ones. */
export async function walkSnapshot(
  roots: readonly SourceNode[],
  { limit, deep, tick, variables = [] }: WalkOptions
): Promise<{ root: CheckNode; walkedNodes: number; stopped: boolean }> {
  let walkedNodes = 0;
  let stopped = false;

  const describe = (source: SourceNode): CheckNode => {
    const { id, name, type, absoluteBoundingBox: rect, absoluteRenderBounds: render } = source;
    const { x = 0, y = 0, width: w = 0, height: h = 0 } = source;
    const base = {
      id,
      name,
      type,
      visible: source.visible !== false,
      box: rect ? fromRect(rect) : { x, y, w, h },
      boxless: rect ? undefined : true,
      frame: localFrameOf(source),
      exportSettings: source.exportSettings?.length || undefined,
      children: [],
    };
    if (!base.visible) return compact(base);
    const strokes = hasVisible(source.strokes);
    const text = type === "TEXT";
    const paints = deep ? paintInfos(source.fills) : undefined;
    const eligible = !!paints && isSinglePlain(paints);
    return compact({
      ...base,
      renderBox: render ? fromRect(render) : undefined,
      clipsContent: source.clipsContent,
      layoutMode: source.layoutMode,
      textAutoResize: source.textAutoResize,
      painted: strokes || hasVisible(source.fills),
      decorated: strokes || hasVisible(source.effects) || undefined,
      fontNames: text ? attempt(() => fontNamesOf(source)) : undefined,
      maxFontSize: text ? attempt(() => maxFontSizeOf(source)) : undefined,
      fillStyled: deep
        ? typeof source.fillStyleId === "string" && source.fillStyleId !== ""
        : undefined,
      paints: paints?.map((paint) =>
        isHardcoded(paint)
          ? { ...paint, ...matchVariables(paint, eligible, source, variables) }
          : paint
      ),
    });
  };

  /** Builds each source into `into`; false once the limit is reached. */
  const buildAll = async (sources: readonly SourceNode[], into: CheckNode[]): Promise<boolean> => {
    for (const source of sources) {
      if (walkedNodes >= limit) {
        stopped = true;
        return false;
      }
      const pending = tick?.();
      if (pending) await pending;
      walkedNodes++;
      const node = describe(source);
      into.push(node);
      const complete = !node.visible || (await buildAll(source.children ?? [], node.children));
      if (!complete) node.partial = true;
    }
    return true;
  };

  const children: CheckNode[] = [];
  await buildAll(roots, children);
  const seeds = children.map((_, i) => contextAbove(roots[i]));
  children.forEach((node, i) => Object.assign(node, seeds[i]));
  // A seeded root is tested as a child of the selection, so it meets its own ancestors' clips.
  const single = children.length === 1 && Object.keys(seeds[0]).length === 0;
  const box = { x: 0, y: 0, w: 0, h: 0 };
  const parent = { id: "", name: "selection", type: "ROOT", visible: true, box, children };
  return { root: single ? children[0] : parent, walkedNodes, stopped };
}

export interface LayoutCheckOptions extends Partial<WalkOptions> {
  maxFindings?: number;
  fonts: { has: (font: { family: string; style: string }) => Promise<boolean> };
  paintStyles?: PaintStyleEntry[];
  /** Notes from setting the check up, shown ahead of the walk's own. */
  notes?: string[];
}

export type LayoutCheckResult = Omit<CheckResult, "skippedText" | "boxCompared"> & {
  walkedNodes: number;
  /** Present when the walk hit the node limit and the rest of the tree was not checked. */
  stoppedAt?: number;
  notes?: string[];
};

const fontsIn = (node: CheckNode): string[] => [
  ...(node.fontNames ?? []),
  ...node.children.flatMap(fontsIn),
];

/** The whole tool: walk, look up which fonts are missing, run the rules. */
export async function runLayoutCheck(
  roots: readonly SourceNode[],
  opts: LayoutCheckOptions
): Promise<LayoutCheckResult> {
  const { limit = MAX_CHECK_NODES, deep = false, tick, variables, maxFindings, paintStyles } = opts;
  const walk = await walkSnapshot(roots, { limit, deep, tick, variables });
  const notes = [...(opts.notes ?? [])];

  const missingFonts = new Set<string>();
  try {
    await Promise.all(
      [...new Set(fontsIn(walk.root))].map(async (key) => {
        const [family, style] = key.split("|");
        if (!(await opts.fonts.has({ family, style }))) missingFonts.add(key);
      })
    );
  } catch (error) {
    missingFonts.clear();
    notes.push(
      `Missing-font check skipped: the font list could not be read (${messageOf(error)}). Call list_fonts to retry.`
    );
  }

  const checked = checkLayout(walk.root, { maxFindings, deep, missingFonts, paintStyles });
  const { skippedText, boxCompared, ...result } = checked;
  if (skippedText) {
    notes.push(
      `${plural(skippedText, "text layer")} with effects or strokes ${skippedText === 1 ? "was" : "were"} not checked for overflow.`
    );
  }
  if (boxCompared) {
    notes.push(
      "A frame has too many rotated layers to compare them all by shape, so some were compared by their bounding boxes: an overlap reported there that involves a rotated layer may not be real, so confirm it in a screenshot."
    );
  }
  if (walk.stopped) {
    notes.push(
      `Stopped after ${limit} nodes; the rest was not checked. Pass a nodeId for a smaller part of the file.`
    );
  }
  return compact({
    ...result,
    walkedNodes: walk.walkedNodes,
    stoppedAt: walk.stopped ? limit : undefined,
    notes: notes.length > 0 ? notes : undefined,
  });
}

/** A node that may live on a page that is not loaded yet. */
export interface PageLinked {
  type: string;
  parent?: PageLinked | null;
  loadAsync?: () => Promise<void>;
}

/** Loads the node's page: reading `children` on a node of an unloaded page throws. */
export async function loadOwningPage(node: PageLinked): Promise<void> {
  let current: PageLinked | null | undefined = node;
  while (current && current.type !== "PAGE") current = current.parent;
  await current?.loadAsync?.();
}
