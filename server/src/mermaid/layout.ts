/**
 * Positions a parsed diagram, so the plugin only has to create what it is given.
 *
 * Flowcharts, ER and state diagrams get a ranked layout: a node's rank is its longest distance
 * from a root once cycles are broken, so a loop still terminates and still draws every edge.
 * Sequence diagrams mean the order of their messages, so they get participants in a row, a
 * lifeline under each, and one row per message, all drawn as free-floating connector segments.
 */
import type { Diagram, DiagramEdge, DiagramNode, EdgeCap, EdgeStyle } from "./parse.js";

export interface Point {
  x: number;
  y: number;
}

interface Size {
  width: number;
  height: number;
}

export type PositionedNode = DiagramNode & Point & Size;

/** A connector drawn between two points rather than two nodes. No `endCap` means an arrowhead. */
export interface Segment {
  role: "message" | "lifeline";
  start: Point;
  end: Point;
  label?: string;
  style: EdgeStyle;
  startCap?: EdgeCap;
  endCap?: EdgeCap;
}

/** Only a sequence diagram has `segments`, and it has no node-to-node `edges`. */
export interface PositionedDiagram extends Diagram, Size {
  nodes: PositionedNode[];
  segments: Segment[];
}

// FigJam's shape text is about 16 px; these estimates only need to keep labels inside their
// shapes, not to measure them exactly.
const CHAR_WIDTH = 9;
const LINE_HEIGHT = 22;
const PAD_X = 48;
const PAD_Y = 36;
const MIN_WIDTH = 160;
const MAX_WIDTH = 360;
const MIN_HEIGHT = 80;
const TERMINAL_SIZE = 40;

const GAP_ALONG = 100;
const GAP_ACROSS = 60;

const MESSAGE_ROW = 56;
const LOOP_WIDTH = 60;
const LOOP_HEIGHT = 28;
const LIFELINE_TAIL = 40;

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);

const sizeOf = ({ shape, label }: DiagramNode): Size => {
  if (shape === "start" || shape === "end") return { width: TERMINAL_SIZE, height: TERMINAL_SIZE };
  const lines = label.split("\n").map((line) => line.length);
  const wanted = Math.max(...lines) * CHAR_WIDTH + PAD_X;
  const width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, wanted));
  const perLine = Math.floor((width - PAD_X) / CHAR_WIDTH);
  const wrapped = sum(lines.map((length) => Math.max(1, Math.ceil(length / perLine))));
  const height = Math.max(MIN_HEIGHT, wrapped * LINE_HEIGHT + PAD_Y);
  if (shape === "circle") {
    const side = Math.max(width, height);
    return { width: side, height: side };
  }
  // Shapes whose drawn outline leaves less room for text than their box.
  const scale = shape === "diamond" ? 1.5 : shape === "hexagon" ? 1.2 : 1;
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
};

/**
 * Longest-path ranks. A depth-first pass finds the edges that close a cycle and, by finishing
 * children first, a topological order of the rest; one sweep over it ranks the nodes, linear in
 * the graph where enumerating paths would be exponential in a dense one.
 */
const rankNodes = (nodes: DiagramNode[], edges: DiagramEdge[]): Map<string, number> => {
  const outgoing = new Map(nodes.map((node) => [node.id, [] as string[]]));
  const hasIncoming = new Set<string>();
  for (const { from, to } of edges) {
    if (from === to) continue;
    outgoing.get(from)!.push(to);
    hasIncoming.add(to);
  }

  const state = new Map<string, "open" | "done">();
  const forward: Array<[string, string]> = [];
  const finished: string[] = [];
  // Recursion is bounded by the parser's 200-node limit.
  const visit = (id: string): void => {
    state.set(id, "open");
    for (const child of outgoing.get(id)!) {
      if (state.get(child) === "open") continue;
      forward.push([id, child]);
      if (!state.has(child)) visit(child);
    }
    state.set(id, "done");
    finished.push(id);
  };
  const roots = nodes.filter((node) => !hasIncoming.has(node.id));
  for (const { id } of [...roots, ...nodes]) if (!state.has(id)) visit(id);

  const rank = new Map(nodes.map((node) => [node.id, 0]));
  for (const id of finished.reverse()) {
    for (const [from, to] of forward) {
      if (from === id) rank.set(to, Math.max(rank.get(to)!, rank.get(id)! + 1));
    }
  }
  return rank;
};

/** Orders each rank by the mean position of its parents, one pass down, to cut crossings. */
const orderRanks = ({ nodes, edges }: Diagram): DiagramNode[][] => {
  const ranks = rankNodes(nodes, edges);
  const layers: DiagramNode[][] = [];
  for (const node of nodes) (layers[ranks.get(node.id)!] ??= []).push(node);

  const position = new Map<string, number>();
  return layers.map((layer, rank) => {
    const keyed = layer.map((node, index) => {
      const parents = edges
        .filter(({ from, to }) => to === node.id && ranks.get(from)! < rank)
        .map(({ from }) => position.get(from)!);
      return { node, key: parents.length > 0 ? sum(parents) / parents.length : index };
    });
    const ordered = keyed.sort((a, b) => a.key - b.key).map(({ node }) => node);
    ordered.forEach((node, index) => position.set(node.id, index));
    return ordered;
  });
};

const layoutRanked = (diagram: Diagram): PositionedDiagram => {
  const { direction } = diagram;
  const horizontal = direction === "LR" || direction === "RL";
  const layers = orderRanks(diagram);
  if (direction === "BT" || direction === "RL") layers.reverse();
  // `along` is the way the diagram flows, `across` the way one rank spreads.
  const sized = layers.map((layer) =>
    layer.map((node) => {
      const { width, height } = sizeOf(node);
      const [along, across] = horizontal ? [width, height] : [height, width];
      return { node, width, height, along, across };
    })
  );
  const spans = sized.map(
    (layer) => sum(layer.map(({ across }) => across)) + GAP_ACROSS * (layer.length - 1)
  );
  const widest = Math.max(...spans);

  const placed = new Map<string, PositionedNode>();
  let alongAt = 0;
  sized.forEach((layer, index) => {
    const thickness = Math.max(...layer.map(({ along }) => along));
    let acrossAt = (widest - spans[index]) / 2;
    for (const { node, width, height, along, across } of layer) {
      const offset = Math.round(alongAt + (thickness - along) / 2);
      const start = Math.round(acrossAt);
      const at = horizontal ? { x: offset, y: start } : { x: start, y: offset };
      placed.set(node.id, { ...node, ...at, width, height });
      acrossAt += across + GAP_ACROSS;
    }
    alongAt += thickness + GAP_ALONG;
  });

  const nodes = diagram.nodes.map((node) => placed.get(node.id)!);
  return {
    ...diagram,
    nodes,
    segments: [],
    width: Math.max(...nodes.map((node) => node.x + node.width)),
    height: Math.max(...nodes.map((node) => node.y + node.height)),
  };
};

const layoutSequence = (diagram: Diagram): PositionedDiagram => {
  const sizes = diagram.nodes.map(sizeOf);
  const header = Math.max(...sizes.map((size) => size.height));
  const longest = Math.max(0, ...diagram.edges.map((edge) => edge.label?.length ?? 0));

  const centers: number[] = [];
  sizes.forEach(({ width }, index) => {
    if (index === 0) return centers.push(width / 2);
    const apart = sizes[index - 1].width / 2 + width / 2;
    return centers.push(centers[index - 1] + GAP_ACROSS + Math.max(apart, longest * CHAR_WIDTH));
  });
  const nodes = diagram.nodes.map((node, index) => ({
    ...node,
    x: Math.round(centers[index] - sizes[index].width / 2),
    y: 0,
    ...sizes[index],
  }));
  const centerOf = new Map(diagram.nodes.map((node, index) => [node.id, centers[index]]));

  const messages: Segment[] = [];
  let y = header + MESSAGE_ROW;
  for (const { from, to, label, style, startCap, endCap } of diagram.edges) {
    const start = { x: centerOf.get(from)!, y };
    const base = { role: "message" as const, style };
    const named = label ? { label } : {};
    const capped = endCap ? { endCap } : {};
    if (from === to) {
      // A connector cannot start and end at one point, so a self-message is drawn as three:
      // out, down, and back with the arrowhead.
      const out = { x: start.x + LOOP_WIDTH, y };
      const down = { x: out.x, y: y + LOOP_HEIGHT };
      messages.push(
        { ...base, start, end: out, ...named, endCap: "none" },
        { ...base, start: out, end: down, endCap: "none" },
        { ...base, start: down, end: { x: start.x, y: down.y }, ...capped }
      );
      y = down.y;
    } else {
      const end = { x: centerOf.get(to)!, y };
      messages.push({ ...base, start, end, ...named, ...(startCap && { startCap }), ...capped });
    }
    y += MESSAGE_ROW;
  }

  const bottom = Math.max(y - MESSAGE_ROW, header) + LIFELINE_TAIL;
  const lifelines = centers.map((x): Segment => ({
    role: "lifeline",
    start: { x, y: header },
    end: { x, y: bottom },
    style: "dashed",
    endCap: "none",
  }));
  const segments = [...lifelines, ...messages];
  const points = segments.flatMap((segment) => [segment.start, segment.end]);
  return {
    ...diagram,
    nodes,
    edges: [],
    segments,
    width: Math.max(...nodes.map((node) => node.x + node.width), ...points.map(({ x }) => x)),
    height: Math.max(...points.map((point) => point.y)),
  };
};

/** Assigns coordinates to every node: positioned nodes, connectors to draw, bounding box. */
export const layoutDiagram = (diagram: Diagram): PositionedDiagram =>
  diagram.kind === "sequence" ? layoutSequence(diagram) : layoutRanked(diagram);
