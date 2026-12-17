/**
 * `check_layout`: the rules are pure functions over a plain `CheckNode` snapshot, and a walker
 * builds that snapshot from Figma-shaped nodes passed in, so Bun tests both without Figma.
 */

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

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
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
  clipsContent?: boolean;
  layoutMode?: string;
  textAutoResize?: string;
  /** The largest font size in a text layer; glyphs may overhang the line box by a share of it. */
  maxFontSize?: number;
  /** How many export settings the layer has. */
  exportSettings?: number;
  /** Fonts a text layer uses, as `fontKey` strings (family|style). */
  fontNames?: string[];
  /**
   * The layer's whole fill stack, in order, hidden paints included, as the colour rule compares
   * it. Only read in a deep check.
   */
  paints?: PaintInfo[];
  /** A paint style is applied to the layer's fills: the colour rule leaves the layer alone. */
  fillStyled?: boolean;
  /** It has a visible fill or stroke. */
  painted?: boolean;
  /** Visible effects or strokes widen the render bounds, so text overflow cannot be judged. */
  decorated?: boolean;
  /** Figma gave no absolute bounding box, so geometry rules (overlap, clip, overflow) skip it. */
  boxless?: boolean;
  /** Its children were not all walked (the node limit was hit), so it may not really be empty. */
  partial?: boolean;
  /**
   * Set on a requested root only (a selection or nodeId below the page): the clipping frames
   * above it, nearest first, that it and its content must stay inside.
   */
  ancestorClips?: ClipFrame[];
  /** Set on a requested root that sits inside an instance, where only text and font rules run. */
  underInstance?: boolean;
  /** Set on a requested root only: its parent's layout mode, to tell a spacer. */
  parentLayout?: string;
  /** Its absolute transform and own size, when Figma gave them: rotated clips need them. */
  frame?: LocalFrame;
  children: CheckNode[];
}

export interface CheckOptions {
  maxFindings?: number;
  deep?: boolean;
  /** `fontKey`s that the font catalogue does not have. */
  missingFonts?: Set<string>;
  /** Share of the smaller layer's area two siblings must overlap by to be flagged. */
  overlapThreshold?: number;
  /** The local paint styles, each with its whole paint stack (`paintStyleEntries`). */
  paintStyles?: PaintStyleEntry[];
}

/** One paint as the colour rule compares it. */
export interface PaintInfo {
  /** `SOLID`, `GRADIENT_LINEAR`, `IMAGE`, … */
  type: string;
  visible: boolean;
  /** A solid paint's RGB, 0-1 per channel. */
  color?: { r: number; g: number; b: number };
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

/**
 * A local colour variable: every mode's value (to find candidates) and, when the API has it,
 * `resolveForConsumer`, which gives the value for one layer in that layer's own mode.
 */
export interface VariableCandidate {
  name: string;
  values: unknown[];
  resolveForConsumer?: (node: unknown) => { value: unknown };
}

export interface CheckResult {
  findings: Finding[];
  total: number;
  truncated: boolean;
  /** Text layers left out of the overflow check because of effects or strokes; absent when 0. */
  skippedText?: number;
  /**
   * Pairs of layers, at least one turned, judged by their boxes because the frame has too many
   * to compare by shape: some may be reported that do not touch. Absent when 0.
   */
  boxCompared?: number;
}

export const DEFAULT_MAX_FINDINGS = 200;
export const MAX_CHECK_NODES = 5000;
const DEFAULT_OVERLAP_THRESHOLD = 0.1;
/** Slack for sub-pixel rounding in Figma's bounds. */
const TOLERANCE = 1;
/** Slack for text, in px, on top of any glyph overhang. */
const TEXT_TOLERANCE = 1;
/** Glyphs (descenders, ascenders, italics) may paint past the line box by this share of the size. */
const GLYPH_OVERHANG = 0.25;

export const fontKey = (font: { family: string; style: string }): string =>
  `${font.family}|${font.style}`;

const fontLabel = (key: string): string => key.replace("|", " / ");
const px = (n: number): string => `${Math.round(n * 10) / 10} px`;
const area = (b: Box): number => Math.max(0, b.w) * Math.max(0, b.h);

/** Layers with no paint of their own that legitimately have no size or no children. */
const STRUCTURAL = new Set(["PAGE", "ROOT"]);

function intersectionArea(a: Box, b: Box): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

const contains = (outer: Box, inner: Box): boolean =>
  inner.x >= outer.x - TOLERANCE &&
  inner.y >= outer.y - TOLERANCE &&
  inner.x + inner.w <= outer.x + outer.w + TOLERANCE &&
  inner.y + inner.h <= outer.y + outer.h + TOLERANCE;

function overflowOf(box: Box, render: Box): number {
  return Math.max(
    box.x - render.x,
    box.y - render.y,
    render.x + render.w - (box.x + box.w),
    render.y + render.h - (box.y + box.h),
    0
  );
}

/** How far the glyphs spill past the box, per axis. */
function textSpill(box: Box, render: Box): { x: number; y: number } {
  return {
    x: Math.max(box.x - render.x, render.x + render.w - (box.x + box.w), 0),
    y: Math.max(box.y - render.y, render.y + render.h - (box.y + box.h), 0),
  };
}

const AUTO_LAYOUT = new Set(["HORIZONTAL", "VERTICAL", "GRID"]);

/** Figma's `absoluteTransform`: local (x, y) maps to (a·x + c·y + e, b·x + d·y + f). */
export type Affine = readonly [
  readonly [number, number, number],
  readonly [number, number, number],
];

interface Point {
  x: number;
  y: number;
}

/** A layer's own frame: its absolute transform and its size in its own coordinates. */
interface LocalFrame {
  transform: Affine;
  w: number;
  h: number;
}

/** An ancestor frame that clips its content. */
interface ClipFrame {
  box: Box;
  name: string;
  /**
   * Set when the frame is rotated (or skewed): its axis-aligned `box` is then larger than the
   * clip, so a layer is measured in the frame's own coordinates against `0..w × 0..h`.
   */
  local?: { inverse: (p: Point) => Point; w: number; h: number };
}

/** The four absolute corners of a layer: from its own frame when known, else its box. */
function cornersOf(box: Box, frame?: LocalFrame): Point[] {
  // In ring order (top-left, top-right, bottom-right, bottom-left): a polygon.
  if (!frame) {
    return [
      { x: box.x, y: box.y },
      { x: box.x + box.w, y: box.y },
      { x: box.x + box.w, y: box.y + box.h },
      { x: box.x, y: box.y + box.h },
    ];
  }
  const [[a, c, e], [b, d, f]] = frame.transform;
  return [
    [0, 0],
    [frame.w, 0],
    [frame.w, frame.h],
    [0, frame.h],
  ].map(([x, y]) => ({ x: a * x + c * y + e, y: b * x + d * y + f }));
}

/**
 * A polygon's signed area (shoelace): positive when its points run counter-clockwise. Measured
 * from the first point, not the canvas origin: far out on the canvas the products are huge and
 * the small difference between them loses digits, enough to move a pair across the threshold.
 */
function signedArea(points: Point[]): number {
  if (points.length === 0) return 0;
  const { x: ox, y: oy } = points[0];
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const q = points[(i + 1) % points.length];
    sum += (p.x - ox) * (q.y - oy) - (q.x - ox) * (p.y - oy);
  }
  return sum / 2;
}

const polygonArea = (points: Point[]): number => Math.abs(signedArea(points));

/**
 * The part of `subject` inside the convex polygon `clipper` (Sutherland–Hodgman). Both are
 * convex quadrilaterals here (a layer's footprint, a clip's rectangle), so the result is exact.
 */
function intersectPolygons(subject: Point[], clipper: Point[]): Point[] {
  const ring = signedArea(clipper) < 0 ? [...clipper].reverse() : clipper;
  let output = subject;
  for (let i = 0; i < ring.length && output.length > 0; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    const side = (p: Point) => (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
    const input = output;
    output = [];
    for (let j = 0; j < input.length; j++) {
      const p = input[j];
      const q = input[(j + 1) % input.length];
      const sp = side(p);
      const sq = side(q);
      if (sp >= 0) output.push(p);
      if (sp >= 0 !== sq >= 0) {
        const t = sp / (sp - sq);
        output.push({ x: p.x + t * (q.x - p.x), y: p.y + t * (q.y - p.y) });
      }
    }
  }
  return output;
}

const overlapArea = (a: Point[], b: Point[]): number =>
  a.length && b.length ? polygonArea(intersectPolygons(a, b)) : 0;

/** Below this, an overlap in px² counts as none: floating-point noise, not a visible part. */
const AREA_EPSILON = 1e-6;

/**
 * A convex polygon pushed out by `d` px on every side (each edge moved along its outward
 * normal, corners where the moved edges meet). Used for a positional tolerance: a point within
 * `d` of the polygon is inside the result. A degenerate polygon (under three distinct points)
 * comes back as it is.
 */
function offsetConvex(poly: Point[], d: number): Point[] {
  const ring = signedArea(poly) < 0 ? [...poly].reverse() : poly;
  const pts = ring.filter((p, i) => {
    const q = ring[(i + 1) % ring.length];
    return Math.hypot(q.x - p.x, q.y - p.y) > 1e-9;
  });
  if (pts.length < 3 || polygonArea(pts) <= AREA_EPSILON) return pts;
  const n = pts.length;
  const lines = pts.map((p, i) => {
    const q = pts[(i + 1) % n];
    const dx = q.x - p.x;
    const dy = q.y - p.y;
    const len = Math.hypot(dx, dy);
    return { p: { x: p.x + (dy / len) * d, y: p.y - (dx / len) * d }, e: { x: dx, y: dy } };
  });
  return lines.map((line, i) => {
    const prev = lines[(i - 1 + n) % n];
    const cross = prev.e.x * line.e.y - prev.e.y * line.e.x;
    if (Math.abs(cross) < 1e-12) return line.p;
    const t = ((line.p.x - prev.p.x) * line.e.y - (line.p.y - prev.p.y) * line.e.x) / cross;
    return { x: prev.p.x + t * prev.e.x, y: prev.p.y + t * prev.e.y };
  });
}

/**
 * The part of segment a→b inside a convex polygon, as a parameter interval [t0, t1] along it
 * (Cyrus–Beck), or null when it misses. Lines and other zero-area footprints are segments.
 */
function clipSegment(a: Point, b: Point, convex: Point[]): [number, number] | null {
  const ring = signedArea(convex) < 0 ? [...convex].reverse() : convex;
  let t0 = 0;
  let t1 = 1;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i];
    const q = ring[(i + 1) % ring.length];
    const side = (x: Point) => (q.x - p.x) * (x.y - p.y) - (q.y - p.y) * (x.x - p.x);
    const sa = side(a);
    const sb = side(b);
    if (sa < 0 && sb < 0) return null;
    if (sa < 0 || sb < 0) {
      const t = sa / (sa - sb);
      if (sa < 0) t0 = Math.max(t0, t);
      else t1 = Math.min(t1, t);
    }
    if (t0 > t1) return null;
  }
  return [t0, t1];
}

/** The distinct edges of a footprint, as segments (a line's one edge, a polygon's four). */
function edgesOf(poly: Point[]): Array<[Point, Point]> {
  const edges: Array<[Point, Point]> = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    if (Math.hypot(b.x - a.x, b.y - a.y) > 1e-9) edges.push([a, b]);
  }
  return edges;
}

const pointInConvex = (p: Point, convex: Point[]): boolean =>
  convex.length >= 3 && clipSegment(p, p, convex) !== null;

/** True when a layer's frame is rotated or skewed, so its box is larger than its shape. */
const isTurned = (frame?: LocalFrame): boolean =>
  !!frame && (Math.abs(frame.transform[1][0]) > 1e-6 || Math.abs(frame.transform[0][1]) > 1e-6);

/** The clip for a frame: its local geometry too when it is rotated or skewed. */
function clipFrameOf(box: Box, name: string, frame?: LocalFrame): ClipFrame {
  if (!frame) return { box, name };
  const [[a, c, e], [b, d, f]] = frame.transform;
  const det = a * d - b * c;
  const rotated = Math.abs(b) > 1e-6 || Math.abs(c) > 1e-6;
  if (!rotated || Math.abs(det) < 1e-9) return { box, name };
  const inverse = (p: Point): Point => ({
    x: (d * (p.x - e) - c * (p.y - f)) / det,
    y: (-b * (p.x - e) + a * (p.y - f)) / det,
  });
  return { box, name, local: { inverse, w: frame.w, h: frame.h } };
}

/** A layer's footprint and its clip's rectangle as polygons in the rotated clip's own space. */
function inClipSpace(
  clip: ClipFrame & { local: NonNullable<ClipFrame["local"]> },
  box: Box,
  frame?: LocalFrame
): { clipPoly: Point[]; layerPoly: Point[] } {
  const { w, h, inverse } = clip.local;
  return {
    clipPoly: [
      { x: 0, y: 0 },
      { x: w, y: 0 },
      { x: w, y: h },
      { x: 0, y: h },
    ],
    layerPoly: cornersOf(box, frame).map(inverse),
  };
}

/**
 * How far a layer reaches past a clip, and whether the clip hides it entirely. An axis-aligned
 * clip compares boxes; a rotated one compares the layer's transformed footprint (a polygon)
 * with the clip's rectangle, in the clip's own coordinates.
 */
function measureAgainst(
  clip: ClipFrame,
  box: Box,
  frame?: LocalFrame
): { cut: number; gone: boolean } {
  if (!clip.local) {
    // A footprint with no area (a line, at any angle) meets the clip only along its segment, and
    // a turned layer only where its shape does: either one's box can overlap a clip it misses.
    const footprint = cornersOf(box, frame);
    const clipPoly = cornersOf(clip.box);
    const gone =
      polygonArea(footprint) <= AREA_EPSILON
        ? edgesOf(footprint).every(([a, b]) => clipSegment(a, b, clipPoly) === null)
        : isTurned(frame)
          ? overlapArea(footprint, clipPoly) <= AREA_EPSILON
          : intersectionArea(clip.box, box) === 0;
    return { cut: overflowOf(clip.box, box), gone };
  }
  const { clipPoly, layerPoly } = inClipSpace(
    clip as ClipFrame & { local: NonNullable<ClipFrame["local"]> },
    box,
    frame
  );
  const { w, h } = clip.local;
  const cut = Math.max(0, ...layerPoly.map((p) => Math.max(-p.x, p.x - w, -p.y, p.y - h)));
  // A footprint with no area (a line) meets the clip when one of its segments does.
  const gone =
    polygonArea(layerPoly) > AREA_EPSILON
      ? overlapArea(layerPoly, clipPoly) <= AREA_EPSILON
      : edgesOf(layerPoly).every(([a, b]) => clipSegment(a, b, clipPoly) === null);
  return { cut, gone };
}

/** What is left of a footprint's area after the clip and the holder: the uncovered spill. */
const RESIDUAL_EPSILON = 1e-3;

/**
 * True when every part of `box` (with its own frame) outside `clip` lies within `TOLERANCE` px
 * of the holder's footprint, so the holder's own reported spill past that clip already covers
 * it. A rotated clip compares the actual polygons, both pushed out by the tolerance (a
 * positional allowance, never one that grows with the layer): no uncovered area may remain. A
 * footprint with no area (a line) is checked segment by segment.
 */
function spillCovered(clip: ClipFrame, child: ReportedCut, holder: ReportedCut): boolean {
  // Boxes are the shapes only when nothing is turned; a turned holder's box would cover spill
  // its shape does not, so then the polygons decide, in absolute coordinates.
  const turned = isTurned(child.frame) || isTurned(holder.frame);
  if (!clip.local && !turned) return spillInside(child.box, clip.box, holder.box);
  let clipPoly: Point[];
  let layerPoly: Point[];
  let holderPoly: Point[];
  if (clip.local) {
    const local = clip as ClipFrame & { local: NonNullable<ClipFrame["local"]> };
    ({ clipPoly, layerPoly } = inClipSpace(local, child.box, child.frame));
    holderPoly = inClipSpace(local, holder.box, holder.frame).layerPoly;
  } else {
    clipPoly = cornersOf(clip.box);
    layerPoly = cornersOf(child.box, child.frame);
    holderPoly = cornersOf(holder.box, holder.frame);
  }
  const clipNear = offsetConvex(clipPoly, TOLERANCE);
  const holderNear = offsetConvex(holderPoly, TOLERANCE);
  if (polygonArea(layerPoly) > AREA_EPSILON) {
    const residual =
      polygonArea(layerPoly) -
      overlapArea(layerPoly, clipNear) -
      overlapArea(layerPoly, holderNear) +
      overlapArea(intersectPolygons(layerPoly, clipNear), holderNear);
    return residual <= RESIDUAL_EPSILON;
  }
  // Each segment's parts outside the clip must lie within the holder (both ends, as it is
  // convex).
  return edgesOf(layerPoly).every(([a, b]) => {
    const inside = clipSegment(a, b, clipNear);
    const at = (t: number): Point => ({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) });
    const outsideParts: Array<[number, number]> = inside
      ? [
          [0, inside[0]],
          [inside[1], 1],
        ]
      : [[0, 1]];
    return outsideParts
      .filter(([t0, t1]) => t1 - t0 > 1e-9)
      .every(([t0, t1]) => pointInConvex(at(t0), holderNear) && pointInConvex(at(t1), holderNear));
  });
}

/**
 * The clipping ancestor that cuts `box` the most, nearest first on ties; one that hides it
 * entirely wins. Null when every clip contains it. Being cut by any ancestor is the same as
 * being cut by their intersection, the effective clip.
 */
function clipHit(
  clips: ClipFrame[],
  box: Box,
  frame?: LocalFrame
): { clip: ClipFrame; name: string; cut: number; gone: boolean } | null {
  let hit: { clip: ClipFrame; name: string; cut: number; gone: boolean } | null = null;
  for (const clip of clips) {
    const { cut, gone } = measureAgainst(clip, box, frame);
    if (cut <= TOLERANCE) continue;
    if (!hit || (gone && !hit.gone) || (gone === hit.gone && cut > hit.cut)) {
      hit = { clip, name: clip.name, cut, gone };
    }
  }
  return hit;
}

/** An ancestor's reported outside-clip finding: the clip it named and the layer's box. */
interface ReportedCut {
  clip: ClipFrame;
  box: Box;
  frame?: LocalFrame;
}

/**
 * True when every part of `box` outside `clip` lies inside `holder`: the holder's own spill past
 * that clip already covers it. The parts are the strips beyond each edge of the clip.
 */
function spillInside(box: Box, clip: Box, holder: Box): boolean {
  const right = box.x + box.w;
  const bottom = box.y + box.h;
  const strips: Box[] = [];
  if (box.x < clip.x - TOLERANCE) {
    strips.push({ x: box.x, y: box.y, w: Math.min(right, clip.x) - box.x, h: box.h });
  }
  if (right > clip.x + clip.w + TOLERANCE) {
    const from = Math.max(box.x, clip.x + clip.w);
    strips.push({ x: from, y: box.y, w: right - from, h: box.h });
  }
  if (box.y < clip.y - TOLERANCE) {
    strips.push({ x: box.x, y: box.y, w: box.w, h: Math.min(bottom, clip.y) - box.y });
  }
  if (bottom > clip.y + clip.h + TOLERANCE) {
    const from = Math.max(box.y, clip.y + clip.h);
    strips.push({ x: box.x, y: from, w: box.w, h: bottom - from });
  }
  return strips.every((strip) => contains(holder, strip));
}

/**
 * How many pairs with a turned layer one frame compares by shape, so a frame full of turned
 * layers stays fast. Past it the rest are judged by how much their boxes share against the
 * smaller shape: that may report a pair that does not touch, but never leaves out one that does.
 */
const MAX_SHAPE_CHECKS = 200_000;

/**
 * Whether two layers, at least one of them turned, cover each other by shape. The same rules as
 * for boxes: more than `threshold` of the smaller one, and not a smaller layer sitting inside.
 */
function shapesClash(a: Point[], b: Point[], threshold: number): boolean {
  const areaA = polygonArea(a);
  const areaB = polygonArea(b);
  const smaller = Math.min(areaA, areaB);
  if (overlapArea(a, b) / smaller <= threshold) return false;
  if (smaller >= 0.9 * Math.max(areaA, areaB)) return true;
  const [outer, inner] = areaA >= areaB ? [a, b] : [b, a];
  const near = offsetConvex(outer, TOLERANCE);
  return !inner.every((corner) => pointInConvex(corner, near));
}

/**
 * Overlapping sibling pairs. Only the first `room` are kept (the findings cap leaves no use for
 * more); `extra` counts the rest so `total` stays honest. `boxCompared` counts the pairs with a
 * turned layer that were judged by their boxes, past `MAX_SHAPE_CHECKS`.
 */
function overlappingPairs(
  kids: CheckNode[],
  threshold: number,
  room: number
): { pairs: { upper: number; lower: number }[]; extra: number; boxCompared: number } {
  const entries = kids
    .map((node, index) => {
      const turned = isTurned(node.frame);
      const shapeArea = turned ? polygonArea(cornersOf(node.box, node.frame)) : area(node.box);
      return { node, index, turned, shapeArea };
    })
    // A line has no area of its own, whichever way it runs: it cannot share any.
    .filter(({ node, shapeArea }) => node.visible && !node.boxless && shapeArea > AREA_EPSILON)
    .sort((a, b) => a.node.box.x - b.node.box.x);
  /** Kept pairs as keys `upper * kids.length + lower`: layer order is numeric order. */
  const kept: number[] = [];
  let extra = 0;
  let shapeChecks = 0;
  let boxCompared = 0;
  for (let i = 0; i < entries.length; i++) {
    const a = entries[i];
    const aRight = a.node.box.x + a.node.box.w;
    for (let j = i + 1; j < entries.length && entries[j].node.box.x < aRight; j++) {
      const b = entries[j];
      const shared = intersectionArea(a.node.box, b.node.box);
      if (shared === 0) continue;
      if (a.turned || b.turned) {
        // A turned layer's box is larger than its shape, so the box only finds the pair.
        if (shapeChecks < MAX_SHAPE_CHECKS) {
          shapeChecks++;
          const shapeA = cornersOf(a.node.box, a.node.frame);
          if (!shapesClash(shapeA, cornersOf(b.node.box, b.node.frame), threshold)) continue;
        } else {
          boxCompared++;
          if (shared / Math.min(a.shapeArea, b.shapeArea) <= threshold) continue;
          // Inside an upright layer by its box is inside it by shape: layering, as below.
          const [outer, inner] = a.shapeArea >= b.shapeArea ? [a, b] : [b, a];
          const inside = !outer.turned && contains(outer.node.box, inner.node.box);
          if (inside && inner.shapeArea < 0.9 * outer.shapeArea) continue;
        }
      } else {
        const areaA = area(a.node.box);
        const areaB = area(b.node.box);
        if (shared / Math.min(areaA, areaB) <= threshold) continue;
        // A smaller layer sitting inside a bigger one is layering (a label on a card), not a clash.
        const [outer, inner] = areaA >= areaB ? [a.node, b.node] : [b.node, a.node];
        if (contains(outer.box, inner.box) && area(inner.box) < 0.9 * area(outer.box)) continue;
      }
      // The scan runs in x order, but the pairs kept are the first `room` in layer order: a
      // max-heap of their keys (upper, then lower), whose top an earlier pair replaces.
      const key = Math.max(a.index, b.index) * kids.length + Math.min(a.index, b.index);
      if (kept.length < room) {
        heapPush(kept, key);
      } else {
        extra++;
        if (room > 0 && key < kept[0]) heapReplaceTop(kept, key);
      }
    }
  }
  const pairs = kept
    .sort((p, q) => p - q)
    .map((key) => ({ upper: Math.floor(key / kids.length), lower: key % kids.length }));
  return { pairs, extra, boxCompared };
}

/** Adds a key to a max-heap (the largest on top). */
function heapPush(heap: number[], key: number): void {
  heap.push(key);
  let i = heap.length - 1;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (heap[parent] >= key) break;
    heap[i] = heap[parent];
    i = parent;
  }
  heap[i] = key;
}

/** Replaces a max-heap's top with a smaller key and restores its order. */
function heapReplaceTop(heap: number[], key: number): void {
  const n = heap.length;
  let i = 0;
  for (;;) {
    const left = 2 * i + 1;
    if (left >= n) break;
    const right = left + 1;
    const child = right < n && heap[right] > heap[left] ? right : left;
    if (heap[child] <= key) break;
    heap[i] = heap[child];
    i = child;
  }
  heap[i] = key;
}

/** Runs every rule over the snapshot. Findings come in tree order; `total` counts all of them. */
export function checkLayout(root: CheckNode, opts: CheckOptions = {}): CheckResult {
  const max = opts.maxFindings ?? DEFAULT_MAX_FINDINGS;
  const threshold = opts.overlapThreshold ?? DEFAULT_OVERLAP_THRESHOLD;
  const findings: Finding[] = [];
  let total = 0;
  let skippedText = 0;
  let boxCompared = 0;

  const add = (node: CheckNode, kind: FindingKind, message: string) => {
    total++;
    if (findings.length < max) findings.push({ nodeId: node.id, name: node.name, kind, message });
  };

  /**
   * `inInstance`: below an instance, where only text and font rules run (the rest is fixed in
   * the main component). `parentLayout`: the parent's layout mode, to tell a spacer. `clips`:
   * the clipping frames above `node`, nearest first, that its children must stay inside.
   * `reported`: the outside-clip findings reported for `node` and its ancestors, each with the
   * clip it named, which may already account for a child's spill past that same clip.
   */
  const visit = (
    node: CheckNode,
    inInstance = false,
    parentLayout?: string,
    clips: ClipFrame[] = [],
    reported: readonly ReportedCut[] = []
  ) => {
    if (!node.visible) {
      if (node.exportSettings && !inInstance) {
        add(
          node,
          "hidden-exported",
          `Hidden layer has ${node.exportSettings} export setting${node.exportSettings === 1 ? "" : "s"}, so it is exported while invisible. Show the layer or remove its export settings.`
        );
      }
      return;
    }

    const structural = STRUCTURAL.has(node.type);
    if (
      !inInstance &&
      !structural &&
      node.type !== "LINE" &&
      node.type !== "VECTOR" &&
      (node.box.w <= 0 || node.box.h <= 0)
    ) {
      add(
        node,
        "zero-size",
        `Layer has no ${node.box.w <= 0 ? "width" : "height"}, so it draws nothing. Resize it or delete it.`
      );
    }

    const spacer = parentLayout !== undefined && AUTO_LAYOUT.has(parentLayout);
    if (
      !inInstance &&
      !spacer &&
      node.type === "FRAME" &&
      node.children.length === 0 &&
      !node.painted &&
      !node.partial
    ) {
      add(node, "empty-frame", "Frame is empty and has no fill or stroke. Delete it or fill it.");
    }

    if (node.type === "TEXT") {
      if (node.decorated && !node.boxless) skippedText++;
      else if (node.renderBox && !node.boxless) {
        // Follow the resize mode: auto-width text grows itself, auto-height text grows down.
        const mode = node.textAutoResize;
        if (mode !== "WIDTH_AND_HEIGHT") {
          const spill = textSpill(node.box, node.renderBox);
          const overhang = GLYPH_OVERHANG * (node.maxFontSize ?? 0);
          const across = spill.x > TEXT_TOLERANCE ? spill.x : 0;
          const down = mode !== "HEIGHT" && spill.y > TEXT_TOLERANCE + overhang ? spill.y : 0;
          const over = Math.max(across, down);
          if (over > 0) {
            add(
              node,
              "text-overflow",
              `Text overflows its box by ${px(over)}. Set it to auto-height or widen the frame.`
            );
          }
        }
      }
      const fonts = node.fontNames ?? [];
      for (const key of fonts) {
        if (opts.missingFonts?.has(key)) {
          add(
            node,
            "missing-font",
            `Font ${fontLabel(key)} is not available. Call list_fonts for the styles you can use, then change the font.`
          );
        }
      }
      const families = new Set(fonts.map((key) => key.split("|")[0]));
      if (families.size > 1) {
        add(
          node,
          "mixed-font",
          `Text mixes ${families.size} font families (${[...families].join(", ")}). Pick one family unless the mix is intended.`
        );
      }
    }

    if (opts.deep && !inInstance && node.paints && !node.fillStyled) {
      // A style or variable is recommended only in the one provably safe case: the layer's
      // stack is a single plain paint (`plainPaint`: solid, visible, NORMAL, fully opaque,
      // unbound), and the style is one plain paint of exactly that RGB, or the variable resolved
      // for this very layer (in the walk) to exactly that RGB at alpha 1. Every other hard-coded
      // fill that some style or variable comes near is reported with no recommendation; one
      // nothing comes near is left alone.
      const single = node.paints.length === 1 && plainPaint(node.paints[0]);
      const only = node.paints[0];
      const style = single
        ? opts.paintStyles?.find(
            (entry) =>
              entry.paints.length === 1 &&
              plainPaint(entry.paints[0]) &&
              sameRgb(entry.paints[0].color!, only.color!)
          )
        : undefined;
      for (const paint of node.paints) {
        if (paint.type !== "SOLID" || !paint.visible || paint.bound || !paint.color) continue;
        const key = colorKey(paint.color, paint.opacity);
        const nearStyle = opts.paintStyles?.some((entry) =>
          entry.paints.some((p) => p.color && sameRgb(p.color, paint.color!))
        );
        let fix: string;
        if (style) {
          fix = `The paint style "${style.name}" has exactly this fill; apply it.`;
        } else if (single && paint.variable) {
          fix = `The variable "${paint.variable}" resolves to exactly this colour here; bind it.`;
        } else if (paint.near || nearStyle) {
          fix =
            "A local colour style or variable has a similar colour, but none is recommended: only a single opaque, unblended, unbound fill gets a recommendation.";
        } else {
          continue;
        }
        add(node, "hardcoded-color", `Fill ${key} is hard-coded. ${fix}`);
      }
    }

    const isInstance = node.type === "INSTANCE";
    // The clipping frames above the children, nearest first. A frame that does not clip passes
    // its ancestors' clips down, so content it lets spill is still checked against them.
    const childClips =
      inInstance || isInstance
        ? []
        : node.clipsContent && !structural && !node.boxless
          ? [clipFrameOf(node.box, node.name, node.frame), ...clips]
          : clips;
    // A requested root brings its own clipping ancestors (and instance state) from above the
    // walk; every other child takes its parent's.
    const clipsFor = (child: CheckNode): ClipFrame[] =>
      child.underInstance ? [] : (child.ancestorClips ?? childClips);
    const childReported = new Map<CheckNode, ReportedCut>();
    for (const child of node.children) {
      const childClipFrames = clipsFor(child);
      if (childClipFrames.length === 0) continue;
      // A horizontal or vertical line has a zero-height or zero-width box but still a length;
      // only a point (or a box with no size at all) has nothing to cut.
      if (!child.visible || child.boxless || (child.box.w <= 0 && child.box.h <= 0)) continue;
      // Measured in each clip's own space: a rotated clip is smaller than its axis-aligned box,
      // and a layer's footprint there is a polygon, not a box.
      const cutting = childClipFrames.filter(
        (clip) => measureAgainst(clip, child.box, child.frame).cut > TOLERANCE
      );
      if (cutting.length === 0) continue;
      // A spill past a clip is accounted for only by an ancestor's reported finding against that
      // same clip whose own spill holds it; any other cut is this layer's own finding.
      const self: ReportedCut = { clip: cutting[0], box: child.box, frame: child.frame };
      const unexplained = cutting.filter(
        (clip) => !reported.some((cut) => cut.clip === clip && spillCovered(clip, self, cut))
      );
      const hit = clipHit(unexplained, child.box, child.frame);
      if (!hit) continue;
      childReported.set(child, { clip: hit.clip, box: child.box, frame: child.frame });
      add(
        child,
        "outside-clip",
        hit.gone
          ? `Layer is entirely outside "${hit.name}", which clips its content, so it is invisible. Move it inside or turn off Clip content.`
          : `${px(hit.cut)} of the layer is cut off by "${hit.name}", which clips its content. Move it inside or turn off Clip content.`
      );
    }

    if (!inInstance && !isInstance && node.layoutMode === "NONE") {
      const room = Math.max(0, max - findings.length);
      const { pairs, extra, boxCompared: byBox } = overlappingPairs(node.children, threshold, room);
      total += extra;
      boxCompared += byBox;
      for (const { upper, lower } of pairs) {
        add(
          node.children[upper],
          "overlap",
          `Layer overlaps "${node.children[lower].name}" in a frame without auto layout. Move one of them, or put the frame on auto layout.`
        );
      }
    }

    for (const child of node.children) {
      // Ancestor clips always reach the children, and so do the findings reported above them.
      const own = childReported.get(child);
      visit(
        child,
        inInstance || isInstance || child.underInstance === true,
        child.parentLayout ?? node.layoutMode,
        clipsFor(child),
        own ? [own, ...reported] : reported
      );
    }
  };

  visit(root);
  const result: CheckResult = { findings, total, truncated: total > findings.length };
  if (skippedText > 0) result.skippedText = skippedText;
  if (boxCompared > 0) result.boxCompared = boxCompared;
  return result;
}

/** Rounds a 0-1 channel to #RRGGBB. */
const toHex = (c: { r: number; g: number; b: number }): string =>
  "#" +
  [c.r, c.g, c.b]
    .map((v) =>
      Math.round(Math.min(1, Math.max(0, v)) * 255)
        .toString(16)
        .padStart(2, "0")
    )
    .join("")
    .toUpperCase();

/**
 * A colour as the rule compares it: `#RRGGBB` when it paints fully opaque, else `#RRGGBB at N%`.
 * `alpha` is the paint's opacity times the colour's own alpha, so a translucent style never
 * matches an opaque fill of the same RGB.
 */
const colorKey = (c: { r: number; g: number; b: number }, alpha: number): string => {
  const percent = Math.round(Math.min(1, Math.max(0, alpha)) * 100);
  return percent >= 100 ? toHex(c) : `${toHex(c)} at ${percent}%`;
};

/** The alpha a solid paint draws with: its opacity times its colour's alpha, each default 1. */
const paintAlpha = (paint: Record<string, unknown>): number => {
  const opacity = typeof paint.opacity === "number" ? paint.opacity : 1;
  const a = (paint.color as { a?: unknown } | undefined)?.a;
  return opacity * (typeof a === "number" ? a : 1);
};

const isRgb = (v: unknown): v is { r: number; g: number; b: number } =>
  typeof v === "object" &&
  v !== null &&
  typeof (v as { r?: unknown }).r === "number" &&
  typeof (v as { g?: unknown }).g === "number" &&
  typeof (v as { b?: unknown }).b === "number";

/**
 * "Fully opaque" (and "alpha 1") allows only floating-point noise, compared as numbers before
 * any rounding: 1/512 would let a 99.9% fill (0.999) pass, and a binding or style swap would
 * then visibly change it.
 */
const OPAQUE_EPSILON = 1e-4;
/** RGB channels must match exactly; this only absorbs floating-point noise. */
const RGB_EPSILON = 1e-6;

const sameRgb = (
  a: { r: number; g: number; b: number },
  b: { r: number; g: number; b: number }
): boolean =>
  Math.abs(a.r - b.r) <= RGB_EPSILON &&
  Math.abs(a.g - b.g) <= RGB_EPSILON &&
  Math.abs(a.b - b.b) <= RGB_EPSILON;

/** A raw Figma paint as the colour rule compares it. */
export function paintInfoOf(raw: unknown, bound = false): PaintInfo {
  const paint = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const info: PaintInfo = {
    type: typeof paint.type === "string" ? paint.type : "UNKNOWN",
    visible: paint.visible !== false,
    opacity: paintAlpha(paint),
    blendMode: typeof paint.blendMode === "string" ? paint.blendMode : "NORMAL",
    bound,
  };
  if (info.type === "SOLID" && isRgb(paint.color)) {
    info.color = { r: paint.color.r, g: paint.color.g, b: paint.color.b };
  }
  return info;
}

/**
 * The one kind of paint a recommendation is ever offered for, or matched against: solid,
 * visible, NORMAL blend, fully opaque (effective opacity within `OPAQUE_EPSILON` of 1, compared
 * as numbers), and not bound to a variable.
 */
const plainPaint = (paint: PaintInfo): boolean =>
  paint.type === "SOLID" &&
  paint.visible &&
  paint.blendMode === "NORMAL" &&
  Math.abs(paint.opacity - 1) <= OPAQUE_EPSILON &&
  !paint.bound &&
  !!paint.color;

/** A paint's own variable binding (`boundVariables.color`), the only binding read. */
const boundColor = (paint: unknown): boolean =>
  Boolean(
    (paint as { boundVariables?: { color?: unknown } } | null | undefined)?.boundVariables?.color
  );

/**
 * The local paint styles with their whole paint stacks, hidden paints included; a paint bound
 * to a variable is marked, so a variable-backed style is never offered as a static one.
 */
export function paintStyleEntries(
  styles: { name: string; paints: readonly unknown[] }[]
): PaintStyleEntry[] {
  return styles.map((style) => ({
    name: style.name,
    paints: [...style.paints].map((paint) => paintInfoOf(paint, boundColor(paint))),
  }));
}

/**
 * For one hard-coded solid paint on `consumer`: marks it `near` when some variable has its RGB
 * in some mode. When `eligible` (the layer's single plain paint), names the first variable that
 * `resolveForConsumer(consumer)` (the layer's own mode) resolves to exactly that RGB at alpha 1.
 * A candidate that cannot be resolved, or resolves otherwise, is never named.
 */
function resolveVariableFor(
  paint: PaintInfo,
  eligible: boolean,
  consumer: unknown,
  variables: readonly VariableCandidate[]
): void {
  const color = paint.color!;
  const candidates = variables.filter((v) =>
    v.values.some((value) => isRgb(value) && sameRgb(value, color))
  );
  if (candidates.length === 0) return;
  paint.near = true;
  if (!eligible) return;
  for (const candidate of candidates) {
    let resolved: unknown;
    try {
      resolved = candidate.resolveForConsumer?.(consumer)?.value;
    } catch {
      continue;
    }
    if (!isRgb(resolved) || !sameRgb(resolved, color)) continue;
    const a = (resolved as { a?: unknown }).a;
    if (Math.abs((typeof a === "number" ? a : 1) - 1) > OPAQUE_EPSILON) continue;
    paint.variable = candidate.name;
    return;
  }
}

/** A local Figma variable as `getLocalVariablesAsync` gives it. */
interface LocalVariable {
  name: string;
  variableCollectionId: string;
  valuesByMode: Record<string, unknown>;
  resolveForConsumer?: (node: never) => { value: unknown };
}

/** The slice of Figma's API the colour sources come from; FigJam has neither. */
export interface ColourSourceEnv {
  variables?: {
    getLocalVariablesAsync: (type: "COLOR") => Promise<LocalVariable[]>;
    getLocalVariableCollectionsAsync: () => Promise<{ id: string; defaultModeId: string }[]>;
  };
  getLocalPaintStylesAsync?: () => Promise<{ name: string; paints: readonly unknown[] }[]>;
}

/**
 * The colours a deep check matches hard-coded fills against. A source the editor lacks is
 * skipped and named in `notes`, rather than crashing the whole check.
 */
export async function loadColourSources(env: ColourSourceEnv): Promise<{
  variables?: VariableCandidate[];
  paintStyles?: PaintStyleEntry[];
  notes: string[];
}> {
  const notes: string[] = [];
  let candidates: VariableCandidate[] | undefined;
  let paintStyles: PaintStyleEntry[] | undefined;
  const { variables, getLocalPaintStylesAsync } = env;
  // A source that throws is skipped like an absent one: the rest of the deep check still runs.
  let variablesFailed = false;
  let stylesFailed = false;
  if (variables) {
    let list: Awaited<ReturnType<typeof variables.getLocalVariablesAsync>> | undefined;
    try {
      list = await variables.getLocalVariablesAsync("COLOR");
    } catch {
      variablesFailed = true;
    }
    candidates = list?.map((v) => ({
      name: v.name,
      // Every mode's value: a layer in another mode resolves to that mode's value.
      values: Object.values(v.valuesByMode),
      ...(typeof v.resolveForConsumer === "function"
        ? {
            resolveForConsumer: (node: unknown) =>
              (v.resolveForConsumer as (n: unknown) => { value: unknown })(node),
          }
        : {}),
    }));
  }
  if (getLocalPaintStylesAsync) {
    try {
      paintStyles = paintStyleEntries(await getLocalPaintStylesAsync());
    } catch {
      stylesFailed = true;
    }
  }
  if (variablesFailed || stylesFailed) {
    const haveVariables = candidates !== undefined;
    const haveStyles = paintStyles !== undefined;
    notes.push(
      haveVariables
        ? "Colour styles could not be read, so hard-coded colours were only matched against colour variables."
        : haveStyles
          ? "Colour variables could not be read, so hard-coded colours were only matched against colour styles."
          : "Colour variables and colour styles could not be read, so the hard-coded colour check was skipped."
    );
  } else if (!variables && !getLocalPaintStylesAsync) {
    notes.push(
      "Colour variables and colour styles are not available in this editor, so the hard-coded colour check was skipped."
    );
  } else if (!variables) {
    notes.push(
      "Colour variables are not available in this editor, so hard-coded colours were only matched against colour styles."
    );
  } else if (!getLocalPaintStylesAsync) {
    notes.push(
      "Colour styles are not available in this editor, so hard-coded colours were only matched against colour variables."
    );
  }
  return { variables: candidates, paintStyles, notes };
}

/** The slice of a Figma node the walker reads. Real SceneNodes satisfy it. */
export interface SourceNode {
  id: string;
  name: string;
  type: string;
  visible?: boolean;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  absoluteBoundingBox?: Box2 | null;
  absoluteRenderBounds?: Box2 | null;
  /** Figma's 2×3 absolute transform; read to measure against a rotated clipping frame. */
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
  /** The node above it; read only for a requested root, to find the clips above the walk. */
  parent?: SourceNode | null;
}

/**
 * The clipping frames above a requested root, nearest first, as a walk from its page would pass
 * them down; `underInstance` when an instance is above it, where the clip rules do not run.
 */
function clipsAbove(root: SourceNode): {
  clips: ClipFrame[];
  underInstance: boolean;
  parentLayout?: string;
} {
  const clips: ClipFrame[] = [];
  let up: SourceNode | null | undefined;
  try {
    up = root.parent;
  } catch {
    return { clips, underInstance: false };
  }
  // The parent's layout mode, so a selected spacer in an auto-layout parent is not "empty".
  const parentLayout =
    up && up.type !== "PAGE" && up.type !== "DOCUMENT" ? up.layoutMode : undefined;
  for (; up && up.type !== "PAGE" && up.type !== "DOCUMENT"; up = up.parent) {
    if (up.type === "INSTANCE") return { clips: [], underInstance: true };
    if (up.clipsContent && up.visible !== false && up.absoluteBoundingBox) {
      clips.push(clipFrameOf(fromRect(up.absoluteBoundingBox), up.name, localFrameOf(up)));
    }
  }
  return { clips, underInstance: false, ...(parentLayout ? { parentLayout } : {}) };
}

interface Box2 {
  x: number;
  y: number;
  width: number;
  height: number;
}

const fromRect = (r: Box2): Box => ({ x: r.x, y: r.y, w: r.width, h: r.height });

/** A layer's own frame (absolute transform and size), when Figma gives both; else undefined. */
function localFrameOf(source: SourceNode): LocalFrame | undefined {
  try {
    const t = source.absoluteTransform;
    if (!t || typeof source.width !== "number" || typeof source.height !== "number") return;
    const ok = t.length === 2 && t.every((row) => row.length === 3 && row.every(Number.isFinite));
    return ok ? { transform: t, w: source.width, h: source.height } : undefined;
  } catch {
    return undefined;
  }
}

const visiblePaints = (paints: unknown): Record<string, unknown>[] =>
  Array.isArray(paints)
    ? paints.filter(
        (p): p is Record<string, unknown> =>
          typeof p === "object" && p !== null && (p as { visible?: boolean }).visible !== false
      )
    : [];

function fontNamesOf(node: SourceNode): string[] | undefined {
  if (node.type !== "TEXT") return undefined;
  try {
    if (node.characters && node.getStyledTextSegments) {
      const keys = new Set<string>();
      for (const segment of node.getStyledTextSegments(["fontName"])) {
        if (segment.fontName) keys.add(fontKey(segment.fontName));
      }
      if (keys.size > 0) return [...keys];
    }
    if (typeof node.fontName === "object" && node.fontName !== null) {
      return [fontKey(node.fontName as { family: string; style: string })];
    }
  } catch {
    // A node that cannot report its fonts is left out of the font rules.
  }
  return undefined;
}

/** The largest font size in a text layer, or undefined when it cannot be read. */
function maxFontSizeOf(node: SourceNode): number | undefined {
  if (node.type !== "TEXT") return undefined;
  try {
    if (typeof node.fontSize === "number") return node.fontSize;
    const sizes = (node.getStyledTextSegments?.(["fontSize"]) ?? [])
      .map((s) => s.fontSize)
      .filter((s): s is number => typeof s === "number");
    return sizes.length > 0 ? Math.max(...sizes) : undefined;
  } catch {
    return undefined;
  }
}

export interface WalkOptions {
  limit: number;
  deep: boolean;
  /** Called once per node; a returned promise is awaited, so the host can yield to Figma. */
  tick?: () => Promise<void> | undefined;
  /** Colour variables, resolved per layer in a deep walk (`resolveVariableFor`). */
  variables?: readonly VariableCandidate[];
}

export interface Snapshot {
  root: CheckNode;
  walkedNodes: number;
  stopped: boolean;
}

/** Builds the snapshot of `roots`, visiting at most `limit` nodes and never entering hidden ones. */
export async function walkSnapshot(
  roots: readonly SourceNode[],
  opts: WalkOptions
): Promise<Snapshot> {
  let walked = 0;
  let stopped = false;

  const build = async (source: SourceNode): Promise<CheckNode> => {
    const pending = opts.tick?.();
    if (pending) await pending;
    walked++;
    const visible = source.visible !== false;
    const rect = source.absoluteBoundingBox;
    const node: CheckNode = {
      id: source.id,
      name: source.name,
      type: source.type,
      visible,
      box: rect
        ? fromRect(rect)
        : { x: source.x ?? 0, y: source.y ?? 0, w: source.width ?? 0, h: source.height ?? 0 },
      children: [],
    };
    if (!rect) node.boxless = true;
    const frame = localFrameOf(source);
    if (frame) node.frame = frame;
    if (source.exportSettings && source.exportSettings.length > 0) {
      node.exportSettings = source.exportSettings.length;
    }
    if (!visible) return node;

    if (source.absoluteRenderBounds) node.renderBox = fromRect(source.absoluteRenderBounds);
    if (source.clipsContent !== undefined) node.clipsContent = source.clipsContent;
    if (source.layoutMode !== undefined) node.layoutMode = source.layoutMode;
    if (source.textAutoResize !== undefined) node.textAutoResize = source.textAutoResize;
    const fills = visiblePaints(source.fills);
    const strokes = visiblePaints(source.strokes);
    node.painted = fills.length > 0 || strokes.length > 0;
    if (strokes.length > 0 || visiblePaints(source.effects).length > 0) node.decorated = true;
    const fontNames = fontNamesOf(source);
    if (fontNames) node.fontNames = fontNames;
    const maxFontSize = maxFontSizeOf(source);
    if (maxFontSize !== undefined) node.maxFontSize = maxFontSize;

    if (opts.deep) {
      // An applied paint style guards the whole layer. A paint's binding is read from its own
      // `boundVariables.color` only: Figma does not document how a node-level list aligns.
      node.fillStyled = typeof source.fillStyleId === "string" && source.fillStyleId !== "";
      const raw = Array.isArray(source.fills) ? (source.fills as unknown[]) : [];
      const paints = raw.map((paint) => paintInfoOf(paint, boundColor(paint)));
      // Only a single plain paint can be offered a variable; any other is only marked `near`.
      const eligible = paints.length === 1 && plainPaint(paints[0]);
      if (opts.variables) {
        for (const info of paints) {
          if (info.type === "SOLID" && info.visible && !info.bound && info.color) {
            resolveVariableFor(info, eligible, source, opts.variables);
          }
        }
      }
      node.paints = paints;
    }

    for (const child of source.children ?? []) {
      if (walked >= opts.limit) {
        stopped = true;
        node.partial = true;
        break;
      }
      node.children.push(await build(child));
    }
    return node;
  };

  const built: CheckNode[] = [];
  const parent: CheckNode = {
    id: "",
    name: "selection",
    type: "ROOT",
    visible: true,
    box: { x: 0, y: 0, w: 0, h: 0 },
    children: built,
  };
  let seeded = false;
  for (const source of roots) {
    if (walked >= opts.limit) {
      stopped = true;
      break;
    }
    const node = await build(source);
    // A selected subtree still sits inside the frames above it: seed its walk with their clips.
    const above = clipsAbove(source);
    if (above.underInstance) node.underInstance = true;
    if (above.clips.length > 0) node.ancestorClips = above.clips;
    if (above.parentLayout) node.parentLayout = above.parentLayout;
    if (above.underInstance || above.clips.length > 0 || above.parentLayout) seeded = true;
    built.push(node);
  }
  // A seeded root is tested as a child of the selection, so it meets its own ancestors' clips.
  const single = built.length === 1 && !seeded;
  return { root: single ? built[0] : parent, walkedNodes: walked, stopped };
}

export interface LayoutCheckOptions {
  deep?: boolean;
  maxFindings?: number;
  limit?: number;
  tick?: () => Promise<void> | undefined;
  fonts: { has: (font: { family: string; style: string }) => Promise<boolean> };
  /** Local colour variables (`loadColourSources`), resolved per layer in a deep check. */
  variables?: readonly VariableCandidate[];
  /** Local paint styles with their whole paint stacks (`paintStyleEntries`). */
  paintStyles?: PaintStyleEntry[];
  /** Notes from setting the check up, shown ahead of the walk's own. */
  notes?: string[];
}

export interface LayoutCheckResult extends CheckResult {
  walkedNodes: number;
  /** Present when the walk hit the node limit and the rest of the tree was not checked. */
  stoppedAt?: number;
  notes?: string[];
}

function collectFonts(node: CheckNode, into: Set<string>): void {
  for (const key of node.fontNames ?? []) into.add(key);
  for (const child of node.children) collectFonts(child, into);
}

/** The whole tool: walk, look up which fonts are missing, run the rules. */
export async function runLayoutCheck(
  roots: readonly SourceNode[],
  opts: LayoutCheckOptions
): Promise<LayoutCheckResult> {
  const limit = opts.limit ?? MAX_CHECK_NODES;
  const snapshot = await walkSnapshot(roots, {
    limit,
    deep: opts.deep === true,
    tick: opts.tick,
    variables: opts.variables,
  });
  const notes: string[] = [...(opts.notes ?? [])];

  let missingFonts: Set<string> | undefined;
  const used = new Set<string>();
  collectFonts(snapshot.root, used);
  try {
    const checked = await Promise.all(
      [...used].map(async (key) => {
        const [family, style] = key.split("|");
        return (await opts.fonts.has({ family, style })) ? null : key;
      })
    );
    missingFonts = new Set(checked.filter((k): k is string => k !== null));
  } catch (err) {
    notes.push(
      `Missing-font check skipped: the font list could not be read (${err instanceof Error ? err.message : String(err)}). Call list_fonts to retry.`
    );
  }

  const result = checkLayout(snapshot.root, {
    maxFindings: opts.maxFindings,
    deep: opts.deep,
    missingFonts,
    paintStyles: opts.paintStyles,
  });
  const { skippedText, boxCompared, ...rest } = result;
  const out: LayoutCheckResult = { ...rest, walkedNodes: snapshot.walkedNodes };
  if (skippedText) {
    notes.push(
      `${skippedText} text layer${skippedText === 1 ? "" : "s"} with effects or strokes ${skippedText === 1 ? "was" : "were"} not checked for overflow.`
    );
  }
  if (boxCompared) {
    notes.push(
      "A frame has too many rotated layers to compare them all by shape, so some were compared by their bounding boxes: an overlap reported there that involves a rotated layer may not be real, so confirm it in a screenshot. Rotated layers are compared with their siblings, so checking one of them alone does not recheck the pair; a nodeId helps only when this check covered more than the crowded frame."
    );
  }
  if (snapshot.stopped) {
    out.stoppedAt = limit;
    notes.push(
      `Stopped after ${limit} nodes; the rest was not checked. Pass a nodeId for a smaller part of the file.`
    );
  }
  if (notes.length > 0) out.notes = notes;
  return out;
}

/** A node that may live on a page that is not loaded yet. */
export interface PageLinked {
  type: string;
  parent?: PageLinked | null;
  loadAsync?: () => Promise<void>;
}

/**
 * Under dynamic-page loading, reading `children` on a node of an unloaded page throws. Walks up
 * `parent` to the PAGE and loads it.
 */
export async function loadOwningPage(node: PageLinked): Promise<void> {
  let current: PageLinked | null | undefined = node;
  while (current && current.type !== "PAGE") current = current.parent;
  if (current?.loadAsync) await current.loadAsync();
}
