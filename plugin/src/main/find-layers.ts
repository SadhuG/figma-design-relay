/** find_layers: layers by name, text or type, or an outline of what is under a root. Reads only. */
import { compact, isNumber, type Layer } from "./util";

export interface LayerQuery {
  name?: string;
  text?: string;
  types?: string[];
  maxDepth?: number;
  limit?: number;
  details?: boolean;
}

export interface FoundLayer {
  id: string;
  type: string;
  name: string;
  /** The names of the layers it is in, below the root. */
  path: string;
  /** The page it is on, when several were searched. */
  page?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  text?: string;
  hidden?: true;
  /** How many layers are directly inside one that was listed but not entered. */
  childCount?: number;
}

export interface LayerSearch {
  layers: FoundLayer[];
  /** Every match, those past `limit` included. */
  total: number;
  truncated: boolean;
  stoppedAt?: number;
}

export const MAX_WALKED = 50_000;
const PAUSE_EVERY = 1000;
const OUTLINE_DEPTH = 3;
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;
const MAX_TEXT = 200;

/** Case and line breaks aside: a wrapped title still matches as it reads. */
const folded = (value: string): string => value.replace(/\s+/g, " ").toLowerCase();

const textOf = (layer: Layer): string | undefined => {
  const node = layer as unknown as SceneNode;
  if (node.type === "TEXT" || node.type === "TEXT_PATH") return node.characters;
  if (node.type === "CODE_BLOCK") return node.code;
  if (node.type === "TABLE") {
    const cells: string[] = [];
    for (let row = 0; row < node.numRows; row++) {
      for (let column = 0; column < node.numColumns; column++) {
        cells.push(node.cellAt(row, column).text.characters);
      }
    }
    return cells.filter(Boolean).join(" | ");
  }
  // A sticky, a shape or a connector keeps its words in a text sublayer.
  return (node as Partial<StickyNode>).text?.characters;
};

/** Cut without leaving half an emoji. */
const shortened = (text: string): string =>
  text.length <= MAX_TEXT
    ? text
    : text.slice(0, MAX_TEXT - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";

const whole = (value: unknown): number | undefined =>
  isNumber(value) ? Math.round(value) || 0 : undefined;

/** Turns a layer's place on the page into its place inside the root, a turned root included. */
const placeIn = (root: Layer): ((node: Layer) => { x?: number; y?: number }) => {
  const from = root.type === "PAGE" ? undefined : root.absoluteTransform;
  const [[a, c, left], [b, d, top]] = from ?? [
    [1, 0, 0],
    [0, 1, 0],
  ];
  const scale = a * d - b * c || 1;
  return (node) => {
    const at = node.absoluteTransform;
    if (!at) return {};
    const [dx, dy] = [at[0][2] - left, at[1][2] - top];
    return { x: whole((d * dx - c * dy) / scale), y: whole((a * dy - b * dx) / scale) };
  };
};

const isHidden = (node: BaseNode | null): boolean =>
  node !== null && ((node as SceneNode).visible === false || isHidden(node.parent ?? null));

/** One layer still to visit, with what its parents say about it. */
interface Step {
  node: Layer;
  depth: number;
  path: string;
  hidden: boolean;
}

/**
 * Walks what is under each root, in layer order. With a filter it goes to every depth and into
 * instances; without one it is an outline. `pause` lets Figma breathe on a long walk.
 */
export async function findLayers(
  roots: readonly (PageNode | SceneNode)[],
  query: LayerQuery,
  pause?: () => Promise<void>
): Promise<LayerSearch> {
  const name = query.name === undefined ? undefined : folded(query.name);
  const text = query.text === undefined ? undefined : folded(query.text);
  const { types } = query;
  const searching = name !== undefined || text !== undefined || types !== undefined;
  const maxDepth = query.maxDepth ?? (searching ? Infinity : OUTLINE_DEPTH);
  const limit = Math.min(query.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
  const layers: FoundLayer[] = [];
  let total = 0;
  let walked = 0;

  for (const root of roots) {
    if (root.type === "PAGE") await root.loadAsync();
    const place = placeIn(root as unknown as Layer);
    // A list of steps, not recursion: a deep file would overflow the call stack.
    const steps: Step[] = [];
    const enter = (parent: object, depth: number, path: string, hidden: boolean) => {
      const { children = [] } = parent as { children?: readonly unknown[] };
      for (let i = children.length - 1; i >= 0; i--) {
        steps.push({ node: children[i] as Layer, depth, path, hidden });
      }
    };
    enter(root, 1, "", isHidden(root));
    for (let step = steps.pop(); step; step = steps.pop()) {
      if (walked === MAX_WALKED) return { layers, total, truncated: true, stoppedAt: MAX_WALKED };
      walked++;
      const { node, depth, path } = step;
      // Deleted while the walk paused: reading it would throw.
      if (!node.removed) {
        const hidden = step.hidden || node.visible === false;
        const entered = depth < maxDepth && (searching || node.type !== "INSTANCE");
        if (entered && "children" in node) {
          enter(node, depth + 1, path ? `${path} / ${node.name}` : node.name, hidden);
        }
        const matches =
          (!types || types.includes(node.type)) &&
          (name === undefined || folded(node.name).includes(name)) &&
          (text === undefined || folded(textOf(node) ?? "").includes(text));
        if (matches && ++total <= limit) {
          const words = textOf(node);
          const inside = entered ? 0 : (node.children?.length ?? 0);
          layers.push(
            compact({
              ...{ id: node.id, type: node.type, name: node.name, path },
              page: roots.length > 1 ? root.name : undefined,
              ...place(node),
              width: whole(node.width),
              height: whole(node.height),
              text: words ? shortened(words) : undefined,
              hidden: hidden ? (true as const) : undefined,
              childCount: inside || undefined,
            })
          );
        }
      }
      if (walked % PAUSE_EVERY === 0) await pause?.();
    }
  }
  return { layers, total, truncated: total > layers.length };
}
