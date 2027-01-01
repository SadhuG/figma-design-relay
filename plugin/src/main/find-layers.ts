/** find_layers: layers by name, text or type, or an outline of what is under a root. Reads only. */
import { compact, isNumber, orNothing, toHex, type Layer } from "./util";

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
  details?: LayerDetails;
}

/** How a layer looks, in words short enough to scan. */
export interface LayerDetails {
  /** "Inter Semi Bold 16/24": family, style, size and line height. */
  font?: string;
  fill?: string;
  /** "VERTICAL gap 16 padding 24 16 24 16": top, right, bottom, left. */
  layout?: string;
  /** An instance's main component, after its set's name when it is a variant. */
  component?: string;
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

/** The layers directly inside. A table's cells are not layers: they have no name, and its text has theirs. */
const childrenOf = (node: Pick<Layer, "type"> & Partial<ChildrenMixin>): readonly SceneNode[] =>
  (node.type !== "TABLE" && node.children) || [];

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

const tidy = (value: number): number => Math.round(value * 100) / 100;

const fontOf = ({ fontName, fontSize, lineHeight }: TextNode): string | undefined => {
  const values: unknown[] = [fontName, fontSize, lineHeight];
  if (values.some((value) => typeof value === "symbol")) return "mixed";
  if (!values.every(Boolean)) return undefined;
  const { family, style } = fontName as FontName;
  const line = lineHeight as LineHeight;
  const height =
    line.unit === "AUTO" ? "auto" : `${tidy(line.value)}${line.unit === "PERCENT" ? "%" : ""}`;
  return `${family} ${style} ${tidy(fontSize as number)}/${height}`;
};

const fillOf = (fills: readonly Paint[] | symbol | undefined): string | undefined => {
  if (typeof fills === "symbol") return "mixed";
  const shown = (fills ?? []).filter(({ visible }) => visible !== false);
  const words = shown.map((paint) => {
    const { type, opacity = 1 } = paint;
    const colour = type === "SOLID" ? toHex(paint.color) : type;
    return opacity < 1 ? `${colour} ${Math.round(opacity * 100)}%` : colour;
  });
  return words.join(", ") || undefined;
};

const layoutOf = (node: Layer): string | undefined => {
  if (!node.layoutMode || node.layoutMode === "NONE") return undefined;
  const gap =
    node.layoutMode === "GRID"
      ? `${tidy(node.gridRowGap)} ${tidy(node.gridColumnGap)}`
      : node.primaryAxisAlignItems === "SPACE_BETWEEN"
        ? "auto"
        : tidy(node.itemSpacing);
  const sides = [node.paddingTop, node.paddingRight, node.paddingBottom, node.paddingLeft];
  const wrap = node.layoutWrap === "WRAP" ? " wrap" : "";
  return `${node.layoutMode}${wrap} gap ${gap} padding ${sides.map(tidy).join(" ")}`;
};

const describe = (node: Layer): LayerDetails => {
  const isText = node.type === "TEXT" || node.type === "TEXT_PATH";
  const words = isText ? node : (node as unknown as Partial<StickyNode>).text;
  return compact({
    font: words ? fontOf(words as TextNode) : undefined,
    fill: fillOf(node.fills as readonly Paint[] | symbol),
    layout: layoutOf(node),
  });
};

/** An instance's main component by name; nothing when Figma can't say. */
const componentOf = async (node: Layer): Promise<string | undefined> => {
  try {
    const main = await (node as unknown as InstanceNode).getMainComponentAsync();
    const set = main?.parent?.type === "COMPONENT_SET" ? `${main.parent.name} / ` : "";
    return main ? `${set}${main.name}` : undefined;
  } catch {
    return undefined;
  }
};

const isHidden = (node: BaseNode | null): boolean =>
  node !== null && ((node as SceneNode).visible === false || isHidden(node.parent ?? null));

/**
 * Runs `work` with hidden layers inside instances readable, as Dev Mode leaves them out. Only for
 * work that doesn't wait: a script running beside it must find the setting as it left it.
 */
export function withHiddenLayers<T>(
  host: Pick<PluginAPI, "skipInvisibleInstanceChildren">,
  work: () => T
): T {
  const before = host.skipInvisibleInstanceChildren;
  host.skipInvisibleInstanceChildren = false;
  try {
    return work();
  } finally {
    host.skipInvisibleInstanceChildren = before;
  }
}

/** One layer still to visit, with what its parents say about it. */
interface Step {
  node: Layer;
  depth: number;
  path: string;
  hidden: boolean;
}

/**
 * Walks what is under each root, in layer order. With a filter it goes to every depth and into
 * instances; without one it is an outline. `pause` lets Figma breathe on a long walk, and `read` runs
 * each stretch of reading between two waits.
 */
export async function findLayers(
  roots: readonly (PageNode | SceneNode)[],
  query: LayerQuery,
  pause?: () => Promise<void>,
  read: <T>(work: () => T) => T = (work) => work()
): Promise<LayerSearch> {
  const name = query.name === undefined ? undefined : query.name.toLowerCase();
  const text = query.text === undefined ? undefined : folded(query.text);
  const { types } = query;
  const searching = name !== undefined || text !== undefined || types !== undefined;
  const maxDepth = query.maxDepth ?? (searching ? Infinity : OUTLINE_DEPTH);
  const limit = Math.min(query.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
  const layers: FoundLayer[] = [];
  /** The instances among them, whose main components are looked up together at the end. */
  const instances: Array<{ found: FoundLayer; node: Layer }> = [];
  let total = 0;
  let walked = 0;

  const finish = async (stoppedAt?: number): Promise<LayerSearch> => {
    const lookUp = async ({ found, node }: (typeof instances)[number]) => {
      const component = await componentOf(node);
      if (component) found.details = { ...found.details, component };
    };
    await Promise.all(read(() => instances.map(lookUp)));
    const truncated = stoppedAt !== undefined || total > layers.length;
    return compact({ layers, total, truncated, stoppedAt });
  };

  for (const root of roots) {
    if (read(() => root.type) === "PAGE") await (root as PageNode).loadAsync();
    const place = read(() => placeIn(root as unknown as Layer));
    // A list of steps, not recursion: a deep file would overflow the call stack.
    const steps: Step[] = [];
    const enter = (parent: Layer, depth: number, path: string, hidden: boolean) => {
      const children = childrenOf(parent);
      for (let i = children.length - 1; i >= 0; i--) {
        steps.push({ node: children[i] as unknown as Layer, depth, path, hidden });
      }
    };
    const visit = (step: Step) => {
      const { node, depth, path } = step;
      // Deleted while the walk paused: reading it would throw.
      if (node.removed) return;
      const hidden = step.hidden || node.visible === false;
      const entered = depth < maxDepth && (searching || node.type !== "INSTANCE");
      if (entered && "children" in node) {
        enter(node, depth + 1, path ? `${path} / ${node.name}` : node.name, hidden);
      }
      const matches =
        (!types || types.includes(node.type)) &&
        (name === undefined || node.name.toLowerCase().includes(name)) &&
        (text === undefined || folded(textOf(node) ?? "").includes(text));
      if (matches && ++total <= limit) {
        const words = textOf(node);
        const inside = entered ? 0 : childrenOf(node).length;
        const found: FoundLayer = compact({
          ...{ id: node.id, type: node.type, name: node.name, path },
          page: roots.length > 1 ? root.name : undefined,
          ...place(node),
          width: whole(node.width),
          height: whole(node.height),
          text: words ? shortened(words) : undefined,
          hidden: hidden ? (true as const) : undefined,
          childCount: inside || undefined,
          details: query.details ? orNothing(describe(node)) : undefined,
        });
        layers.push(found);
        if (query.details && node.type === "INSTANCE") instances.push({ found, node });
      }
    };
    /** Visits layers up to the next pause. */
    const visitSome = () => {
      do {
        visit(steps.pop()!);
        walked++;
      } while (steps.length > 0 && walked % PAUSE_EVERY !== 0);
    };
    read(() => enter(root as unknown as Layer, 1, "", isHidden(root)));
    while (steps.length > 0) {
      if (walked === MAX_WALKED) return finish(MAX_WALKED);
      read(visitSome);
      if (walked % PAUSE_EVERY === 0) await pause?.();
    }
  }
  return finish();
}
