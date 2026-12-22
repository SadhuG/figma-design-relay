/**
 * Where a text edit lands. A FigJam STICKY or SHAPE_WITH_TEXT keeps its label in a `.text`
 * sublayer, which has no alignment, auto-resize or bounds of its own.
 */
import { fail } from "./util";

export type TextTarget =
  | { kind: "text"; node: TextNode; text: TextNode }
  | { kind: "sublayer"; node: StickyNode | ShapeWithTextNode; text: TextSublayerNode };

export async function getTextTargetById(
  id: string,
  toolName: string,
  getNodeByIdAsync: (id: string) => Promise<BaseNode | null>
): Promise<TextTarget> {
  const node = await getNodeByIdAsync(id);
  if (node?.type === "TEXT") return { kind: "text", node, text: node };
  if (node?.type === "STICKY" || node?.type === "SHAPE_WITH_TEXT") {
    return { kind: "sublayer", node, text: node.text };
  }
  return fail(
    node
      ? `${toolName} supports TEXT, STICKY and SHAPE_WITH_TEXT nodes (got ${node.type}: ${id}). Pick the text layer itself; get_node lists a frame's children.`
      : `Node ${id} not found in this file. Check the id with get_document or get_selection.`
  );
}

/** Refuses set_text_properties options the target cannot take, before any of them is written. */
export function assertTextPropertiesSupported(
  { kind, node }: TextTarget,
  params: Record<string, unknown>
): void {
  if (kind === "text") return;
  const given = (key: string) => params[key] !== undefined;
  const refused = ["textAlignHorizontal", "textAlignVertical", "textAutoResize"].filter(given);
  if (refused.length > 0) {
    fail(
      `${refused.join(", ")} only apply to TEXT nodes; a ${node.type}'s text has no alignment or auto-resize setting. Remove ${refused.length > 1 ? "them" : "it"} and retry.`
    );
  }
  if (["width", "height"].some(given) && !("resize" in node)) {
    fail(`A ${node.type} does not support resizing (${node.id}). Remove width/height and retry.`);
  }
}
