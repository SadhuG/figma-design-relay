import { appendNotice, textBlock, textResult, type ToolResult } from "../content.js";
import type { Node } from "../node.js";
import { sameFileSender, unconfirmedAnswer } from "../same-file.js";
import { errorText, fileOfError } from "../types.js";
import type { BridgeResponse, ConnectedFile } from "../types.js";
import { answeringScope, codeConnectFilter, type CodeConnectFilter } from "./file-key.js";
import { buildCodeConnectIndex, selectMappings } from "./index.js";
import { findExportedComponents, scoreCandidates } from "./suggest.js";
import { writeMapping } from "./write.js";

type Component = { id: string; name?: string };

const json = (value: unknown): string => JSON.stringify(value, null, 2);

/** Why a fileKey scoped no lookup, and what to pass instead. */
function filterGuidance(
  asked: string | undefined,
  { status, file }: CodeConnectFilter,
  files: readonly ConnectedFile[]
): string {
  const key = JSON.stringify(asked);
  const named = (open: ConnectedFile) => `"${open.fileName}" (fileKey: ${open.fileKey})`;
  const open =
    files.length > 0
      ? `Connected files: ${files.map(named).join(", ")}.`
      : "No files are connected.";
  if (status === "no-match") {
    return `No file matches ${key}, so no mappings were looked up: it is not a key the workspace's mappings use, a connected file's key or name, or a Figma file key. ${open} Pass a key from list_files, the key from the file's URL, or leave fileKey out to list every mapping.`;
  }
  if (status === "unknown-session") {
    return `${key} looks like a key the relay made (a session, relay- or -w key), but no open file has that key or name and the relay has no record of it closing: it may be a session that has closed, or a file that is not open. No mappings were looked up. Pass the key from the file's URL (the part after /design/), or check list_files for the file's current key. ${open}`;
  }
  return file
    ? `${key} reaches ${named(file)}, which the relay knows only by a session key, not a Figma file key, so no mappings were looked up. Pass the key from the file's URL (the part after /design/, from Share → Copy link) to scope the lookup, or leave fileKey out to list every mapping. ${open}`
    : `${key} is the relay's key (a session, relay- or -w key) for a file that is no longer connected, and such a key is not a Figma file key, so no mappings were looked up. Pass the key from the file's URL (the part after /design/, from Share → Copy link), or leave fileKey out to list every mapping. ${open}`;
}

export async function getCodeConnectMap(
  { nodeIds, fileKey }: { nodeIds?: string[]; fileKey?: string },
  listing: () => Promise<{ files: ConnectedFile[]; departedKeys?: string[] }>
): Promise<ToolResult> {
  const index = await buildCodeConnectIndex(process.cwd());
  const scanned = { filesScanned: index.filesScanned, errors: index.errors };
  const ids = nodeIds?.length ? nodeIds : undefined;
  let filter: CodeConnectFilter = {};
  if (ids || fileKey !== undefined) {
    // With no connection list, the filter can still match the mappings or a key's shape.
    const { files, departedKeys } = await listing().catch(
      (): Awaited<ReturnType<typeof listing>> => ({ files: [] })
    );
    filter = codeConnectFilter(fileKey, files, index, new Set(departedKeys));
    const { status, file } = filter;
    if (status) {
      // The envelope callers parse, empty, with the guidance as a second block.
      const reached = file && { file: { fileKey: file.fileKey, fileName: file.fileName } };
      const envelope = {
        mappings: [],
        ...(ids && { unmapped: [] }),
        filter: { status, ...reached, requested: fileKey },
        ...scanned,
      };
      const guidance = textBlock(filterGuidance(fileKey, filter, files));
      return { content: [textBlock(json(envelope)), guidance] };
    }
  }
  const { key } = filter;
  const result = ids
    ? selectMappings(index, ids, key)
    : { mappings: index.mappings.filter((mapping) => !key || mapping.fileKey === key) };
  return textResult(json({ ...result, ...scanned }));
}

export async function getCodeConnectSuggestions(
  { nodeIds, fileKey }: { nodeIds: string[]; fileKey?: string },
  node: Node
): Promise<ToolResult> {
  const root = process.cwd();
  const [index, exported] = await Promise.all([
    buildCodeConnectIndex(root),
    findExportedComponents(root),
  ]);
  const sender = sameFileSender(node.sendWithParams.bind(node), fileKey);
  // Decided by the first request, answer or error: the later ones reach the file by its key, so
  // deciding again could turn a rejected name into a lookup by node id alone.
  let scope: ReturnType<typeof answeringScope> | undefined;
  const suggestions: Array<Record<string, unknown>> = [];
  let answered = 0;
  for (const nodeId of nodeIds) {
    try {
      const response = await sender.sendWithParams("get_context_for_code_connect", [nodeId]);
      scope ??= answeringScope(response, fileKey, index);
      if (response.error) throw new Error(response.error);
      const { id: target, name = "" } = response.data as Component;
      const mappedTo = scope.isName ? undefined : index.lookup(target, scope.key);
      suggestions.push({
        nodeId,
        target,
        name,
        ...(mappedTo ? { mappedTo } : { candidates: scoreCandidates(name, exported) }),
      });
      answered += 1;
    } catch (err) {
      scope ??= answeringScope(fileOfError(err), fileKey, index);
      suggestions.push({ nodeId, error: errorText(err) });
    }
  }
  const report = { suggestions, exportsScanned: exported.length, errors: index.errors };
  const content = appendNotice([textBlock(json(report))], sender.notice);
  return answered === 0 ? { content, isError: true } : { content };
}

export async function addCodeConnectMap(
  input: {
    nodeId: string;
    component: string;
    importPath: string;
    file: string;
    props?: string[];
    figmaFileKey?: string;
    fileKey?: string;
  },
  node: Node
): Promise<ToolResult> {
  const { nodeId, component, importPath, file, props = [], figmaFileKey, fileKey } = input;
  // The answer (the set, for a variant) becomes a workspace file, so a supplied key is exact.
  const response: BridgeResponse = await node.sendWithParams(
    "get_context_for_code_connect",
    [nodeId],
    undefined,
    fileKey,
    fileKey ? { exact: true } : {}
  );
  if (response.error) throw new Error(response.error);
  const unconfirmed = unconfirmedAnswer(fileKey, response);
  if (unconfirmed) throw new Error(`${unconfirmed} Nothing was written.`);
  const root = process.cwd();
  const key =
    figmaFileKey ?? answeringScope(response, fileKey, await buildCodeConnectIndex(root)).key;
  if (!key) {
    throw new Error(
      "The mapping URL needs the Figma file key, and the plugin cannot read it (Figma only exposes it to private plugins). " +
        "Pass figmaFileKey — the part after /design/ in the file's URL (Share → Copy link)."
    );
  }
  const { id, name = "" } = response.data as Component;
  const slug = encodeURIComponent(name.replace(/\s+/g, "-"));
  const url = `https://www.figma.com/design/${key}/${slug}?node-id=${id.replace(":", "-")}`;
  const written = await writeMapping(root, { component, importPath, url, props, file });
  const note = "Local file only — commit it to share the mapping.";
  const block = textBlock(JSON.stringify({ ...written, nodeId: id, url, note }));
  return { content: appendNotice([block], response.notice) };
}
