/**
 * The node types that exist only in FigJam. Connector endpoints are the point: without them a
 * board reads as unrelated shapes. Sections need nothing here, being plain containers.
 */
import { compact, num, str } from "./util";

type Raw = Record<string, any>;

const textOf = (node: Raw): string | undefined => str(node.text?.characters);

/** The attached node's id, or null when the endpoint floats free. */
const endpointId = (endpoint: Raw | undefined): string | null =>
  str(endpoint?.endpointNodeId) ?? null;

/** A FigJam node's own fields, or undefined when it is no FigJam type. */
export const serializeFigJamNode = (node: Raw): Raw | undefined => {
  switch (node.type) {
    case "STICKY":
      return compact({
        text: textOf(node),
        authorName: node.authorVisible === true ? str(node.authorName) : undefined,
      });
    case "CONNECTOR":
      return compact({
        connector: {
          from: endpointId(node.connectorStart),
          to: endpointId(node.connectorEnd),
          lineType: str(node.connectorLineType),
        },
        text: textOf(node),
      });
    case "SHAPE_WITH_TEXT":
      return compact({ text: textOf(node), shapeType: str(node.shapeType) });
    case "CODE_BLOCK":
      return compact({ text: str(node.code), codeLanguage: str(node.codeLanguage) });
    case "TABLE": {
      const rows = num(node.numRows) ?? 0;
      const columns = num(node.numColumns) ?? 0;
      if (!node.cellAt || rows === 0 || columns === 0) return {};
      const range = (length: number) => Array.from({ length }, (_, i) => i);
      const cell = (row: number, column: number) => textOf(node.cellAt(row, column)) ?? "";
      return { table: range(rows).map((row) => range(columns).map((col) => cell(row, col))) };
    }
    default:
      return undefined;
  }
};
