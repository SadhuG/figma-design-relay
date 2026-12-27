import { mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { slugOf, walkNodes, type SerializedNode } from "./codegen/tokens.js";
import type { FileSender } from "./same-file.js";
import { resolveWorkspacePath } from "./workspace-path.js";

export interface AssetRecord {
  nodeId: string;
  nodeName: string;
  /** Path relative to the MCP server's working directory. */
  file: string;
  format: "SVG" | "PNG";
  bytes: number;
}

const VECTORS = new Set("VECTOR BOOLEAN_OPERATION STAR POLYGON LINE".split(" "));
/** One icon when all inside is vector-ish; in a design system an icon is an INSTANCE. */
const CONTAINERS = new Set("GROUP FRAME INSTANCE COMPONENT".split(" "));
/** Shapes that may sit beside an icon's vectors, but never make one alone. */
const SHAPES = new Set(["RECTANGLE", "ELLIPSE"]);

const isVectorish = ({ type, children = [] }: SerializedNode): boolean =>
  VECTORS.has(type) ||
  SHAPES.has(type) ||
  (CONTAINERS.has(type) && children.length > 0 && children.every(isVectorish));

const holdsVector = ({ type, children = [] }: SerializedNode): boolean =>
  VECTORS.has(type) || (CONTAINERS.has(type) && children.some(holdsVector));

const isIcon = (node: SerializedNode): boolean =>
  CONTAINERS.has(node.type) && isVectorish(node) && holdsVector(node);

/** Image fills count on a leaf only: a container's would bake its text into the export. */
const isImageLeaf = ({ styles, children = [] }: SerializedNode): boolean =>
  children.length === 0 &&
  Array.isArray(styles?.fills) &&
  styles.fills.some(({ type }) => type === "IMAGE");

/** The nodes worth exporting as files, in document order; nothing inside one is listed too. */
export const findExportableNodes = (node: SerializedNode): string[] =>
  VECTORS.has(node.type) || isImageLeaf(node) || isIcon(node)
    ? [node.id]
    : (node.children ?? []).flatMap(findExportableNodes);

/** How many containers the serializer cut at its depth limit, whose icons nobody saw. */
export const countCollapsedContainers = (root: SerializedNode): number =>
  [...walkNodes(root)].filter(({ children, childCount = 0 }) => !children && childCount > 0).length;

/** The id's separators are mapped, not dropped: 1:234 and 12:34 must not share a file. */
function fileStem(name: string, nodeId: string): string {
  const base = slugOf(name);
  const id = nodeId
    .replace(/:/g, "-")
    .replace(/;/g, "_")
    .replace(/[^a-z0-9_-]/gi, "");
  return base ? `${base}-${id}` : id;
}

/** Export nodes as SVG files into a folder that must resolve inside the working directory. */
export async function exportAssets(
  sender: FileSender,
  nodeIds: string[],
  outputDir: string
): Promise<AssetRecord[]> {
  if (nodeIds.length === 0) return [];
  const root = await realpath(process.cwd());
  const target = await resolveWorkspacePath(root, outputDir, "assetDir");
  await mkdir(target, { recursive: true });
  const folder = await realpath(target);
  await resolveWorkspacePath(root, folder, "assetDir");

  const params = { format: "SVG", clip: true };
  const { error, data } = await sender.sendWithParams("get_screenshot", nodeIds, params);
  if (error) throw new Error(error);
  const { exports } = (data ?? {}) as { exports?: Array<Record<string, string>> };
  if (!Array.isArray(exports)) return [];
  const records: AssetRecord[] = [];
  for (const { nodeId, nodeName, base64 } of exports) {
    const bytes = Buffer.from(base64, "base64");
    const file = path.join(folder, `${fileStem(nodeName, nodeId)}.svg`);
    await writeFile(await resolveWorkspacePath(root, file, "asset file"), bytes);
    const relative = path.relative(root, file).split(path.sep).join("/");
    records.push({ nodeId, nodeName, file: relative, format: "SVG", bytes: bytes.length });
  }
  return records;
}
