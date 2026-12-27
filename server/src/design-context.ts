import {
  countCollapsedContainers,
  exportAssets,
  findExportableNodes,
  type AssetRecord,
} from "./assets.js";
import { buildCodeConnectIndex, mappingsForTree } from "./code-connect/index.js";
import { answeringScope } from "./code-connect/file-key.js";
import type { Mapping } from "./code-connect/parse.js";
import { generateCode, type CodeFormat } from "./codegen/index.js";
import { collectTokens, walkNodes, type SerializedNode, type TokenUse } from "./codegen/tokens.js";
import {
  appendNotice,
  errorResult,
  imageBlock,
  noticeCollector,
  textBlock,
  type ContentBlock,
  type ToolResult,
} from "./content.js";
import { isPagedReply, type PagedItem } from "./fields.js";
import { isOverSourceLimit } from "./image-math.js";
import type { ImageRunner } from "./image-runner.js";
import { readImageSize } from "./image-size.js";
import type { Node } from "./node.js";
import { followUpBlocker, type FileSender } from "./same-file.js";
import { fitImage, type ShrinkImage } from "./screenshot-result.js";
import { compact, errorText } from "./types.js";
import type { BridgeResponse } from "./types.js";

const MAX_CONTEXT_CHARS = 200_000;

/** One part of a paged read. An edit that ran meanwhile leaves no cursor: read again later. */
export interface DesignContextPart {
  nodes: PagedItem[];
  cursor?: string;
  editRunning?: boolean;
}

const EDIT_RUNNING_LINE =
  "An edit was running in Figma while this part was read, so no cursor follows and these layers may not match the rest of the design. Wait for the edit to finish (get_job shows a running job), then call get_design_context again without a cursor to read from the start.";

interface DesignRead {
  tree?: SerializedNode;
  part?: DesignContextPart;
  root: { id: string; name: string; type: string };
  selected: number;
}

/**
 * What the plugin's reply describes. A part's items sit under one unnamed node, so the token,
 * asset and mapping walks see them all; a paged reply of one whole root is an unpaged one.
 */
function readDesignContext(data: unknown): DesignRead {
  if (!isPagedReply(data)) {
    const context = (data as { context?: SerializedNode[] } | undefined)?.context;
    const tree = context?.[0];
    const { id = "", name = "", type = "" } = tree ?? {};
    return { tree, root: { id, name, type }, selected: context?.length ?? 0 };
  }
  const { nodes, cursor, rootId } = data;
  const top = nodes.find((item) => item.parentId === null)?.node;
  const root = { id: top?.id ?? rootId, name: top?.name ?? rootId, type: top?.type ?? "" };
  const read: DesignRead = { root, selected: (data as { rootCount?: number }).rootCount ?? 1 };
  if (nodes.length === 0) return read;
  const children = nodes.map((item) => item.node as SerializedNode);
  if (nodes.length === 1 && nodes[0].parentId === null && !nodes[0].split && !cursor) {
    return { ...read, tree: children[0] };
  }
  return {
    ...read,
    tree: { id: "", name: "", type: "PAGED_PART", children },
    part: { nodes, cursor, editRunning: data.editRunning },
  };
}

export interface DesignContextInput {
  tree: SerializedNode;
  format: CodeFormat;
  assets: AssetRecord[];
  /** A PNG, as base64. */
  screenshot?: string;
  /** Caveats, first in the text. */
  notes?: string[];
  assetDir?: string;
  /** Design node id → the Code Connect mapping that implements it. */
  mappings?: Record<string, Mapping>;
  part?: DesignContextPart;
}

const tokenRow = (token: TokenUse): string =>
  `- \`${token.name}\` (${token.kind}, ${token.property}) — used by ${token.usedBy.length} node(s)`;

/** The caveats about the tree itself: what its depth or its libraries hid. */
function treeNotes({ tree, assetDir, mappings = {} }: DesignContextInput): string[] {
  const notes: string[] = [];
  const collapsed = assetDir ? countCollapsedContainers(tree) : 0;
  if (collapsed > 0) {
    notes.push(
      `${collapsed} ${collapsed === 1 ? "container was" : "containers were"} collapsed at depth; icons inside were not exported. Raise depth if the asset list looks short.`
    );
  }
  // A library component has another id here than in the file its mapping names, so it never
  // matches; unsaid, that reads as "no component exists, generate one".
  const library = [...walkNodes(tree)].filter(
    (node) => node.type === "INSTANCE" && node.design?.mainComponent?.remote && !mappings[node.id]
  ).length;
  if (library > 0) {
    notes.push(
      `${library === 1 ? "1 instance comes" : `${library} instances come`} from a library. Code Connect mappings to library components cannot be matched from this file, so a mapping may exist even though none is shown — check the library's *.figma.tsx files or get_code_connect_map before generating one.`
    );
  }
  return notes;
}

/** The design-context reply: reference code, tokens, asset paths, and the screenshot. */
export function composeDesignContext(input: DesignContextInput): ContentBlock[] {
  const { tree, format, assets, mappings = {}, part } = input;
  const sections: string[] = [];
  const notes = [...(input.notes ?? []), ...treeNotes(input)];
  if (notes.length > 0) sections.push(notes.join("\n"));

  const mapped = Object.entries(mappings);
  if (mapped.length > 0) {
    const names = new Map([...walkNodes(tree)].map((node) => [node.id, node.name]));
    const rows = mapped.map(
      ([id, { component, importPath, source }]) =>
        `- \`${id}\` ${names.get(id) ?? ""} → \`${component}\` from \`${importPath ?? "(import not found)"}\` — mapping in \`${source}\``
    );
    sections.push(
      `## Code Connect mappings\n\nThese nodes are already implemented by components in this workspace. Use those components — do not generate equivalents. Each mapping file shows how the Figma properties map to props.\n\n${rows.join("\n")}`
    );
  }

  const files = Object.fromEntries(assets.map(({ nodeId, file }) => [nodeId, file]));
  const code = (node: SerializedNode) =>
    `\`\`\`\n${generateCode(node, format, { assets: files, mappings })}\n\`\`\``;
  let head = `## Reference code (${format})\n\nAdapt this to the target project's stack — it is a reference, not final code.`;
  let blocks = [code(tree)];
  if (part) {
    head +=
      "\n\nThis is one part of a design too large for one reply, cut on whole layers. Each block is a whole layer subtree, except a split one, whose children follow as blocks of their own.";
    blocks = part.nodes.map(({ node, parentId, index, split }) => {
      const where = parentId === null ? "the root" : `child ${index} of ${parentId}`;
      const note = split ? "; split: its children follow as blocks of their own" : "";
      return `### ${node.name} (${node.id}) — ${where}${note}\n\n${code(node as SerializedNode)}`;
    });
  }
  const codeAt = sections.push([head, ...blocks].join("\n\n")) - 1;

  const tokens = collectTokens(tree);
  const resolved = tokens.filter((token) => token.resolved !== false).map(tokenRow);
  const unresolved = tokens.filter((token) => token.resolved === false).map(tokenRow);
  if (resolved.length > 0) {
    sections.push(
      `## Design tokens\n\nMap these to the project's token system. Values bound to a token are emitted as \`var(--token)\`; a raw value in the code means nothing was bound.\n\n${resolved.join("\n")}`
    );
  }
  if (unresolved.length > 0) {
    sections.push(
      `## Unresolved references\n\nThese are bound to a variable or style whose name could not be fetched — usually a library that is unreachable or not enabled for this file. The code falls back to the raw value for them; treat that value as a token whose name is unknown, not as an unbound literal.\n\n${unresolved.join("\n")}`
    );
  }
  if (assets.length > 0) {
    const rows = assets.map(
      ({ file, nodeName, nodeId }) => `- \`${file}\` — ${nodeName} (${nodeId})`
    );
    sections.push(
      `## Exported assets\n\nThese files are the real vector data. Reference them; do not hand-write \`<svg>\` markup, and do not substitute a same-named icon from the project unless the glyph clearly matches.\n\n${rows.join("\n")}`
    );
  }

  let text = sections.join("\n\n");
  if (part && text.length > MAX_CONTEXT_CHARS) {
    // Drop whole blocks from the end, never part of one, and name them so each can be read.
    const cutLine = (kept: number) =>
      `Cut from this part: ${part.nodes
        .slice(kept)
        .map(({ node }) => `${node.name} (${node.id})`)
        .join(", ")}; read them with get_design_context nodeId <id>`;
    let kept = blocks.length;
    let length = text.length + 2;
    do {
      kept--;
      length -= blocks[kept].length + 2;
    } while (kept > 0 && length + cutLine(kept).length > MAX_CONTEXT_CHARS);
    sections[codeAt] = [head, ...blocks.slice(0, kept), cutLine(kept)].join("\n\n");
    text = sections.join("\n\n");
  }
  if (text.length > MAX_CONTEXT_CHARS) {
    text = `${text.slice(0, MAX_CONTEXT_CHARS)}\n\n[truncated at ${MAX_CONTEXT_CHARS} characters — request a smaller node or a lower depth]`;
  }
  // After the cut, so a shortened part still says how to go on.
  if (part?.cursor) text += `\n\nMore: call get_design_context again with cursor ${part.cursor}`;
  else if (part?.editRunning) text += `\n\n${EDIT_RUNNING_LINE}`;

  const image = input.screenshot && imageBlock(input.screenshot, "PNG");
  return image ? [textBlock(text), image] : [textBlock(text)];
}

export interface DesignContextDeps {
  node: Node;
  runner: Pick<ImageRunner, "reserve">;
  shrinkImage: ShrinkImage;
}

/** The root's screenshot within the per-image limit; every failure is only a note. */
async function rootScreenshot(
  id: string,
  sender: FileSender,
  { runner, shrinkImage }: DesignContextDeps,
  notes: string[]
): Promise<string | undefined> {
  let slot;
  try {
    // The export waits in relay memory for the image helper, so it takes a place first.
    slot = runner.reserve();
  } catch {
    notes.push(
      `Screenshot left out: the relay is busy with other images. Call get_screenshot for ${id} in a moment.`
    );
    return undefined;
  }
  try {
    const params = { format: "PNG", scale: 2, clip: true, fit: "single" };
    const shot: Partial<BridgeResponse> = await sender
      .sendWithParams("get_screenshot", [id], params)
      .catch((err) => ({ error: errorText(err) }));
    const base64 = (shot.data as { exports?: Array<{ base64: string }> } | undefined)?.exports?.[0]
      ?.base64;
    if (base64 === undefined) {
      notes.push(`Screenshot unavailable: ${shot.error ?? "the export returned nothing"}.`);
      return undefined;
    }
    // An older plugin ignores `fit`, and a current one's single retry can still overshoot.
    const bytes = new Uint8Array(Buffer.from(base64, "base64"));
    const size = readImageSize(bytes);
    const fitted = await fitImage({ ...size, bytes, format: "PNG" }, shrinkImage);
    if (!fitted) {
      notes.push(
        size && isOverSourceLimit(size.width, size.height)
          ? `Screenshot left out: too large to shrink (${size.width}×${size.height} px, over the relay's 40 million pixel limit for decoding). Call save_screenshots for ${id} at a smaller scale, or screenshot a child frame.`
          : `Screenshot left out: it is over the per-image limit (1.5 MB and 2,000 px on a side) and could not be shrunk. Call get_screenshot or save_screenshots for ${id} to see it.`
      );
      return undefined;
    }
    if (!fitted.shrunk) return base64;
    notes.push(
      `The screenshot was shrunk to ${fitted.width}×${fitted.height} to fit the per-image limit.`
    );
    return Buffer.from(fitted.bytes).toString("base64");
  } finally {
    slot.release();
  }
}

/** The mappings behind the tree's nodes. What could not be read is said, never passed over. */
async function findMappings(
  tree: SerializedNode,
  response: BridgeResponse,
  fileKey: string | undefined,
  notes: string[]
): Promise<Record<string, Mapping>> {
  try {
    const index = await buildCodeConnectIndex(process.cwd());
    const scope = answeringScope(response, fileKey, index);
    if (scope.isName) {
      notes.push(
        `Code Connect mappings were not looked up: ${JSON.stringify(fileKey)} is this file's name, and the relay knows the file only by a session key. Pass the key from the file's URL as fileKey to match mappings.`
      );
    }
    if (index.errors.length > 0) {
      notes.push(
        `Some Code Connect mappings could not be read, so a component below may be mapped without saying so:\n${index.errors.join("\n")}`
      );
    }
    return scope.isName ? {} : mappingsForTree(tree, index, scope.key);
  } catch (err) {
    notes.push(`Code Connect mappings unavailable: ${errorText(err)}.`);
    return {};
  }
}

/** The get_design_context tool. Only a failed tree read is an error; the rest are notes. */
export async function getDesignContext(
  input: {
    nodeId?: string;
    depth?: number;
    format?: CodeFormat;
    assetDir?: string;
    cursor?: string;
    fileKey?: string;
  },
  deps: DesignContextDeps
): Promise<ToolResult> {
  const { nodeId, depth, format = "react", assetDir, cursor, fileKey } = input;
  const { node } = deps;
  const lookup = noticeCollector();
  const response = lookup.note(
    await node.sendWithParams(
      "get_design_context",
      nodeId ? [nodeId] : undefined,
      compact({ pageable: true, depth: depth || undefined, cursor }),
      fileKey
    )
  );
  if (response.error) return errorResult(response.error);
  const { tree, part, root, selected } = readDesignContext(response.data);
  if (!tree) {
    const text = "Nothing to describe — select a node in Figma, or pass nodeId.";
    return { content: appendNotice([textBlock(text)], lookup.notice), isError: true };
  }

  const notes: string[] = [];
  if (selected > 1) {
    notes.push(
      `${selected} nodes are selected; only ${root.name} (${root.id}) is described. Pass nodeId for the others.`
    );
  }
  let assets: AssetRecord[] = [];
  let screenshot: string | undefined;
  if (followUpBlocker(response)) {
    notes.push(
      !response.fileKey
        ? "Screenshot and assets skipped: the relay did not say which file sent this tree, so a screenshot could have come from a different file. It is probably an older relay (before 0.12.0); restart the older relay to get them."
        : `Screenshot and assets skipped: the relay did not say which plugin session of ${response.fileKey} sent this tree, so a screenshot could have come from a copy that took its key. It is probably an older relay (0.12) or plugin; restart the relay and relaunch the plugin to get them.`
    );
  } else {
    // Exactly the file and plugin session that gave the tree, never another one in its place.
    const pin = { exact: true, session: response.session };
    const sender: FileSender = {
      sendWithParams: async (type, ids, params) =>
        lookup.note(await node.sendWithParams(type, ids, params, response.fileKey, pin)),
    };
    if (assetDir) {
      // A split node's children arrive as items of their own, so only whole items are searched.
      const whole = part ? part.nodes.filter((item) => !item.split) : [{ node: tree }];
      const ids = whole.flatMap((item) => findExportableNodes(item.node as SerializedNode));
      try {
        assets = await exportAssets(sender, ids, assetDir);
      } catch (err) {
        notes.push(`Assets unavailable: ${errorText(err)}.`);
      }
    }
    // get_screenshot refuses pages, and a paged read shows its root once, with the first part.
    if (cursor === undefined && root.type !== "PAGE") {
      screenshot = await rootScreenshot(root.id, sender, deps, notes);
    }
  }
  const mappings = await findMappings(tree, response, fileKey, notes);
  return {
    content: appendNotice(
      composeDesignContext({ tree, format, assets, screenshot, notes, assetDir, mappings, part }),
      lookup.notice
    ),
  };
}
