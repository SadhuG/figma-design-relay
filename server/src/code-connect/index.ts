import { readFile } from "node:fs/promises";
import path from "node:path";
import { walkNodes, type SerializedNode } from "../codegen/tokens.js";
import { errorText } from "../types.js";
import { discoverCodeConnectFiles } from "./discover.js";
import { parseCodeConnect, type Mapping } from "./parse.js";

export interface CodeConnectIndex {
  mappings: Mapping[];
  errors: string[];
  filesScanned: number;
  /** The node's mapping in that file; without a key, only one no other file's mapping rivals. */
  lookup: (nodeId: string, fileKey?: string) => Mapping | undefined;
}

/** Read every mapping in the workspace, on every call: an agent may have just written one. */
export async function buildCodeConnectIndex(root: string): Promise<CodeConnectIndex> {
  const files = await discoverCodeConnectFiles(root);
  const mappings: Mapping[] = [];
  const errors: string[] = [];
  for (const file of files) {
    try {
      const parsed = parseCodeConnect(await readFile(path.join(root, file), "utf8"), file);
      mappings.push(...parsed.mappings);
      errors.push(...parsed.errors);
    } catch (err) {
      errors.push(`${file} — could not be read: ${errorText(err)}`);
    }
  }
  const lookup = (nodeId: string, fileKey?: string): Mapping | undefined => {
    const found = mappings.filter((mapping) => mapping.nodeId === nodeId);
    if (fileKey) return found.find((mapping) => mapping.fileKey === fileKey);
    return found.length === 1 ? found[0] : undefined;
  };
  return { mappings, errors, filesScanned: files.length, lookup };
}

/**
 * Design node id → mapping, for the mapped nodes. Mappings target components, so an instance is
 * looked up through its main component's set, then the component itself.
 */
export function mappingsForTree(
  tree: SerializedNode,
  { lookup }: Pick<CodeConnectIndex, "lookup">,
  fileKey?: string
): Record<string, Mapping> {
  const found: Record<string, Mapping> = {};
  for (const { id, type, design } of walkNodes(tree)) {
    const main = design?.mainComponent;
    const targets =
      type === "INSTANCE" ? [main?.setId, main?.id] : /^COMPONENT(_SET)?$/.test(type) ? [id] : [];
    for (const target of targets) {
      const mapping = target && !found[id] ? lookup(target, fileKey) : undefined;
      if (mapping) found[id] = mapping;
    }
  }
  return found;
}

export interface MappingSelection {
  mappings: Mapping[];
  unmapped: string[];
  /** Ids mapped in several files with no key to pick one: not unmapped, so not to be re-created. */
  ambiguous?: Record<string, Mapping[]>;
}

export function selectMappings(
  index: Pick<CodeConnectIndex, "mappings" | "lookup">,
  nodeIds: string[],
  fileKey?: string
): MappingSelection {
  const selection: MappingSelection = { mappings: [], unmapped: [] };
  for (const id of nodeIds) {
    const mapping = index.lookup(id, fileKey);
    const rivals = fileKey ? [] : index.mappings.filter(({ nodeId }) => nodeId === id);
    if (mapping) selection.mappings.push(mapping);
    else if (rivals.length > 1) (selection.ambiguous ??= {})[id] = rivals;
    else selection.unmapped.push(id);
  }
  return selection;
}
