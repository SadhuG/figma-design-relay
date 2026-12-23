/**
 * The pure half of render_diagram: checks the laid-out graph the server sends, before a single
 * node is created, and maps its vocabulary onto FigJam's. The follower → leader hop passes this
 * payload through unvalidated, and one that failed half-way would leave half a diagram behind.
 */
import { fail, isNumber, isRecord } from "./util";

type ShapeType = ShapeWithTextNode["shapeType"];
type StrokeCap = ConnectorNode["connectorEndStrokeCap"];
type Magnet = ConnectorEndpointEndpointNodeIdAndMagnet["magnet"];

export type RenderLine = { label?: string; style: string; startCap?: string; endCap?: string };

export interface RenderDiagram {
  kind: string;
  nodes: Array<Rect & { id: string; label: string; shape: string }>;
  edges: Array<RenderLine & { from: string; to: string }>;
  segments: Array<RenderLine & { role: string; start: Vector; end: Vector }>;
}

// Maps, because a lookup on an object would accept "constructor" as a shape or cap.
const SHAPES = new Map<string, ShapeType>(
  Object.entries({
    rect: "SQUARE",
    round: "ROUNDED_RECTANGLE",
    stadium: "ROUNDED_RECTANGLE",
    subroutine: "PREDEFINED_PROCESS",
    cylinder: "ENG_DATABASE",
    circle: "ELLIPSE",
    hexagon: "HEXAGON",
    diamond: "DIAMOND",
    parallelogram: "PARALLELOGRAM_RIGHT",
    "parallelogram-alt": "PARALLELOGRAM_LEFT",
    trapezoid: "TRAPEZOID",
    actor: "ROUNDED_RECTANGLE",
    entity: "SQUARE",
    state: "ROUNDED_RECTANGLE",
    start: "ELLIPSE",
    end: "ELLIPSE",
  })
);

const CAPS = new Map<string, StrokeCap>(
  Object.entries({
    none: "NONE",
    arrow: "ARROW_EQUILATERAL",
    "open-arrow": "ARROW_LINES",
    circle: "CIRCLE_FILLED",
    "zero-or-one": "ERD_ZERO_OR_ONE",
    "exactly-one": "ERD_EXACTLY_ONE",
    "zero-or-more": "ERD_ZERO_OR_MORE",
    "one-or-more": "ERD_ONE_OR_MORE",
  })
);

const malformed = (what: string): never =>
  fail(
    `render_diagram received a malformed diagram: ${what}. Call generate_diagram with Mermaid source instead of render_diagram directly.`
  );

const isPoint = (value: unknown) => isRecord(value) && isNumber(value.x) && isNumber(value.y);

const checkLine = ({ style, startCap, endCap, label }: Record<string, unknown>, where: string) => {
  if (!["solid", "dashed", "thick"].includes(style as string)) {
    malformed(`${where} has style ${String(style)}`);
  }
  for (const cap of [startCap, endCap]) {
    if (cap !== undefined && !CAPS.has(cap as string)) {
      malformed(`${where} has an unknown cap ${String(cap)}`);
    }
  }
  if (label !== undefined && typeof label !== "string") malformed(`${where} has a non-text label`);
};

/** The FigJam shape that draws a parser shape; never a substitute for one without. */
export const shapeFor = (shape: string): ShapeType =>
  SHAPES.get(shape) ?? malformed(`shape "${shape}" has no FigJam equivalent`);

/** Checks `request.params.diagram`; throws when any part of it cannot be drawn exactly. */
export const readDiagramPayload = (value: unknown): RenderDiagram => {
  if (!isRecord(value)) return malformed("no diagram object");
  const { kind, nodes, edges, segments } = value;
  if (!Array.isArray(nodes) || !Array.isArray(edges) || !Array.isArray(segments)) {
    return malformed("nodes, edges and segments must all be arrays");
  }
  const each = (
    list: unknown[],
    noun: string,
    check: (item: Record<string, unknown>, where: string) => void
  ) =>
    list.forEach((item, i) => {
      const where = `${noun} ${i}`;
      if (isRecord(item)) check(item, where);
      else malformed(`${where} is not an object`);
    });

  each(nodes, "node", ({ id, label, shape, x, y, width, height }, where) => {
    if (typeof id !== "string" || typeof label !== "string") {
      malformed(`${where} lacks an id or label`);
    }
    if (![x, y].every(isNumber) || ![width, height].every((n) => isNumber(n) && n > 0)) {
      malformed(`${where} (${String(id)}) has no position or size`);
    }
    shapeFor(shape as string);
  });
  const ids = new Set<unknown>(nodes.map(({ id }) => id as unknown));
  each(edges, "edge", (edge, where) => {
    for (const end of [edge.from, edge.to]) {
      if (!ids.has(end)) {
        malformed(`${where} names ${String(end)}, which is not a node in the diagram`);
      }
    }
    checkLine(edge, where);
  });
  each(segments, "segment", (segment, where) => {
    if (!isPoint(segment.start) || !isPoint(segment.end)) {
      malformed(`${where} has no start or end point`);
    }
    checkLine(segment, where);
  });
  return { kind: typeof kind === "string" ? kind : "diagram", nodes, edges, segments };
};

/** The cap for one end of a link: by default none at its start and an arrow at its end. */
export const capFor = (cap: string | undefined, end: "start" | "end"): StrokeCap =>
  CAPS.get(cap ?? (end === "start" ? "none" : "arrow")) ?? "NONE";

/** One end of a connector: a node, by a side the caller may choose, or a free point. */
export type ConnectorEnd = { nodeId: string; anchor?: string } | { position: Vector };

/** FigJam picks the sides, except on a self-loop: AUTO on both ends would collapse it to a point. */
const magnetFor = (anchor: string | undefined, onLoop: Magnet | false): Magnet => {
  if (!anchor) return onLoop || "AUTO";
  return /^(top|bottom|left|right)$/.test(anchor) ? (anchor.toUpperCase() as Magnet) : "AUTO";
};

/**
 * Joins a connector's ends. A new one takes the line type last picked in FigJam's toolbar, and a
 * straight one refuses most magnets, so the line type is set before either end.
 *
 * With one end on a node, Figma keeps a connector in the closest container its ends share, and a
 * bare position belongs to the page: anchored to the parent, the free end stays in it, in its own
 * coordinates. With no node, Figma reads both ends as canvas locations while the caller's are
 * relative to the parent: they are mapped through its transform.
 */
export const joinEnds = (
  connector: ConnectorNode,
  start: ConnectorEnd,
  end: ConnectorEnd,
  parent?: BaseNode
): void => {
  const joined = [start, end].flatMap((side) => ("nodeId" in side ? side.nodeId : []));
  const loop = joined.length === 2 && joined[0] === joined[1];
  const container = parent && parent.type !== "PAGE" ? (parent as SceneNode) : undefined;
  const endpoint = (side: ConnectorEnd, onLoop: Magnet): ConnectorEndpoint => {
    if ("nodeId" in side) {
      return { endpointNodeId: side.nodeId, magnet: magnetFor(side.anchor, loop && onLoop) };
    }
    const { x, y } = side.position;
    if (!container) return { position: { x, y } };
    if (joined.length > 0) return { endpointNodeId: container.id, position: { x, y } };
    if (!("absoluteTransform" in container)) return { position: { x, y } };
    const [[a, b, tx], [c, d, ty]] = container.absoluteTransform;
    return { position: { x: a * x + b * y + tx, y: c * x + d * y + ty } };
  };
  connector.connectorLineType = "ELBOWED";
  connector.connectorStart = endpoint(start, "RIGHT");
  connector.connectorEnd = endpoint(end, "TOP");
};

/** Runs `work`; if it throws, removes every node it put in `created`, having no rollback. */
export const removeOnFailure = async <T>(
  created: Array<{ readonly removed: boolean; remove(): void }>,
  work: () => Promise<T>
): Promise<T> => {
  try {
    return await work();
  } catch (error) {
    for (const node of created) if (!node.removed) node.remove();
    throw error;
  }
};

/** `figma.loadFontAsync`, once per font: awaiting it per node adds up. A failure can be retried. */
export const fontLoader = (
  load: (font: FontName) => Promise<void>
): ((font: FontName) => Promise<void>) => {
  const pending = new Map<string, Promise<void>>();
  return (font) => {
    const key = `${font.family}::${font.style}`;
    const loading =
      pending.get(key) ??
      load(font).catch((error: unknown) => {
        pending.delete(key);
        throw error;
      });
    pending.set(key, loading);
    return loading;
  };
};

/** The font to load before writing a label. A new connector reports none; FigJam uses this one. */
export const labelFont = (font: FontName): FontName =>
  font.family === "" ? { family: "Inter", style: "Medium" } : font;

export const strokeFor = (style: string): { dashPattern: number[]; strokeWeight: number } => ({
  dashPattern: style === "dashed" ? [8, 8] : [],
  strokeWeight: style === "thick" ? 5 : 2,
});

const PLACEMENT_GAP = 200;

/** Where to put a new diagram: to the right of everything on the page, top-aligned with it. */
export const placementOrigin = (existing: Rect[]): Vector =>
  existing.length === 0
    ? { x: 0, y: 0 }
    : {
        x: Math.max(...existing.map((box) => box.x + box.width)) + PLACEMENT_GAP,
        y: Math.min(...existing.map((box) => box.y)),
      };
