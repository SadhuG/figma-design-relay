/** Layers and clipping frames as convex polygons, so upright and rotated ones share one maths. */

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Point {
  x: number;
  y: number;
}

/** Figma's `absoluteTransform`: local (x, y) maps to (a·x + c·y + e, b·x + d·y + f). */
export type Affine = readonly [
  readonly [number, number, number],
  readonly [number, number, number],
];

/** A layer's absolute transform and its size in its own coordinates. */
export interface LocalFrame {
  transform: Affine;
  w: number;
  h: number;
}

/** A side of a shape: a point on it and its unit normal, pointing out. */
type Side = Point & { nx: number; ny: number };

export interface Shape {
  corners: Point[];
  sides: Side[];
  area: number;
}

/** Below this, in px², an area counts as none: floating-point noise, not a visible part. */
const AREA_EPSILON = 1e-6;
/** Half the thickness a line gets, so it shares an area with what it crosses. */
const HAIRLINE = 0.01;
/** The most of a layer's area that may stay uncovered: 0.05 px of a line. */
const RESIDUAL_EPSILON = 1e-3;

/** True when a layer is rotated or skewed, so its box is larger than its shape. */
export const isTurned = (frame?: LocalFrame): frame is LocalFrame =>
  !!frame && [frame.transform[1][0], frame.transform[0][1]].some((n) => Math.abs(n) > 1e-6);

/**
 * Positive when the points run one way round, negative the other. Measured from the first point:
 * far out on the canvas the products are huge and their small difference would lose digits.
 */
const signedArea = (points: Point[]): number => {
  const [o] = points;
  const cross = (p: Point, q: Point) => (p.x - o.x) * (q.y - o.y) - (q.x - o.x) * (p.y - o.y);
  return points.reduce((sum, p, i) => sum + cross(p, points[(i + 1) % points.length]), 0) / 2;
};

const areaOf = (points: Point[]): number => (points.length > 2 ? Math.abs(signedArea(points)) : 0);

const shapeFrom = (corners: Point[]): Shape => {
  const ring = signedArea(corners) < 0 ? [...corners].reverse() : corners;
  const sides = ring.flatMap(({ x, y }, i) => {
    const next = ring[(i + 1) % ring.length];
    const [dx, dy] = [next.x - x, next.y - y];
    const length = Math.hypot(dx, dy);
    return length > 1e-9 ? [{ x, y, nx: dy / length, ny: -dx / length }] : [];
  });
  return { corners, sides, area: areaOf(corners) };
};

/** A layer's shape: its box unless it is turned. */
export const shapeOf = ({ x, y, w, h }: Box, frame?: LocalFrame): Shape => {
  const [[a, c, e], [b, d, f]] = isTurned(frame)
    ? frame.transform
    : [
        [1, 0, x],
        [0, 1, y],
      ];
  const [right, bottom] = isTurned(frame) ? [frame.w, frame.h] : [w, h];
  const ring = [
    [0, 0],
    [right, 0],
    [right, bottom],
    [0, bottom],
  ];
  return shapeFrom(ring.map(([x, y]) => ({ x: a * x + c * y + e, y: b * x + d * y + f })));
};

/** How far a point lies past the furthest side; 0 or less inside. */
const past = ({ sides }: Shape, p: Point): number =>
  Math.max(...sides.map(({ x, y, nx, ny }) => (p.x - x) * nx + (p.y - y) * ny));

/** How far a shape reaches past another one's sides. */
export const reachPast = (shape: Shape, outer: Shape): number =>
  Math.max(0, ...shape.corners.map((corner) => past(outer, corner)));

/** The part of a polygon inside a shape whose sides are moved out by `slack` px. */
const clip = (polygon: Point[], { sides }: Shape, slack = 0): Point[] =>
  sides.reduce((points, { x, y, nx, ny }) => {
    const outside = points.map((p) => (p.x - x) * nx + (p.y - y) * ny - slack);
    return points.flatMap((p, i) => {
      const next = (i + 1) % points.length;
      const kept = outside[i] <= 0 ? [p] : [];
      if (outside[i] <= 0 === outside[next] <= 0) return kept;
      const t = outside[i] / (outside[i] - outside[next]);
      const q = points[next];
      return [...kept, { x: p.x + t * (q.x - p.x), y: p.y + t * (q.y - p.y) }];
    });
  }, polygon);

/** The area two shapes share. */
export const sharedArea = (a: Shape, b: Shape): number => areaOf(clip(a.corners, b));

/** A line given a hair of thickness; any other shape as it is. */
const fattened = (shape: Shape): Shape => {
  if (shape.area > AREA_EPSILON || shape.sides.length === 0) return shape;
  const [{ nx, ny }] = shape.sides;
  const along = (p: Point) => p.y * nx - p.x * ny;
  const ends = [...shape.corners].sort((p, q) => along(p) - along(q));
  const [from, to] = [ends[0], ends[ends.length - 1]];
  const moved = ({ x, y }: Point, by: number) => ({ x: x + nx * by, y: y + ny * by });
  return shapeFrom([
    moved(from, HAIRLINE),
    moved(to, HAIRLINE),
    moved(to, -HAIRLINE),
    moved(from, -HAIRLINE),
  ]);
};

/** True when no part of a layer, a line included, lies inside a clip. */
export const isOutside = (layer: Shape, clip: Shape): boolean =>
  sharedArea(fattened(layer), clip) <= AREA_EPSILON;

/** True when every part of a layer lies within `slack` px of the clip or of its holder. */
export const isCovered = (layer: Shape, frame: Shape, holder: Shape, slack: number): boolean => {
  const { corners, area } = fattened(layer);
  const inFrame = clip(corners, frame, slack);
  const inHolder = (polygon: Point[]) => areaOf(clip(polygon, fattened(holder), slack));
  return area - areaOf(inFrame) - inHolder(corners) + inHolder(inFrame) <= RESIDUAL_EPSILON;
};

/**
 * Whether two layers cover each other: by more than `threshold` of the smaller one, unless a
 * clearly smaller layer sits inside a bigger one (a label on a card).
 */
export const shapesClash = (a: Shape, b: Shape, threshold: number, slack: number): boolean => {
  const [outer, inner] = a.area >= b.area ? [a, b] : [b, a];
  if (sharedArea(a, b) / inner.area <= threshold) return false;
  return inner.area >= 0.9 * outer.area || reachPast(inner, outer) > slack;
};
