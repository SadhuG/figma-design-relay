import type { SerializedCell, SerializedGrid } from "./grid.js";

/** A node as the plugin serializes it: the parts the server reads, spelled out here. */
export interface SerializedNode {
  id: string;
  name: string;
  type: string;
  /** In place of `children`, on a container cut at the serializer's depth limit. */
  childCount?: number;
  styles?: {
    fills?:
      | Array<{
          type?: string;
          color?: string;
          unsupported?: boolean;
          boundVariables?: Record<string, string>;
        }>
      | "mixed";
    autoLayout?: { direction?: string; gap?: number; grid?: SerializedGrid };
    padding?: { top: number; right: number; bottom: number; left: number };
    cornerRadius?: number | string;
  };
  layout?: {
    sizingHorizontal?: string;
    sizingVertical?: string;
    positioning?: string;
    grid?: SerializedCell;
  };
  /** From the corner of the layer around it. */
  bounds?: { x: number; y: number };
  characters?: unknown;
  design?: {
    boundVariables?: Array<{
      property: string;
      variableId: string;
      variableName?: string;
      collectionName?: string;
    }>;
    styles?: Record<string, { id: string; name?: string } | "mixed">;
    mainComponent?: {
      id: string;
      key?: string;
      name?: string;
      setId?: string;
      setName?: string;
      remote?: boolean;
      /** The variant's description, else its set's. */
      description?: string;
    };
  };
  annotations?: Array<{ label?: string; properties?: string[] }>;
  children?: SerializedNode[];
  [key: string]: unknown;
}

/** The node and everything under it, in document order. */
export function* walkNodes(node: SerializedNode): Generator<SerializedNode> {
  yield node;
  for (const child of node.children ?? []) yield* walkNodes(child);
}

/** A layer or token name as a CSS or file name: lower-case words joined by hyphens. */
export const slugOf = (name: string): string =>
  name
    .trim()
    .toLowerCase()
    .replace(/[\s/_]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-");

export interface TokenUse {
  /** Its id when the name never resolved. */
  name: string;
  kind: "variable" | "style";
  /** The first property it was seen on, e.g. `fills[0]` or `text`. */
  property: string;
  collection?: string;
  /** Ids of every node using it, in document order. */
  usedBy: string[];
  resolved?: false;
}

/** The tokens a tree uses, once each, by first use. A variable and a style may share a name. */
export function collectTokens(root: SerializedNode): TokenUse[] {
  const tokens = new Map<string, TokenUse>();
  for (const { id: nodeId, design } of walkNodes(root)) {
    const add = (
      kind: TokenUse["kind"],
      property: string,
      id: string,
      name?: string,
      collection?: string
    ) => {
      const key = `${kind}:${name ?? id}`;
      const token: TokenUse = tokens.get(key) ?? {
        name: name ?? id,
        kind,
        property,
        ...(collection && { collection }),
        usedBy: [],
        ...(name === undefined && { resolved: false }),
      };
      tokens.set(key, token);
      if (!token.usedBy.includes(nodeId)) token.usedBy.push(nodeId);
    };
    for (const bound of design?.boundVariables ?? []) {
      add("variable", bound.property, bound.variableId, bound.variableName, bound.collectionName);
    }
    for (const [property, style] of Object.entries(design?.styles ?? {})) {
      if (style !== "mixed") add("style", property, style.id, style.name);
    }
  }
  return [...tokens.values()];
}
