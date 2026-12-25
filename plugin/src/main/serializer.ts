import {
  serializeAnnotations,
  serializeComponentIdentity,
  serializeExportSettings,
  serializeFigJamNode,
  serializeInstanceIdentity,
  serializeLayoutIntent,
  serializeReactions,
  serializeRenderBounds,
  serializeStyles,
  textStyles,
  type Raw,
} from "./node-fields";
import { compact, orNothing, pick } from "./util";

/** A serialized node. docs/reference/serialized-nodes.md documents every field. */
export type SerializedNode = {
  id: string;
  name: string;
  type: string;
  children?: SerializedNode[];
  /** Visible children, in place of `children` at the depth limit. */
  childCount?: number;
  [field: string]: unknown;
};

const STYLE_KINDS = ["fill", "stroke", "effect", "grid", "text"];

/**
 * A lookup that treats a failure as unresolved. Library assets are fetched from Figma's servers on
 * first use, and one unreachable token must not fail a whole document read: it keeps its bare id.
 */
const orNull =
  <A extends unknown[], T>(lookup: (...args: A) => Promise<T | null | undefined>) =>
  async (...args: A): Promise<T | null> => {
    try {
      return (await lookup(...args)) ?? null;
    } catch {
      return null;
    }
  };

const lookupVariable = orNull((id: string) => figma.variables.getVariableByIdAsync(id));
const lookupCollection = orNull((id: string) => figma.variables.getVariableCollectionByIdAsync(id));
const lookupStyle = orNull((id: string) => figma.getStyleByIdAsync(id));
const instanceIdentity = orNull(serializeInstanceIdentity);

/** Thrown once a budgeted walk passes its limit. */
export class OverBudget extends Error {}

/**
 * The characters a walk may still spend, and a window on the nodes it serializes at once: as many
 * as the budget left could still hold, guessing low. A parent starts all its children together, so
 * without a window a wide page would be almost fully read before the first leaf added its length.
 */
export class ReadBudget {
  /** The serialized length of what the walk has finished. */
  spent = 0;
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly limit: number) {}

  private hasRoom(): boolean {
    const room = Math.floor((this.limit - this.spent) / 150);
    return this.active < Math.min(1000, Math.max(64, room));
  }

  /** Adds a node's own characters; throws once the budget is spent, so a concurrent walk stops. */
  charge(chars = 0): void {
    this.spent += chars;
    if (this.spent > this.limit) throw new OverBudget("The read passed its character budget.");
  }

  /** Runs one node's reading once the window has a place for it, first come first served. */
  async inWindow<T>(read: () => Promise<T>): Promise<T> {
    if (this.hasRoom()) this.active++;
    // Counted in by whoever lets it through, before it resumes.
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await read();
    } finally {
      this.active--;
      while (this.waiting.length > 0 && this.hasRoom()) {
        this.active++;
        this.waiting.shift()!();
      }
    }
  }
}

/** Awaits a checkpoint's pause, if it opened one. */
const pass = async (checkpoint: SerializeOptions["onNode"]) => {
  const pause = checkpoint?.();
  if (pause) await pause;
};

/** `{ fills: [alias], cornerRadius: alias }` as one list, array entries named by position. */
const flattenAliases = (bound: Raw): Array<{ property: string; id: string }> =>
  Object.entries(bound)
    .flatMap(([field, value]) =>
      Array.isArray(value)
        ? value.map((alias, i) => ({ property: `${field}[${i}]`, alias }))
        : [{ property: field, alias: value }]
    )
    .filter(({ alias }) => alias?.type === "VARIABLE_ALIAS" && typeof alias.id === "string")
    .map(({ property, alias }) => ({ property, id: alias.id }));

const resolveVariable = async ({ property, id }: { property: string; id: string }) => {
  const variable = await lookupVariable(id);
  const collection = variable && (await lookupCollection(variable.variableCollectionId));
  return compact({
    property,
    variableId: id,
    variableName: variable?.name,
    collectionName: collection?.name,
  });
};

/** The modes pinned on the node itself (`explicitVariableModes`): "Theme is Dark here". */
const resolvePinnedModes = (modes: Record<string, string>) =>
  Promise.all(
    Object.entries(modes).map(async ([collectionId, modeId]) => {
      const collection = await lookupCollection(collectionId);
      return compact({
        collectionId,
        collectionName: collection?.name,
        modeId,
        modeName: collection?.modes?.find((mode) => mode.modeId === modeId)?.name,
      });
    })
  );

/** A `*StyleId` as a named reference; "mixed" for figma.mixed, undefined when unset. */
const resolveStyle = async (id: unknown) => {
  if (typeof id === "symbol") return "mixed";
  if (typeof id !== "string" || id === "") return undefined;
  return compact({ id, name: (await lookupStyle(id))?.name });
};

/** What ties a node to the design system: component identity, bound variables and styles. */
const serializeDesign = async (
  node: Raw,
  checkpoint: SerializeOptions["onNode"]
): Promise<Raw | undefined> => {
  const identity =
    node.type === "INSTANCE" ? await instanceIdentity(node) : serializeComponentIdentity(node);
  await pass(checkpoint);
  const aliases = flattenAliases(node.boundVariables ?? {});
  const [variables, modes] = await Promise.all([
    Promise.all(aliases.map(resolveVariable)),
    resolvePinnedModes(node.explicitVariableModes ?? {}),
  ]);
  await pass(checkpoint);
  // Concurrently: a slow library style then costs one round trip per node, not one per field.
  const refs = await Promise.all(
    STYLE_KINDS.map(async (kind) => [kind, await resolveStyle(node[`${kind}StyleId`])] as const)
  );
  const styles = orNothing(compact(Object.fromEntries(refs)));
  return orNothing(
    compact({
      ...identity,
      boundVariables: orNothing(variables),
      variableModes: orNothing(modes),
      // Which component property drives this layer's text, visibility or swapped component.
      propertyReferences: orNothing(compact({ ...node.componentPropertyReferences })),
      styles,
    })
  );
};

export interface SerializeOptions {
  /** How many levels of children to descend; omit to walk the whole tree. */
  maxDepth?: number;
  /** Called CHECKPOINTS_PER_NODE times a node, for progress; a returned promise is awaited. */
  onNode?: () => Promise<void> | undefined | void;
  /**
   * A paged read's character budget. Each finished node adds its own length, so `spent` ends as
   * the subtree's exact JSON length, and the walk throws OverBudget once it passes `limit`.
   */
  budget?: ReadBudget;
}

/**
 * Where a walk can yield: on entry and after each design lookup. Sibling lookups resolve together,
 * so the work after each await is one burst across the whole tree unless it can pause there.
 */
export const CHECKPOINTS_PER_NODE = 4;

/** A node's own fields: everything but its children. */
const serializeOwn = async (
  node: SceneNode | PageNode,
  { onNode, budget }: SerializeOptions
): Promise<SerializedNode> => {
  await pass(onNode);
  budget?.charge();
  const raw = node as unknown as Raw;
  const bounds = ["x", "y", "width", "height"];
  const styles = serializeStyles(raw);
  const design = await serializeDesign(raw, onNode);
  await pass(onNode);
  budget?.charge();
  return compact({
    id: node.id,
    name: node.name,
    type: node.type,
    bounds: bounds.every((key) => key in raw) ? pick(raw, ...bounds) : undefined,
    styles: node.type === "TEXT" ? { ...styles, ...textStyles(raw) } : styles,
    design,
    layout: serializeLayoutIntent(raw),
    reactions: serializeReactions(raw),
    annotations: serializeAnnotations(raw),
    exportSettings: serializeExportSettings(raw),
    renderBounds: serializeRenderBounds(raw),
    ...serializeFigJamNode(raw),
    ...(node.type === "TEXT" ? { characters: node.characters } : {}),
  });
};

/** A node with `children: []` to fill, or `childCount` at the depth limit, and the children. */
const openNode = async (node: SceneNode | PageNode, options: SerializeOptions, depth: number) => {
  const own = await serializeOwn(node, options);
  if (node.type === "TEXT" || !("children" in node)) return { shell: own, children: [] };
  const children = node.children.filter((child) => child.visible !== false);
  if (options.maxDepth !== undefined && depth >= options.maxDepth) {
    return { shell: { ...own, childCount: children.length }, children: [] };
  }
  return { shell: { ...own, children: [] }, children };
};

export const serializeNode = async (
  node: SceneNode | PageNode,
  options: SerializeOptions = {},
  depth = 0
): Promise<SerializedNode> => {
  const { budget } = options;
  const open = async () => {
    const opened = await openNode(node, options, depth);
    // The children's lengths, plus a comma between each, complete the parent's.
    const commas = Math.max(0, opened.children.length - 1);
    budget?.charge(JSON.stringify(opened.shell).length + commas);
    return opened;
  };
  // Its place in the window goes back before the children start, so a parent never blocks its own.
  const { shell, children } = await (budget ? budget.inWindow(open) : open());
  if (!("children" in shell)) return shell;
  return {
    ...shell,
    children: await Promise.all(children.map((child) => serializeNode(child, options, depth + 1))),
  };
};

/** A node without its children, for a paged read that sends them as items of their own. */
export const serializeShell = async (
  node: SceneNode | PageNode,
  { budget: _, ...options }: SerializeOptions = {},
  depth = 0
): Promise<SerializedNode> => (await openNode(node, options, depth)).shell;
