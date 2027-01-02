import { cellDeclarations, gridDeclarations, px } from "./grid.js";
import { slugOf, walkNodes, type SerializedNode } from "./tokens.js";

export const cssVarName = (tokenName: string): string => `--${slugOf(tokenName)}`;

/** Fills CSS has nothing for; the one beside them still shows. */
const NO_CSS = new Set(["PATTERN", "VIDEO", "SHADER"]);

/**
 * The first fill CSS can draw, when it is a solid one: its bound token when it has one, never the
 * value behind it.
 */
export function solidFill({ styles, design }: SerializedNode): string | undefined {
  const fills = styles?.fills;
  // Mixed text fills come as the word "mixed".
  if (!Array.isArray(fills)) return undefined;
  const fill = fills.find(({ type = "", unsupported }) => !unsupported && !NO_CSS.has(type));
  if (fill?.type !== "SOLID") return undefined;
  const id = fill.boundVariables?.color;
  const bound = id
    ? design?.boundVariables?.find(({ variableId }) => variableId === id)
    : undefined;
  return bound?.variableName ? `var(${cssVarName(bound.variableName)})` : fill.color;
}

function declarations(node: SerializedNode, parent?: SerializedNode): string[] {
  const { autoLayout, padding, cornerRadius } = node.styles ?? {};
  const out: string[] = [];
  const fill = solidFill(node);
  if (fill) out.push(`${node.type === "TEXT" ? "color" : "background"}: ${fill};`);
  const say = (all: [string, string][]) =>
    out.push(...all.map(([property, value]) => `${property}: ${value};`));
  if (autoLayout?.direction === "GRID") {
    out.push("display: grid;");
    say(gridDeclarations(autoLayout.grid));
  } else if (autoLayout) {
    const direction = autoLayout.direction === "VERTICAL" ? "column" : "row";
    out.push("display: flex;", `flex-direction: ${direction};`);
    if (autoLayout.gap) out.push(`gap: ${px(autoLayout.gap)};`);
  }
  if (padding) {
    const { top, right, bottom, left } = padding;
    out.push(`padding: ${[top, right, bottom, left].map(px).join(" ")};`);
  }
  if (typeof cornerRadius === "number" && cornerRadius > 0) {
    out.push(`border-radius: ${px(cornerRadius)};`);
  }
  say(cellDeclarations(node, parent));
  return out;
}

/** One CSS rule per node that has anything to say. */
export function toCss(root: SerializedNode): string {
  const rules = new Map<string, string>();
  const parents = new Map<SerializedNode, SerializedNode>();
  for (const node of walkNodes(root)) {
    for (const child of node.children ?? []) parents.set(child, node);
    const body = declarations(node, parents.get(node));
    if (body.length === 0) continue;
    let selector = slugOf(node.name) || "node";
    while (rules.has(selector)) selector += `-${node.id.replace(/[^a-z0-9]/gi, "")}`;
    rules.set(selector, `.${selector} {\n  ${body.join("\n  ")}\n}`);
  }
  return [...rules.values()].join("\n\n");
}
