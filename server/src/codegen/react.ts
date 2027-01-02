import { solidFill } from "./css.js";
import { cellDeclarations, gridDeclarations, px, toClasses } from "./grid.js";
import type { SerializedNode } from "./tokens.js";

/** The part of a Code Connect mapping the generator needs. */
export interface CodeConnectRef {
  component: string;
  source: string;
}

export interface CodegenOptions {
  /** Node id → the workspace file it was exported to. */
  assets?: Record<string, string>;
  /** Node id → the workspace component an instance already is. */
  mappings?: Record<string, CodeConnectRef>;
}

function layoutClasses(node: SerializedNode, parent?: SerializedNode): string[] {
  const { styles, layout } = node;
  const { autoLayout, padding, cornerRadius } = styles ?? {};
  const classes: string[] = [];
  if (autoLayout?.direction === "GRID") {
    classes.push("grid", ...toClasses(gridDeclarations(node, parent)));
  } else if (autoLayout) {
    classes.push("flex", autoLayout.direction === "VERTICAL" ? "flex-col" : "flex-row");
    if (autoLayout.gap) classes.push(`gap-[${px(autoLayout.gap)}]`);
  }
  if (padding) {
    const { top, right, bottom, left } = padding;
    if (top === right && right === bottom && bottom === left) classes.push(`p-[${px(top)}]`);
    else {
      classes.push(
        `pt-[${px(top)}]`,
        `pr-[${px(right)}]`,
        `pb-[${px(bottom)}]`,
        `pl-[${px(left)}]`
      );
    }
  }
  if (typeof cornerRadius === "number" && cornerRadius > 0) {
    classes.push(`rounded-[${px(cornerRadius)}]`);
  }
  if (layout?.sizingHorizontal === "FILL") classes.push("w-full");
  if (layout?.sizingVertical === "FILL") classes.push("h-full");
  classes.push(...toClasses(cellDeclarations(node, parent)));
  return classes;
}

const classAttribute = (classes: string[]): string =>
  classes.length > 0 ? ` className="${classes.join(" ")}"` : "";

function attributes(node: SerializedNode, parent?: SerializedNode): string {
  const fill = solidFill(node);
  const property = node.type === "TEXT" ? "color" : "background";
  return (
    classAttribute(layoutClasses(node, parent)) +
    (fill ? ` style={{ ${property}: "${fill}" }}` : "")
  );
}

/** Entities for the braces too, not JSX's `{"{"}`: the HTML output is made from this one. */
const escapeText = (text: string): string =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/{/g, "&#123;")
    .replace(/}/g, "&#125;");

const escapeAttribute = (text: string): string => escapeText(text).replace(/"/g, "&quot;");

/** One line that can't end a JSX comment, or the HTML comment it may become, early. */
const commentText = (text: string): string =>
  text.replace(/\s+/g, " ").trim().replace(/\*\//g, "* /").replace(/-->/g, "-- >");

const annotationComments = ({ annotations = [] }: SerializedNode): string[] =>
  annotations.flatMap(({ label = "", properties = [] }) => {
    const pins = properties.length > 0 ? `[${properties.map(commentText).join(", ")}]` : "";
    const parts = [commentText(label), pins].filter(Boolean);
    return parts.length > 0 ? [`annotation: ${parts.join(" ")}`] : [];
  });

/**
 * One node as an element, with its hints as comments above it, strongest first: Code Connect, the
 * component's description, annotations, then the text style.
 */
function render(
  node: SerializedNode,
  pad: string,
  options: CodegenOptions,
  parent?: SerializedNode
): string[] {
  const { id, type, name, design, children = [] } = node;
  const mapped = type === "INSTANCE" ? options.mappings?.[id] : undefined;
  const cell = classAttribute(toClasses(cellDeclarations(node, parent)));
  // The component may take no classes, so a wrapper holds its place in a grid.
  const wrapped = mapped && cell && !options.assets?.[id];
  const own = wrapped ? `${pad}  ` : pad;
  const lines = (comments: string[], ...elements: string[]) => [
    ...comments.map((comment) => `${pad}{/* ${comment} */}`),
    ...(wrapped ? [`${pad}<div${cell}>`, ...elements, `${pad}</div>`] : elements),
  ];
  const annotations = annotationComments(node);
  const file = options.assets?.[id];
  if (file) {
    const image = `<img src="${escapeAttribute(file)}" alt="${escapeAttribute(name)}" data-figma-node="${id}"${cell} />`;
    return lines(annotations, pad + image);
  }

  let comments = annotations;
  let tag = "div";
  let attrs = attributes(node, parent);
  const main = type === "INSTANCE" ? design?.mainComponent : undefined;
  if (mapped || main?.name) {
    // An unmapped instance stays a placeholder that says so; its content is still emitted.
    const label = main?.setName ? `${main.setName} (${main.name})` : main?.name;
    comments = [
      mapped
        ? `Code Connect: ${commentText(`${mapped.component} — ${mapped.source}`)}`
        : `Figma component: ${commentText(label!)} — map with Code Connect`,
      ...(main?.description?.trim()
        ? [`component description: ${commentText(main.description)}`]
        : []),
      ...annotations,
    ];
    if (mapped) [tag, attrs] = [mapped.component, ""];
    attrs += ` data-figma-node="${id}"`;
  } else if (type === "TEXT") {
    const style = design?.styles?.text;
    if (style && style !== "mixed" && style.name) {
      comments = [...annotations, `text style: ${commentText(style.name)}`];
    }
    const characters = typeof node.characters === "string" ? escapeText(node.characters) : "";
    return lines(comments, `${pad}<span${attrs}>${characters}</span>`);
  }
  if (children.length === 0) return lines(comments, `${own}<${tag}${attrs} />`);
  const inner = children.flatMap((child) => render(child, `${own}  `, options, node));
  return lines(comments, `${own}<${tag}${attrs}>`, ...inner, `${own}</${tag}>`);
}

/** React and Tailwind reference code: for the agent to adapt, not to ship. */
export const toReact = (node: SerializedNode, options: CodegenOptions = {}): string =>
  render(node, "", options).join("\n");
