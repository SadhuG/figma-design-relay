import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { z } from "zod";
import type { Node } from "./node.js";
import { canonicalParamsHash, RELAY_PARAMS_HASH } from "./jobs.js";
import {
  createFrameInput,
  createImageInput,
  createImageShape,
  createSvgInput,
  processImageInput,
  createPageInput,
  importHtmlLayersInput,
  createShapeShape,
  createTextShape,
  createShapeInput,
  createShapeWithTextInput,
  createShapeWithTextShape,
  createSectionShape,
  createTextInput,
  setNodePropertiesShape,
  setGradientFillInput,
  setSolidFillInput,
  setSolidFillShape,
  setTextContentShape,
  setEffectsShape,
  setEffectsInput,
  setStrokePropertiesInput,
  setAutoLayoutInput,
  setSelectionInput,
  scrollAndZoomIntoViewInput,
  groupNodesInput,
  ungroupNodeInput,
  setTextPropertiesShape,
  setTextPropertiesInput,
  createSectionInput,
  createStickyShape,
  createStickyInput,
  createConnectorShape,
  createConnectorInput,
  fitToContentInput,
  distributeInput,
  alignToGridInput,
  placeBelowInput,
  placeRightOfInput,
  duplicateWithOffsetInput,
  setNodeConstraintsShape,
  setNodeConstraintsInput,
  applyPaintStyleShape,
  applyPaintStyleInput,
  MAX_VARIABLE_BATCH,
  updateVariableCollectionShape,
  createVariablesInput,
  updateVariablesInput,
  deleteVariablesShape,
  bindVariablesShape,
  setVariableModeShape,
  createPaintStyleShape,
  createTextStyleShape,
  createEffectStyleShape,
  updateStyleShape,
  applyStyleShape,
  addComponentPropertyInput,
  editComponentPropertyShape,
  deleteComponentPropertyInput,
  createInstanceInput,
  setInstancePropertiesShape,
  createVariantMatrixInput,
  setFlowStartingPointsInput,
  setLayoutSizingShape,
  clearPaintsShape,
  setImageFillShape,
  toolInputSchemas,
  describeIssue,
} from "./schema.js";
import {
  fileOfError,
  LOOPBACK_HOST,
  NO_STORED_JOB_CODE,
  pinMismatch,
  RUN_SCRIPT_FONTS,
} from "./types.js";
import type {
  BridgeResponse,
  ConnectedFile,
  FileIdentity,
  ListedFile,
  SendOptions,
} from "./types.js";
import { Follower } from "./follower.js";
import { searchAcrossFiles } from "./search/index.js";
import {
  appendNotice,
  imageBlock,
  noticeCollector,
  textBlock,
  type ContentBlock,
  type ToolResult,
} from "./content.js";
import { generateCode, type CodeFormat } from "./codegen/index.js";
import { collectTokens, type SerializedNode, type TokenUse } from "./codegen/tokens.js";
import {
  countCollapsedContainers,
  exportAssets,
  findExportableNodes,
  type AssetRecord,
} from "./assets.js";
import {
  buildCodeConnectIndex,
  type CodeConnectIndex,
  mappingsForFile,
  mappingsForTree,
  answeringCodeConnectKey,
  answeringCodeConnectScope,
  codeConnectFilter,
  type CodeConnectFilter,
  selectMappings,
} from "./code-connect/index.js";
import type { Mapping } from "./code-connect/parse.js";
import { findExportedComponents, scoreCandidates } from "./code-connect/suggest.js";
import { writeMapping } from "./code-connect/write.js";
import { layoutDiagram } from "./mermaid/layout.js";
import { parseMermaid } from "./mermaid/parse.js";
import { fetchImageBytes } from "./image-fetch.js";
import {
  ImageCache,
  resolveImageSource,
  type ImageResize,
  type ResolvedImageSource,
} from "./image-cache.js";
import { isInsideWorkspace, resolveWorkspacePath } from "./workspace-path.js";
import { loadSvgSource } from "./svg.js";
import {
  buildProcessOp,
  checkProcessResult,
  isInfoOnly,
  loadImageHeader,
  loadImageSource,
  toTransformOp,
} from "./image-source.js";
import { imageRunner, type ImageRunner } from "./image-runner.js";
import { oversizeRefusal, prepareImage } from "./image-prepare.js";
import {
  htmlDepthRefusal,
  htmlLayerDepth,
  imageDataUrlChars,
  layersDataRefusal,
  layersFileRefusal,
  MAX_HTML_LAYER_DEPTH,
  MAX_LAYERS_DATA_BYTES,
  MAX_LAYERS_FILE_BYTES,
  resolveHtmlImages,
  type HtmlImageReport,
} from "./html-images.js";
import { buildRelayReport } from "./html-report.js";
import {
  IMAGE_BYTES_BUDGET,
  fitImage,
  screenshotResult,
  type ScreenshotData,
} from "./screenshot-result.js";
import { readImageSize } from "./image-size.js";
import { isOverSourceLimit } from "./image-math.js";
import {
  isPagedReply,
  noMatchHint,
  pickFields,
  pickPagedFields,
  type PagedItem,
} from "./fields.js";
import { VERSION } from "./version.js";
import {
  hasImageTable,
  supportsFeature,
  unsupportedRefusal,
  versionSummary,
  type RelayTarget,
} from "./versions.js";
import { localErrorKind, recordingServer, recordOutcome, trackedNode } from "./call-record.js";
import type { ErrorKind } from "./history.js";

export const RUN_SCRIPT_DESCRIPTION = `Execute JavaScript in the connected file within this plugin's restricted Plugin API scope: dynamic-page document access (synchronous lookups throw), no network (fetch and figma.createImageAsync are blocked), team libraries only on an Organization or Enterprise plan, no rollback, and a cooperative cancel. Prefer a dedicated tool when one exists.

RULES — violating these is the usual cause of confusing failures:
- \`return\` is your only output channel; console.log is discarded. Return the ids of every node you create or mutate.
- Top-level \`await\`/\`return\` work. No async IIFE; never call figma.closePlugin().
- Lookups are async: \`await figma.getNodeByIdAsync(id)\`, \`instance.getMainComponentAsync()\`, \`figma.getStyleByIdAsync(id)\`, \`figma.variables.getVariableByIdAsync(id)\`, and \`await page.loadAsync()\` before reading another page.
- Colors are 0-1, not 0-255. \`fills\`/\`strokes\` are read-only arrays: clone, modify, reassign.
- FONTS: before editing text, collect every font the script needs, dedupe by \`family|style\`, and load fonts once, before any edit: \`await Promise.all(fonts.map((f) => figma.loadFontAsync(f)))\`. Or pass the \`fonts\` parameter (list_fonts shows styles). Skipping this throws "Cannot write to node with unloaded font".
- SPEED: do not await inside a loop over many nodes. Batch the lookups first (\`await Promise.all(ids.map((id) => figma.getNodeByIdAsync(id)))\`), then edit synchronously.
- IMAGES: use create_image.
- Switch pages with \`await figma.setCurrentPageAsync(page)\` (the sync \`currentPage\` setter throws); it PERSISTS across calls and moves the viewport. Switch back, or read with \`await page.loadAsync()\`.
- \`await\` every promise; unawaited ones fail silently.
- NOT ATOMIC: a script that throws halfway leaves its earlier changes. Inspect and clean up before retrying; never blindly re-run.
- Work incrementally: validate several small scripts.
- Set a \`requestKey\` (per file: pass fileKey too), fresh per script, on scripts that create layers: a re-send never runs twice while the relay keeps the job. After a timeout, call get_job with both first. A forgotten key (30 minutes after its job, sooner in a busy file, or a leader change) runs again: make sure the first run ended, then inspect.

RESULT: \`{ ok: true, value }\`, or \`{ ok: true, truncated: true, valuePreview }\` past 200000 characters. Nodes collapse to \`{ id, name, type }\`. It carries \`changes\`: created and removed ids, never \`changed\` (always empty); get_job explains the rest.

JOBS: after about 170 s the relay answers \`running\` with a jobId and the script still runs in Figma. Call get_job; do not re-run. \`queued\` is the same: call get_job. relay.progress(done, total?, note?) (5 a second at most) keeps a long script alive; without progress it fails at 15 minutes. \`stalled\` means no progress for 2 minutes, not stuck. To be cancellable (cancel_job, relay.cancelled()) pause about 20 ms between batches (\`await new Promise(r => setTimeout(r, 20))\`), not per node, then call figma; throttled in a background tab. Without pauses the script runs to the end: wait with get_job. A Figma await or Promise.resolve() lets no cancel in; a 0 ms timer receives it but starves the sandbox. A script declaring its own \`figma\` cannot be cancelled; the guard is cooperative, not security.

HELPERS: \`use: [names]\` runs saved helpers (script_helpers) first; their returned keys become variables.

LIMITS: 100000 characters of source; results capped at depth 12 and 500 items per array. Runs in design files, FigJam and Slides, whose APIs differ (createPage only in design files, createSticky only in FigJam): check figma.editorType.`;

export type ExportFormat = "PNG" | "SVG" | "JPG" | "PDF";

export { RUN_SCRIPT_FONTS };

export interface ScreenshotSender {
  /**
   * `fileKey` is optional because most callers pre-bind it into the wrapper, the
   * way save_screenshots does; exportAssets forwards it per call instead.
   */
  sendWithParams(
    requestType: string,
    nodeIds?: string[],
    params?: Record<string, unknown>,
    fileKey?: string
  ): Promise<BridgeResponse>;
}

/**
 * Why a plugin answer cannot be written into a workspace file (`add_code_connect_map`);
 * undefined when it can. The answer must name the file and plugin session that gave it (an
 * older relay omits them), and, when the caller gave a fileKey, say it reached exactly that
 * file (`matchedBy: "key"`, the same key): an older leader ignores `exact` and may answer from
 * the only open file or a name match.
 * @param fileKey - The key the caller passed, if any.
 * @param answer - The plugin's answer, as the relay labelled it.
 */
export const unconfirmedAnswer = (
  fileKey: string | undefined,
  answer: Pick<BridgeResponse, "fileKey" | "session" | "matchedBy">
): string | undefined => {
  const blocker = followUpBlocker(answer);
  if (blocker) {
    return !answer.fileKey
      ? "The relay did not say which file answered, so the mapping could pair another file's component with this key. It is probably an older relay (before 0.12.0): restart it, then call the tool again."
      : `The relay did not say which plugin session of ${answer.fileKey} answered, so the mapping could come from a copy that took its key. It is probably an older relay (0.12) or plugin: restart the relay and relaunch the plugin, then call the tool again.`;
  }
  if (fileKey === undefined) return undefined;
  if (answer.matchedBy === "name") {
    return `fileKey ${JSON.stringify(fileKey)} matched a file by its name, not exactly, so it is not a Figma file key and the answer may not be the file you meant. Pass the exact fileKey from list_files, and figmaFileKey (the part after /design/ in the file's URL) when it shows a relay-… key.`;
  }
  // The bridge routes a key by its trimmed text and answers with that key.
  if (answer.matchedBy !== "key" || answer.fileKey !== fileKey.trim()) {
    return `fileKey ${JSON.stringify(fileKey)} was not confirmed as the file that answered: the relay reported ${JSON.stringify(answer.fileKey)}${answer.matchedBy ? `, found by ${answer.matchedBy}` : ", without saying how it found it"}. It is probably an older relay that ignores exact routing: restart it, check list_files, then call the tool again.`;
  }
  return undefined;
};

/** Options for a follow-up request: exactly the answering key and its plugin session. */
export const exactTo = (session: string): SendOptions => ({ exact: true, session });

/**
 * Why a tool's follow-up requests cannot be sent, given what its first answer (or error) said
 * about the file it reached; undefined when they can. A follow-up needs both the answering
 * key and its plugin session: with the key alone, it could reach a replacement session (a copy
 * that took the key since). A relay before 0.12.0 names no file; 0.12 names no session.
 */
export const followUpBlocker = (first: {
  fileKey?: string;
  session?: string;
}): string | undefined => {
  if (!first.fileKey) {
    return "the relay did not say which file answered the first request, so this one was not sent rather than risk reaching a different file. It is probably an older relay (before 0.12.0): restart it, then call the tool again.";
  }
  if (first.session === undefined) {
    return `the relay did not say which plugin session of ${first.fileKey} answered the first request, so this one was not sent: it could reach a copy of the file that took the key since. It is probably an older relay (0.12) or an older plugin: restart the relay and relaunch the plugin, then call the tool again.`;
  }
  return undefined;
};

/**
 * A sender for a tool that makes several requests to one file (save_screenshots, the Code
 * Connect suggestions loop). Only the first request may use the forgiving file lookup. Its
 * answer, or its error, names the file it reached, and every later request goes exactly to that
 * file and plugin session (`exactTo`), so the bridge refuses them rather than ask another file
 * if that one disconnects or a copy takes its key. When the first request leaves the file or
 * its session unknown (it failed before reaching one, or an older relay or plugin answered
 * without naming them; see `followUpBlocker`), the rest are not sent at all: each throws a
 * "Not sent" error saying why, rather than be looked up again. Keeps the first notice.
 * @param send - Sends one request to the bridge, or through a follower.
 * @param fileKey - The key the caller passed, if any.
 * @param firstExact - The caller asked for exact routing (an exact RPC): the first request is
 * exact too, so a missing key is refused rather than forgiven onto another file.
 * @param firstSession - The caller pinned the call to a plugin session (`/rpc/pinned`): every
 * request, the first included, is held to `fileKey` and that session.
 */
export function sameFileSender(
  send: (
    requestType: string,
    nodeIds?: string[],
    params?: Record<string, unknown>,
    fileKey?: string,
    options?: SendOptions
  ) => Promise<BridgeResponse>,
  fileKey?: string,
  firstExact = false,
  firstSession?: string
): ScreenshotSender & { readonly notice: string | undefined } {
  let pinned = fileKey;
  let pinnedSession = "";
  let state: "first" | "pinned" | "unknown" = "first";
  // Pinned from the start (a request on /rpc/pinned): every request, the first included, goes
  // exactly to that key and session, and every answer is checked against them.
  if (firstSession !== undefined && fileKey !== undefined) {
    pinnedSession = firstSession;
    state = "pinned";
  }
  let unknownBecause = "";
  let notice: string | undefined;
  /** Pins the file the first request reached, or stops the rest when it is not fully named. */
  const pinOrStop = (first: { fileKey?: string; session?: string }): void => {
    const blocker = followUpBlocker(first);
    if (blocker) {
      state = "unknown";
      unknownBecause = blocker;
      return;
    }
    pinned = first.fileKey;
    pinnedSession = first.session!;
    state = "pinned";
  };
  return {
    sendWithParams: async (requestType, nodeIds, params) => {
      if (state === "unknown") throw new Error(`Not sent: ${unknownBecause}`);
      const first = state === "first";
      let resp: BridgeResponse;
      try {
        resp = await send(
          requestType,
          nodeIds,
          params,
          pinned,
          // The first is exact only when the caller asked; every later one is pinned to the
          // answering key and session.
          first ? (firstExact ? { exact: true } : {}) : exactTo(pinnedSession)
        );
      } catch (err) {
        if (first) {
          const file = fileOfError(err);
          if (file) {
            pinOrStop(file);
          } else {
            state = "unknown";
            const reason = err instanceof Error ? err.message : String(err);
            unknownBecause = `the first request failed before reaching a file (${reason}), so this one was not sent rather than risk reaching a different file. Fix that, then call the tool again.`;
          }
        }
        throw err;
      }
      if (first) {
        pinOrStop(resp);
      } else {
        // The pin is checked on the answer too: a leader that ignored it may have answered
        // from a copy that took the key. Such an answer is never handed on.
        const mismatch = pinMismatch(resp, pinned!, pinnedSession);
        if (mismatch) throw new Error(mismatch);
      }
      notice ??= resp.notice;
      return resp;
    },
    get notice() {
      return notice;
    },
  };
}

interface ScreenshotExport {
  nodeId: string;
  nodeName: string;
  format: ExportFormat;
  base64: string;
  width: number;
  height: number;
}

interface SaveScreenshotItemInput {
  nodeId: string;
  outputPath: string;
  overwrite?: boolean;
  format?: ExportFormat;
  scale?: number;
  clip?: boolean;
}

interface SaveScreenshotItemResult {
  index: number;
  nodeId: string;
  nodeName?: string;
  outputPath: string;
  format?: ExportFormat;
  width?: number;
  height?: number;
  bytesWritten?: number;
  success: boolean;
  error?: string;
}

const MAX_CONTEXT_CHARS = 200_000;

/** A part of a paged get_design_context read, as composeDesignContext renders it. */
export interface DesignContextPart {
  nodes: PagedItem[];
  /** The next part's cursor; absent on the last part. */
  cursor?: string;
  /** An edit ran in Figma as the part was read: no cursor, so the agent reads again later. */
  editRunning?: boolean;
}

/** Closes a part read while an edit ran, in place of the "More:" line. */
const EDIT_RUNNING_LINE =
  "An edit was running in Figma while this part was read, so no cursor follows and these layers may not match the rest of the design. Wait for the edit to finish (get_job shows a running job), then call get_design_context again without a cursor to read from the start.";

/**
 * What the plugin's get_design_context reply describes. Unpaged, the first root's tree. Paged,
 * the part's items under one unnamed node, so the token, asset and mapping walks see them all;
 * a paged reply holding one whole root and no cursor is the unpaged reply in another shape.
 */
export function readDesignContext(data: unknown): {
  tree?: SerializedNode;
  part?: DesignContextPart;
  root: { id: string; name: string; type: string };
  selected: number;
} {
  if (isPagedReply(data)) {
    const selected = (data as { rootCount?: number }).rootCount ?? 1;
    const top = data.nodes.find((item) => item.parentId === null)?.node;
    const root = {
      id: top?.id ?? data.rootId,
      name: top?.name ?? data.rootId,
      type: top?.type ?? "",
    };
    const [only] = data.nodes;
    if (data.nodes.length === 1 && only.parentId === null && !only.split && !data.cursor) {
      return { tree: only.node as SerializedNode, root, selected };
    }
    if (data.nodes.length === 0) return { root, selected };
    const tree = {
      id: "",
      name: "",
      type: "PAGED_PART",
      children: data.nodes.map((item) => item.node as SerializedNode),
    } as SerializedNode;
    const part: DesignContextPart = { nodes: data.nodes, cursor: data.cursor };
    if (data.editRunning) part.editRunning = true;
    return { tree, part, root, selected };
  }
  const context = (data as { context?: SerializedNode[] } | undefined)?.context;
  const tree = context?.[0];
  return {
    tree,
    root: { id: tree?.id ?? "", name: tree?.name ?? "", type: tree?.type ?? "" },
    selected: context?.length ?? 0,
  };
}

export interface DesignContextInput {
  tree: SerializedNode;
  format: CodeFormat;
  assets: AssetRecord[];
  screenshot?: { base64: string; format: ExportFormat };
  /** Caveats the agent must see first: partial selection, missing screenshot. */
  notes?: string[];
  /** Set when the caller asked for assets, so a depth-limited tree can say what it may have missed. */
  assetDir?: string;
  /** Design node id → the Code Connect mapping that implements it. */
  mappings?: Record<string, Mapping>;
  /** A paged read's part: code is built per item, and a cursor closes the text with "More:". */
  part?: DesignContextPart;
}

/** Counts instances of library components that no mapping covers. */
const countUnmappedLibraryInstances = (
  tree: SerializedNode,
  mappings: Record<string, unknown>
): number => {
  let count = 0;
  const visit = (node: SerializedNode): void => {
    if (node.type === "INSTANCE" && node.design?.mainComponent?.remote && !mappings[node.id]) {
      count++;
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
  return count;
};

/** Node id → name for every node in the tree. */
const nodeNames = (tree: SerializedNode): Record<string, string> => {
  const names: Record<string, string> = {};
  const visit = (node: SerializedNode): void => {
    names[node.id] = node.name;
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
  return names;
};

/**
 * Fits a paged part's text under MAX_CONTEXT_CHARS by dropping whole code blocks from the end,
 * never slicing one, and naming the dropped layers so the agent can read each by id.
 * @param sections - The text's sections; the code section is rewritten in place.
 * @param code - Where the code section is, its heading text and its blocks, one per item.
 * @param items - The part's items, in the blocks' order.
 * @returns The joined text: under the cap, unless the other sections alone are over it.
 */
function dropTrailingBlocks(
  sections: string[],
  code: { at: number; head: string; blocks: string[] },
  items: readonly PagedItem[]
): string {
  const cutLine = (kept: number): string => {
    const cut = items.slice(kept).map((item) => `${item.node.name} (${item.node.id})`);
    return `Cut from this part: ${cut.join(", ")}; read them with get_design_context nodeId <id>`;
  };
  const render = (kept: number): string => {
    sections[code.at] = [code.head, ...code.blocks.slice(0, kept), cutLine(kept)].join("\n\n");
    return sections.join("\n\n");
  };
  // Lengths are summed rather than re-joined for each count: everything but the kept blocks and
  // the cut line is fixed.
  const fixed = render(0).length - cutLine(0).length;
  let kept = code.blocks.length - 1;
  let blocksChars = code.blocks.slice(0, kept).reduce((sum, block) => sum + block.length + 2, 0);
  while (kept > 0 && fixed + blocksChars + cutLine(kept).length > MAX_CONTEXT_CHARS) {
    kept--;
    blocksChars -= code.blocks[kept].length + 2;
  }
  return render(kept);
}

const tokenRow = (token: TokenUse): string =>
  `- \`${token.name}\` (${token.kind}, ${token.property}) — used by ${token.usedBy.length} node(s)`;

/**
 * Assembles the design-context response: reference code, the tokens the design
 * uses, the exported asset paths, and the screenshot.
 * @param input - The serialized tree plus everything gathered around it.
 * @returns MCP content blocks, text first.
 */
export function composeDesignContext(input: DesignContextInput): ContentBlock[] {
  const all = collectTokens(input.tree);
  const tokens = all.filter((token) => token.resolved !== false);
  const unresolved = all.filter((token) => token.resolved === false);
  const sections: string[] = [];

  // Caveats come first, unadorned, so they are the first thing the agent reads.
  const notes = [...(input.notes ?? [])];
  if (input.assetDir) {
    const collapsed = countCollapsedContainers(input.tree);
    if (collapsed > 0) {
      const plural = collapsed === 1 ? "container was" : "containers were";
      notes.push(
        `${collapsed} ${plural} collapsed at depth; icons inside were not exported. Raise depth if the asset list looks short.`
      );
    }
  }
  // A library component's id here differs from its id in the library file the
  // mapping's URL names, so these instances can never match — say so, or the
  // placeholder reads as "no component exists, generate one".
  const library = countUnmappedLibraryInstances(input.tree, input.mappings ?? {});
  if (library > 0) {
    const subject =
      library === 1
        ? "1 instance comes from a library"
        : `${library} instances come from a library`;
    notes.push(
      `${subject}. Code Connect mappings to library components cannot be matched from this file, so a mapping may exist even though none is shown — check the library's *.figma.tsx files or get_code_connect_map before generating one.`
    );
  }
  if (notes.length > 0) sections.push(notes.join("\n"));

  // Ahead of the code, because it changes what the agent should write.
  const mapped = Object.entries(input.mappings ?? {});
  if (mapped.length > 0) {
    const names = nodeNames(input.tree);
    const rows = mapped
      .map(
        ([id, mapping]) =>
          `- \`${id}\` ${names[id] ?? ""} → \`${mapping.component}\` from \`${mapping.importPath ?? "(import not found)"}\` — mapping in \`${mapping.source}\``
      )
      .join("\n");
    sections.push(
      `## Code Connect mappings\n\nThese nodes are already implemented by components in this workspace. Use those components — do not generate equivalents. Each mapping file shows how the Figma properties map to props.\n\n${rows}`
    );
  }

  // Exported nodes render as file references, so the code never redraws an icon.
  const assetsById = Object.fromEntries(input.assets.map((asset) => [asset.nodeId, asset.file]));
  const codeOptions = { assets: assetsById, mappings: input.mappings };
  const intro = `## Reference code (${input.format})\n\nAdapt this to the target project's stack — it is a reference, not final code.`;
  // A part's code is one block per item, kept apart so the guard below can drop whole blocks.
  let partCode: { at: number; head: string; blocks: string[] } | undefined;
  if (input.part) {
    const blocks = input.part.nodes.map((item) => {
      const where = item.parentId === null ? "the root" : `child ${item.index} of ${item.parentId}`;
      const split = item.split ? "; split: its children follow as blocks of their own" : "";
      return `### ${item.node.name} (${item.node.id}) — ${where}${split}\n\n\`\`\`\n${generateCode(item.node as SerializedNode, input.format, codeOptions)}\n\`\`\``;
    });
    const head = `${intro}\n\nThis is one part of a design too large for one reply, cut on whole layers. Each block is a whole layer subtree, except a split one, whose children follow as blocks of their own.`;
    partCode = { at: sections.length, head, blocks };
    sections.push([head, ...blocks].join("\n\n"));
  } else {
    sections.push(
      `${intro}\n\n\`\`\`\n${generateCode(input.tree, input.format, codeOptions)}\n\`\`\``
    );
  }

  if (tokens.length > 0) {
    sections.push(
      `## Design tokens\n\nMap these to the project's token system. Values bound to a token are emitted as \`var(--token)\`; a raw value in the code means nothing was bound.\n\n${tokens.map(tokenRow).join("\n")}`
    );
  }

  // A reference whose name never resolved is not a token the agent can map,
  // and the code fell back to the raw value for it — so it must not sit in the
  // list that promises "a raw value means nothing was bound".
  if (unresolved.length > 0) {
    sections.push(
      `## Unresolved references\n\nThese are bound to a variable or style whose name could not be fetched — usually a library that is unreachable or not enabled for this file. The code falls back to the raw value for them; treat that value as a token whose name is unknown, not as an unbound literal.\n\n${unresolved.map(tokenRow).join("\n")}`
    );
  }

  if (input.assets.length > 0) {
    const rows = input.assets
      .map((asset) => `- \`${asset.file}\` — ${asset.nodeName} (${asset.nodeId})`)
      .join("\n");
    sections.push(
      `## Exported assets\n\nThese files are the real vector data. Reference them; do not hand-write \`<svg>\` markup, and do not substitute a same-named icon from the project unless the glyph clearly matches.\n\n${rows}`
    );
  }

  let text = sections.join("\n\n");
  // A part is never cut mid-block (R8): drop whole trailing code blocks and name them instead.
  if (text.length > MAX_CONTEXT_CHARS && partCode && input.part) {
    text = dropTrailingBlocks(sections, partCode, input.part.nodes);
  }
  if (text.length > MAX_CONTEXT_CHARS) {
    text = `${text.slice(0, MAX_CONTEXT_CHARS)}\n\n[truncated at ${MAX_CONTEXT_CHARS} characters — request a smaller node or a lower depth]`;
  }
  // After the guard, so a cut part still says how to go on.
  if (input.part?.cursor) {
    text += `\n\nMore: call get_design_context again with cursor ${input.part.cursor}`;
  } else if (input.part?.editRunning) {
    text += `\n\n${EDIT_RUNNING_LINE}`;
  }

  const blocks: ContentBlock[] = [textBlock(text)];
  if (input.screenshot) {
    const image = imageBlock(input.screenshot.base64, input.screenshot.format);
    if (image) blocks.push(image);
  }
  return blocks;
}

/**
 * Registers all Figma Design Relay tools on the given MCP server.
 * @param server - The MCP server instance.
 * @param node - The node coordinator for leader/follower routing.
 * @param port - The port used for follower-to-leader HTTP calls.
 * @param deps - Test seams: the image helper runner (process_image, create_image and
 *   import_html_layers) and the web image fetch import_html_layers uses.
 */
export function registerTools(
  server: McpServer,
  node: Node,
  port: number,
  deps: {
    imageRunner?: Pick<ImageRunner, "run" | "reserve">;
    fetchImage?: (url: string) => Promise<Uint8Array>;
    /** Test seam: the connected files and the leader's version, in place of the real lookup. */
    listFiles?: () => Promise<{ files: ConnectedFile[]; serverVersion?: string }>;
  } = {}
): void {
  // Every tool call records one outcome in the leader's history (call-record.ts).
  server = recordingServer(server, node);
  node = trackedNode(node);
  const runner = deps.imageRunner ?? imageRunner;
  const fetchImage = deps.fetchImage ?? fetchImageBytes;
  /** One re-encode in the image helper, in the same format, longer side at most `maxSidePx`. */
  const shrinkImage = (bytes: Uint8Array, format: "PNG" | "JPG", maxSidePx: number) =>
    runner.run<{ bytes: Uint8Array; width: number; height: number }>(new Uint8Array(bytes), {
      kind: "transform",
      maxSidePx,
      format: format === "JPG" ? "jpeg" : "png",
    });
  // The leader knows its files; a follower asks the leader.
  // Plugins connect to the leader, so its version is the relay server's version.
  /** The connected files; with `withSessions`, the internal listing with plugin sessions. */
  const connectedFiles = async (
    withSessions = false
  ): Promise<{ files: ListedFile[]; serverVersion?: string }> => {
    if (deps.listFiles) return deps.listFiles();
    const local = node.listConnectedFiles(withSessions);
    if (local) return { files: local, serverVersion: VERSION };
    return new Follower(`http://${LOOPBACK_HOST}:${port}`).listFiles({ sessions: withSessions });
  };
  // The file a guarded call (targetNodeId, use, an image-table import, a hash placement) will
  // reach, and the leader's version: what decides which newer parameters it keeps. Stricter
  // than the bridge's forgiving lookup: a supplied fileKey must be a connected file's exact key
  // (a name or a typo is never rewritten to another file), and an omitted one binds only when
  // exactly one file is connected.
  const resolveTarget = async (fileKey: string | undefined): Promise<RelayTarget> => {
    try {
      const { files, serverVersion } = await connectedFiles();
      const file =
        fileKey !== undefined
          ? files.find((f) => f.fileKey === fileKey.trim())
          : files.length === 1
            ? files[0]
            : undefined;
      return {
        ...(file ? { file } : {}),
        files,
        ...(fileKey !== undefined ? { requested: fileKey } : {}),
        leaderVersion: serverVersion,
      };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  };
  // A checked call goes to the checked file's own key: the supplied key itself, or the one
  // file's key when none was given. The leader's bridge checks the socket again just before
  // sending (socketRefusal), and a follower's call goes on the 0.15 route (GUARDED_RPC_PATH).
  const boundKey = (target: RelayTarget, fileKey: string | undefined) =>
    target.file?.fileKey ?? fileKey;
  const refusal = (text: string): ToolResult => ({
    content: [{ type: "text", text }],
    isError: true,
  });
  /**
   * A keyed retry's stored answer, looked up before a guarded call is refused for its target: the
   * file may have closed since the first run finished, and the relay still has that result.
   * Nothing is ever sent to Figma (an older leader has no such route and refuses it).
   */
  const storedAnswer = async (
    requestType: string,
    params: Record<string, unknown>,
    fileKey: string | undefined
  ): Promise<BridgeResponse | undefined> => {
    if (params.requestKey === undefined || fileKey === undefined) return undefined;
    const stored = await node
      .sendWithParams(requestType, undefined, params, fileKey, { exact: true, storedOnly: true })
      .catch(() => undefined);
    return stored?.code === NO_STORED_JOB_CODE ? undefined : stored;
  };

  server.tool(
    "list_files",
    "List all currently connected Figma files. Returns fileKey, fileName and editorType (figma, figjam or slides) for each — which tools work depends on the editor, so check it before picking one. Also pluginVersion and build (stable, or dev:<slot>:<port>), with the relay server version, any version mismatch warning and a line for each file whose key lasts only this session (`durable: false`) in a second text block. Use the fileKey to target a specific file in other tools. A key lasts across restarts, but a renamed file, or a duplicate whose name differs from the name stored with its id, gets a new one at its next plugin launch, so call list_files again when a saved key stops working. One limit: Figma gives plugins no file id that survives a copy, so a copy whose name is still the one stored with the copied id can take that key when it connects while no connected plugin holds that key (the original closed, or open with its plugin not running), and list_files then shows the copy under that key. Such a copy keeps the original's name and node ids, so no check here can tell them apart: when editing the wrong file would matter, ask the user which file is open and that no copy of it is, even for a key list_files just returned or an edit sent without a fileKey.",
    async (): Promise<ToolResult> => {
      try {
        const { files, serverVersion } = await connectedFiles();
        const summary = versionSummary(VERSION, serverVersion, files);
        return {
          content: [
            { type: "text", text: JSON.stringify(files) },
            { type: "text", text: summary.join("\n") },
          ],
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : String(err),
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_job",
    "Check, wait for or list the calls the relay tracks as jobs (every run_script, import_html_layers, generate_diagram and search_design_system, whether it answered `running` or `queued` or finished at once). Narrower than a plain read: it reports only jobs this relay tracks. With jobId it returns that job's state (queued, running, stalled, done, failed, cancelled, lost or expired), progress, and the original call's result or error inline once finished; without jobId it lists recent tracked calls, every file's unless fileKey names one (newest first, at most 20, with a total count; generate_diagram appears as render_diagram; each row names its fileKey and fileName, and otherRun: true marks one from another run of the plugin on that key, a relaunch or a copy of the file). With requestKey and fileKey instead of jobId it returns the job that file's call with that requestKey started (state `none` when there is none or it expired: read its message before re-running), also while the file is disconnected. waitMs (up to 60000, a few seconds under the relay's wait limit) waits for a running job to finish; it returns at once for a lost one. A `running` or `queued` answer means: call get_job with this jobId before changing these layers or re-running. queued: the job waits behind another editing call in the same plugin window (queuePosition 1 is next; the answer names it; two windows of one file have separate fileKeys and queues, so their edits can interleave); a quick editing call stuck behind a job is refused after about 170 s with \"Not run ... Nothing was changed\": retry once the job finishes (if it reads lost or failed here, its script may still be running: only Figma shows when it ends). stalled: no progress for 2 minutes, including a job that never reports; not stuck, not a failure, do not re-run. A job with no progress fails at 15 minutes (the relay tries to cancel it); a report in the last 2 minutes extends it, to 60 minutes at most. Such a job may still be editing: before re-running it, make sure it has ended (closing or relaunching the plugin in its window ends it, and any other job there) and that the open file is the original, not a copy, then inspect the file. `lost`: the relay lost track; read its reason. After a disconnect it can come back to running or settle late for 5 minutes, only for a job this relay knows; after a relay restart, lost is final for the relay, but the script may still run. A reason \"Another run of the plugin took this file's key...\" means a restart (then final) or a copy in another window (its run may still finish it within 5 minutes). Before re-running a lost job, make sure its script has ended the same way and that the open file is the original, not a copy, then inspect it (get_node, get_screenshot). expired: a job's record 30 minutes after it finished or was given up, not an ending; its message says whether it had ended. A file keeps 100 finished results, plus up to 20 more while some are unread; past that the read ones go first, oldest first. Such a job keeps its record with resultDropped: true and no result: inspect the file rather than re-running it. Results carry `changes`: created and removed ids (`mayIncludeMoved: true`: not every page was compared from the start, so a created id may be an existing layer moved in from another page and a removed one moved away; check it with get_node before deleting it; `mayBeIncomplete: true`: layers may be missing from the lists, even empty ones, because not every page was compared from the start; inspect any other page the job touched) (`changed` always empty, `counts.changed` null); `changes.truncated` means an id list was cut at 2000 (the result's own `truncated` is a value over 200000 characters); `changes.note` says what was skipped (the result-level `note` says an unguarded script). Pages compared: the start page, any made current during the job (by script, by hand or by \"show nodes\") and the page of an import's parent. Edits by other people may appear as created or removed layers; property changes are never listed. A released job reports `changes: { unreliable: true, note }` with no ids; a job that ran beside one keeps its ids with `unreliable: true`: some may be the other job's, so inspect the file before undoing. An error ends with a `Changes:` line only when something was created or removed, or may have been missed; the full list is here. A \"Plugin disconnected\" error naming a job means call get_job; it has no Changes line. One for a quick edit means the edit may still finish: before retrying, make sure it has ended (closing or relaunching the plugin in its window ends it) and that the open file is the original, not a copy, then look for the edit. The file need not still be connected. When multiple files are connected, specify fileKey to list one file's jobs.",
    toolInputSchemas.get_job.shape,
    async ({ jobId, waitMs, requestKey, fileKey }): Promise<ToolResult> =>
      renderResponse(() =>
        node.sendWithParams(
          "get_job",
          undefined,
          {
            ...(jobId === undefined ? {} : { jobId }),
            ...(waitMs ? { waitMs } : {}),
            ...(requestKey === undefined ? {} : { requestKey }),
          },
          fileKey
        )
      )
  );

  server.tool(
    "cancel_job",
    'Stops a running script at its next call into figma, if it can receive the cancel; narrower than killing the script. Property writes on layers it already holds can continue until then. Only a script that pauses about 20 ms between batches (`await new Promise(r => setTimeout(r, 20))`) and then calls figma receives and obeys it (measured: stops in 0.3-1.3 s; up to a minute or more while the Figma window is hidden). A script without pauses, one that awaits only Figma calls or Promise.resolve(), or one that declares its own `figma` runs to the end. A 0 ms timer receives the cancel but starves the sandbox, so the script does not stop. A queued job is removed and the answer says "Nothing was changed". A cancelled hung script releases the queue after 10 s, but only once the plugin received the cancel: a synchronous loop never does, and an unguarded script is never released. It can still write to layers it holds. Changes made before the cancel remain. One undo removes them only if it made any edits (a script stopped before its first one leaves nothing to undo, and an undo would take back earlier work), nothing else (another window of the file included) edited the file while it ran or since, the script never called figma.commitUndo() and get_job does not report its changes as unreliable; otherwise inspect the file before undoing. It cannot stop import_html_layers, generate_diagram or search_design_system mid-way: it says so and the job finishes. Give it the jobId a `running` answer gave (get_job lists them). A job that already finished is returned unchanged; one the relay gave up on (lost, or failed at a time limit) may still be editing, and the answer says so and whether a cancel was sent. The answer is { jobId, state, message }: a cancel the plugin confirmed reads `running` with cancelRequested: true until the script stops; one not confirmed within 10 s says so, without cancelRequested, and may still take effect; so call get_job afterwards for the final state (cancelled, or done/failed with a note if the script ended on its own, finished or stopped early on relay.cancelled()). fileKey is optional: the relay finds the job\'s file from its jobId, and sends no cancel when fileKey names another file, another run of the plugin that holds the key now, or a name several open files share.',
    toolInputSchemas.cancel_job.shape,
    async ({ jobId, fileKey }): Promise<ToolResult> =>
      renderResponse(() => node.sendWithParams("cancel_job", undefined, { jobId }, fileKey))
  );

  server.tool(
    "get_document",
    "Get the current Figma page's layer tree, in parts once it passes 150,000 characters: such a reply has paged: true, a list of nodes that end on whole layers, and a cursor for the next part. Pass the cursor back unchanged to continue; the last part has none, and a cursor is refused once the document changes (read again from the start). To rebuild the tree, put each item's node at children[index] of the node whose id is parentId; a split node's children come as later items. A page that fits returns the tree as before. With fields and no cursor the page is read whole, never in parts, and filtered; a cursor with fields continues in parts, filtered. When multiple files are connected, specify fileKey.",
    toolInputSchemas.get_document.shape,
    async ({ fileKey, fields, cursor }): Promise<ToolResult> => {
      // Parts only without fields (R11): a filtered read is one whole read, as before paged reads,
      // so it cannot go stale part-way. The plugin pages only when `pageable` is set, which an
      // older leader drops, so an older relay still gets one whole read.
      const params: Record<string, unknown> = fields ? {} : { pageable: true };
      if (cursor !== undefined) params.cursor = cursor;
      return renderResponse(
        () =>
          node.sendWithParams(
            "get_document",
            undefined,
            Object.keys(params).length > 0 ? params : undefined,
            fileKey
          ),
        fields
      );
    }
  );

  server.tool(
    "get_selection",
    "Get the currently selected nodes in Figma. When multiple files are connected, specify fileKey.",
    toolInputSchemas.get_selection.shape,
    async ({ fileKey, fields }): Promise<ToolResult> => {
      return renderResponse(() => node.send("get_selection", undefined, fileKey), fields);
    }
  );

  server.tool(
    "get_layout_tree",
    "Read absolute layout geometry for a scene root; screenshots are separate and non-atomic, and masks and painted visibility are not evaluated. Returns up to maxNodes (default 2000, maximum 10000), with truncated indicating a node or depth limit. When multiple files are connected, specify fileKey.",
    toolInputSchemas.get_layout_tree.shape,
    async ({ rootId, maxNodes, fileKey, fields }): Promise<ToolResult> =>
      renderResponse(
        () => node.sendWithParams("get_layout_tree", [rootId], { maxNodes }, fileKey),
        fields
      )
  );

  server.tool(
    "get_node",
    "Get a specific Figma node by ID. Accepts top-level IDs like '4029:12345' and instance-child IDs like 'I12740:17806;12740:17793'. Never use hyphens. Pass includePrototype: true to add a `prototype` field with the reactions on the node and its descendants, as get_prototype_connections returns them — design files only; plain get_node works in every editor. When multiple files are connected, specify fileKey.",
    toolInputSchemas.get_node.shape,
    async ({ nodeId, fileKey, fields, ...params }): Promise<ToolResult> => {
      return renderResponse(
        () => node.sendWithParams("get_node", [nodeId], params, fileKey),
        fields
      );
    }
  );

  server.tool(
    "get_prototype_connections",
    "Read-only prototype inspection for design files only — refused in FigJam and Slides, which have no prototypes. Lists the interactions on a node and all its descendants, including instance sublayers: each reaction is Figma's own trigger and actions (navigate/swap/overlay/scroll-to/change-to, back, close, URL, set variable/mode, conditional blocks, media), with each destination resolved to its name, screen and page, and variables and modes resolved to names. Conditions are returned as written, never evaluated. Also returns the page's flow starting points. Omit nodeId to scan the current page; maxNodes (default 5000, max 50000) bounds the scan and `truncated` says when it was hit. A destination that cannot be read is marked missing or error rather than failing the scan. When multiple files are connected, specify fileKey.",
    toolInputSchemas.get_prototype_connections.shape,
    async ({ nodeId, fileKey, ...params }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams(
          "get_prototype_connections",
          nodeId ? [nodeId] : undefined,
          params,
          fileKey
        )
      );
    }
  );

  server.tool(
    "trace_prototype_flow",
    "Read-only prototype trace for design files only — refused in FigJam and Slides. Follows screen-to-screen navigation (navigate, swap, overlay) breadth-first from the screen containing nodeId: returns the screens reached, with depth and the node that reached them, and every interaction edge with its source node, trigger, action, enclosing conditional branches and destination screen. Conditions are not evaluated, so every branch is followed; back, close, URL, variable, media and in-screen actions are listed as edges but never followed. Screens reached again are marked as revisits; unresolvable destinations are listed. maxScreens (default 25, max 500) bounds the expansion — the rest are listed in `pending` — and maxNodesPerScreen (default 5000) each screen's scan. Start from a screen or a node inside one, not a page or section. When multiple files are connected, specify fileKey.",
    toolInputSchemas.trace_prototype_flow.shape,
    async ({ nodeId, fileKey, ...params }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("trace_prototype_flow", [nodeId], params, fileKey)
      );
    }
  );

  server.tool(
    "get_styles",
    "Get all local styles in the document. When multiple files are connected, specify fileKey.",
    toolInputSchemas.get_styles.shape,
    async ({ fileKey, fields }): Promise<ToolResult> => {
      return renderResponse(() => node.send("get_styles", undefined, fileKey), fields);
    }
  );

  server.tool(
    "get_metadata",
    "Get metadata about the current Figma document including file name, pages, and current page info. When multiple files are connected, specify fileKey.",
    toolInputSchemas.get_metadata.shape,
    async ({ fileKey }): Promise<ToolResult> => {
      return renderResponse(() => node.send("get_metadata", undefined, fileKey));
    }
  );

  server.tool(
    "get_design_context",
    "Get everything needed to implement a Figma node as code (reference code in the requested format, the design tokens it uses, exported icon and image files, and a screenshot), in parts once its layer data passes 150,000 characters. Prefer this over get_document plus get_screenshot — one call returns the whole picture. Describes the given nodeId, else the current selection, else the current page. A part's text ends with the line More: call get_design_context again with cursor <c>. Pass that cursor to read the next part, which carries code for its own whole layers and no screenshot. A cursor is refused once the document changes; read again from the start. When multiple files are connected, specify fileKey.",
    toolInputSchemas.get_design_context.shape,
    async ({ nodeId, depth, format, assetDir, cursor, fileKey }): Promise<ToolResult> => {
      try {
        const lookup = noticeCollector();
        // `pageable` lets the plugin answer in parts (R11); the agent never sets it.
        const params: Record<string, unknown> = { pageable: true };
        if (depth !== undefined && depth > 0) params.depth = depth;
        if (cursor !== undefined) params.cursor = cursor;

        // The node id rides on the transport-level nodeIds, not inside params:
        // validateRpc strips `nodeId` from params on the follower → leader hop.
        const response = lookup.note(
          await node.sendWithParams(
            "get_design_context",
            nodeId ? [nodeId] : undefined,
            params,
            fileKey
          )
        );
        if (response.error) {
          return { content: [textBlock(response.error)], isError: true };
        }

        const read = readDesignContext(response.data);
        const { tree, part } = read;
        if (!tree) {
          return {
            content: appendNotice(
              [textBlock("Nothing to describe — select a node in Figma, or pass nodeId.")],
              lookup.notice
            ),
            isError: true,
          };
        }

        // The assets and the screenshot must come from the file that gave the tree. They go
        // exactly to it, so the bridge refuses them, rather than ask another file, if it closes.
        // They need the answering file's key and its plugin session (followUpBlocker).
        const blocker = followUpBlocker(response);
        const answered = blocker ? undefined : response.fileKey;
        const sameFile: ScreenshotSender = {
          sendWithParams: (requestType, nodeIds, sendParams) =>
            node.sendWithParams(
              requestType,
              nodeIds,
              sendParams,
              answered,
              exactTo(response.session!)
            ),
        };

        const notes: string[] = [];
        if (read.selected > 1) {
          notes.push(
            `${read.selected} nodes are selected; only ${read.root.name} (${read.root.id}) is described. Pass nodeId for the others.`
          );
        }
        // An older relay answers without naming the file (before 0.12.0) or its plugin session
        // (0.12). Nothing then proves a later request would reach the file and session that gave
        // the tree, so none is sent.
        if (blocker) {
          notes.push(
            !response.fileKey
              ? "Screenshot and assets skipped: the relay did not say which file sent this tree, so a screenshot could have come from a different file. It is probably an older relay (before 0.12.0); restart the older relay to get them."
              : `Screenshot and assets skipped: the relay did not say which plugin session of ${response.fileKey} sent this tree, so a screenshot could have come from a copy that took its key. It is probably an older relay (0.12) or plugin; restart the relay and relaunch the plugin to get them.`
          );
        }

        // A split node's children arrive as items of their own, so only whole items are searched.
        const exportable = part
          ? part.nodes
              .filter((item) => !item.split)
              .flatMap((item) => findExportableNodes(item.node as SerializedNode))
          : findExportableNodes(tree);
        // Like the screenshot below: a failed export costs the assets, never the tree.
        let assets: AssetRecord[] = [];
        if (assetDir && answered) {
          try {
            assets = await exportAssets(sameFile, exportable, assetDir);
          } catch (err) {
            notes.push(`Assets unavailable: ${err instanceof Error ? err.message : String(err)}.`);
          }
        }

        // get_screenshot refuses page nodes, so only ask for one when the root is a scene node.
        // A paged read shows its root once, with the first part.
        const shotRoot = cursor === undefined ? read.root : undefined;
        // A screenshot that fails once the tree has arrived (the file closed, or a plugin error
        // thrown across the follower hop) costs only the screenshot, never the tree.
        let shot: BridgeResponse | undefined;
        // The screenshot sits in relay memory while the image helper fits it, so it takes a
        // place first; with none free it is left out and the tree still comes back.
        let shotSlot: { release(): void } | undefined;
        if (shotRoot && shotRoot.type !== "PAGE" && answered) {
          try {
            shotSlot = runner.reserve();
          } catch {
            notes.push(
              `Screenshot left out: the relay is busy with other images. Call get_screenshot for ${read.root.id} in a moment.`
            );
          }
        }
        let first: { base64: string } | undefined;
        try {
          if (shotRoot && shotSlot) {
            try {
              shot = lookup.note(
                await sameFile.sendWithParams("get_screenshot", [shotRoot.id], {
                  format: "PNG",
                  scale: 2,
                  clip: true,
                  fit: "single",
                })
              );
            } catch (err) {
              shot = {
                type: "get_screenshot",
                requestId: "",
                error: err instanceof Error ? err.message : String(err),
              };
            }
          }
          const exported = (shot?.data as { exports?: Array<{ base64: string }> } | undefined)
            ?.exports?.[0];
          if (shot && !exported) {
            notes.push(`Screenshot unavailable: ${shot.error ?? "the export returned nothing"}.`);
          }
          // The same final check get_screenshot makes: an older plugin ignores `fit`, and a
          // current one's single retry can still overshoot.
          if (exported) {
            const bytes = new Uint8Array(Buffer.from(exported.base64, "base64"));
            const size = readImageSize(bytes);
            const fitted = await fitImage(
              { bytes, format: "PNG", width: size?.width, height: size?.height },
              shrinkImage
            );
            if (!fitted) {
              // fitImage never decodes a source over the decode limit, so say that apart.
              notes.push(
                size && isOverSourceLimit(size.width, size.height)
                  ? `Screenshot left out: too large to shrink (${size.width}×${size.height} px, over the relay's 40 million pixel limit for decoding). Call save_screenshots for ${read.root.id} at a smaller scale, or screenshot a child frame.`
                  : `Screenshot left out: it is over the per-image limit (1.5 MB and 2,000 px on a side) and could not be shrunk. Call get_screenshot or save_screenshots for ${read.root.id} to see it.`
              );
            } else {
              first = fitted.shrunk
                ? { base64: Buffer.from(fitted.bytes).toString("base64") }
                : exported;
              if (fitted.shrunk) {
                notes.push(
                  `The screenshot was shrunk to ${fitted.width}×${fitted.height} to fit the per-image limit.`
                );
              }
            }
          }
        } finally {
          shotSlot?.release();
        }

        // A broken mapping file must not cost the agent the design, but it must
        // not pass silently either: a missing mapping reads as "generate one".
        let mappings: Record<string, Mapping> = {};
        try {
          const index = await buildCodeConnectIndex(process.cwd());
          // Keyed by the file that gave the tree, not a connection list read separately. A name
          // rejected as a key skips the lookup: by id alone it could claim another file's mapping.
          // The tree's own answer names its key even without a session (an older relay): the
          // mapping reads only that answer, so only the follow-ups above need the session.
          const scope = answeringCodeConnectScope(
            response.fileKey,
            fileKey,
            index,
            response.fileName,
            response.matchedBy
          );
          if (scope.rejected) {
            notes.push(
              `Code Connect mappings were not looked up: ${JSON.stringify(fileKey)} is this file's name, and the relay knows the file only by a session key. Pass the key from the file's URL as fileKey to match mappings.`
            );
          } else {
            mappings = mappingsForTree(tree, index, scope.key);
          }
          if (index.errors.length > 0) {
            notes.push(
              `Some Code Connect mappings could not be read, so a component below may be mapped without saying so:\n${index.errors.join("\n")}`
            );
          }
        } catch (err) {
          notes.push(
            `Code Connect mappings unavailable: ${err instanceof Error ? err.message : String(err)}.`
          );
        }

        return {
          content: appendNotice(
            composeDesignContext({
              tree,
              format: format ?? "react",
              assets,
              screenshot: first ? { base64: first.base64, format: "PNG" } : undefined,
              notes,
              assetDir,
              mappings,
              part,
            }),
            lookup.notice
          ),
        };
      } catch (err) {
        return {
          content: [textBlock(err instanceof Error ? err.message : String(err))],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_variable_defs",
    "Get all local variable definitions including variable collections, modes, and variable values. Variables are Figma's system for design tokens (colors, numbers, strings, booleans). When multiple files are connected, specify fileKey.",
    toolInputSchemas.get_variable_defs.shape,
    async ({ fileKey, fields }): Promise<ToolResult> => {
      return renderResponse(() => node.send("get_variable_defs", undefined, fileKey), fields);
    }
  );

  server.tool(
    "get_screenshot",
    "Returns images of the selected nodes or specific nodes by nodeId or nodeIds, sized to fit (about 2,000 px and 1.5 MB each), instead of the base64 JSON text it returned before 0.13.0: a client that parses that JSON must pass raw: true to keep getting it. A PNG of a very tall or large node can come back as tiles; a JPG is one fitted image per node. When the images are too many or too large for one reply, or one is still over the limit, they are saved as files and one preview comes inline: the first image, shrunk to fit if needed; else a later image that fits as it is, at its own size; and no preview when none fits. When multiple files are connected, specify fileKey.",
    toolInputSchemas.get_screenshot.shape,
    async ({ nodeId, nodeIds, format, scale, clip, raw, fileKey }): Promise<ToolResult> => {
      // Both given: every named node is exported, so neither is silently ignored.
      const ids = nodeId !== undefined ? [...new Set([nodeId, ...(nodeIds ?? [])])] : nodeIds;
      const params: Record<string, unknown> = {};
      if (format) params.format = format;
      if (scale !== undefined && scale > 0) params.scale = scale;
      if (clip !== undefined) params.clip = clip;
      if (raw) {
        return renderResponse(() => node.sendWithParams("get_screenshot", ids, params, fileKey));
      }
      params.fit = "tiles";
      let slot: { release(): void } | undefined;
      try {
        // The export sits in relay memory while it waits for the image helper (tiles, a
        // shrink), so it takes a place before the plugin is asked, like process_image does. An
        // SVG or PDF never goes to the helper, so it needs none.
        if (format !== "SVG" && format !== "PDF") slot = runner.reserve();
        const resp = await node.sendWithParams("get_screenshot", ids, params, fileKey);
        if (resp.error) return { content: [textBlock(resp.error)], isError: true };
        const result = await screenshotResult(resp.data as ScreenshotData, {
          raw: false,
          dir: path.join(process.cwd(), "figma-screenshots"),
          write: writeScreenshotFile,
          cutTiles: async (png, tiles) =>
            (
              await runner.run<{
                tiles: Array<{ bytes: Uint8Array; width: number; height: number }>;
              }>(
                // A plain Uint8Array: a Buffer would cross the helper's IPC as a view at an offset.
                new Uint8Array(png),
                { kind: "tiles", tiles, maxBytes: IMAGE_BYTES_BUDGET }
              )
            ).tiles,
          shrink: shrinkImage,
        });
        return { ...result, content: appendNotice(result.content, resp.notice) };
      } catch (err) {
        return {
          content: [textBlock(err instanceof Error ? err.message : String(err))],
          isError: true,
        };
      } finally {
        slot?.release();
      }
    }
  );

  server.tool(
    "set_node_visibility",
    "Show or hide specific Figma nodes. Returns previous visibility for each node so you can restore them after. Useful for isolating a single layer before exporting: hide all siblings, export the frame, then restore visibility.",
    toolInputSchemas.set_node_visibility.shape,
    async ({ items, fileKey }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("set_node_visibility", undefined, { items }, fileKey)
      );
    }
  );

  server.tool(
    "set_text_content",
    "Replace the text of a TEXT node, or the label of a FigJam sticky or shape-with-text (pass the sticky's or shape's own id; the result reports it). Works in design files, FigJam and Slides; refused in Dev Mode. Every font the text uses is loaded before the change, so a missing font leaves it unchanged. Accepts either text or characters. When multiple files are connected, specify fileKey.",
    setTextContentShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.set_text_content, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, text, fileKey } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("set_text_content", [nodeId], { text }, fileKey)
      );
    }
  );

  server.tool(
    "set_text_properties",
    "Patch text styling — font family/style, size, line height, letter spacing and fill color, plus alignment, auto-resize and bounds on TEXT nodes — in design files and FigJam; refused in Slides and Dev Mode. On a FigJam sticky or shape-with-text it styles the label: alignment and auto-resize do not exist there and are refused before anything changes, and a sticky cannot be resized. When multiple files are connected, specify fileKey.",
    setTextPropertiesShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(setTextPropertiesInput, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, fileKey, ...properties } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("set_text_properties", [nodeId], properties, fileKey)
      );
    }
  );

  server.tool(
    "set_node_properties",
    "Patch common node properties such as name, position, size, visibility, opacity, and corner radius, on one node (nodeId) or the same patch on several (nodeIds, which wins if both are given; repeats are applied once). Works in design files, FigJam and Slides; refused in Dev Mode. Every node is found and every property checked before anything is written, so a missing id or an unsupported property changes nothing — but the Plugin API has no rollback, so if Figma itself rejects a value part-way, earlier nodes keep their change. One node returns { nodeId, nodeName, applied }; several return { updatedCount, results }. Use set_solid_fill or set_gradient_fill to change paints. When multiple files are connected, specify fileKey.",
    setNodePropertiesShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.set_node_properties, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, nodeIds, fileKey, ...properties } = parsed.data;
      const ids = nodeIds ?? (nodeId !== undefined ? [nodeId] : []);
      return renderResponse(() =>
        node.sendWithParams("set_node_properties", ids, properties, fileKey)
      );
    }
  );

  server.tool(
    "set_node_constraints",
    "Set native Figma horizontal and/or vertical constraints on layers inside frames, components, or instances — design files only (refused in FigJam, Slides and Dev Mode). Values: MIN, MAX, CENTER, STRETCH, SCALE. Rejects Auto Layout children unless they are absolutely positioned. Accepts nodeId or nodeIds, preserves the unspecified axis, and returns previous and applied constraints.",
    setNodeConstraintsShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(setNodeConstraintsInput, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, nodeIds, fileKey, ...properties } = parsed.data;
      const ids = nodeIds ?? (nodeId !== undefined ? [nodeId] : []);
      return renderResponse(() =>
        node.sendWithParams("set_node_constraints", ids, properties, fileKey)
      );
    }
  );

  server.tool(
    "apply_paint_style",
    "Link an existing local Figma Paint Style to fills or strokes, preserving native style association — design files only (refused in FigJam, Slides and Dev Mode). Supports nodeId or nodeIds; validates compatible nodes and returns verified style IDs with per-node errors for batches.",
    applyPaintStyleShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(applyPaintStyleInput, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, nodeIds, fileKey, ...params } = parsed.data;
      const ids = nodeIds ?? (nodeId !== undefined ? [nodeId] : []);
      return renderResponse(() => node.sendWithParams("apply_paint_style", ids, params, fileKey));
    }
  );

  server.tool(
    "create_component_from_node",
    "Convert an existing frame (or other eligible node) into a Figma Component in place, keeping its children, position, and size — design files only (refused in FigJam, Slides and Dev Mode). The node ID changes, so use the returned nodeId afterwards. Rejects nodes that are already components or component sets, or that sit inside a component, component set, or instance. Use before combine_as_variants.",
    toolInputSchemas.create_component_from_node.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.create_component_from_node, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, fileKey, ...params } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("create_component_from_node", [nodeId], params, fileKey)
      );
    }
  );

  server.tool(
    "combine_as_variants",
    "Combine two or more Components into one Component Set (native Figma Variants) — design files only (refused in FigJam, Slides and Dev Mode). Each input must be a COMPONENT not already in a set; convert frames first with create_component_from_node. Component names like 'State=Hover' become variant properties. Figma stacks the variants at (0,0), so this tool lays them out in a row, a column, or a GRID (columns per row, default the number of values of the first property) with the given gap and resizes the set to fit. Returns the set ID and each variant's ID and position.",
    toolInputSchemas.combine_as_variants.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.combine_as_variants, args);
      if (!parsed.success) return parsed.error;
      const { nodeIds, fileKey, ...params } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("combine_as_variants", nodeIds, params, fileKey)
      );
    }
  );

  server.tool(
    "create_variant_matrix",
    "Build a full variant matrix from one standalone Component: pass axes such as { Type: ['Primary','Secondary'], State: ['Default','Hover','Disabled'] } — design files only (refused in FigJam, Slides and Dev Mode). The component becomes the first variant, every other combination starts as a copy of it, and the set is laid out as a grid (first property across, the rest down). Up to 100 combinations. Returns the set and each variant's ID, properties and position so you can restyle them.",
    createVariantMatrixInput.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(createVariantMatrixInput, args);
      if (!parsed.success) return parsed.error;
      const { componentId, fileKey, ...params } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("create_variant_matrix", [componentId], params, fileKey)
      );
    }
  );

  server.tool(
    "add_component_property",
    "Add a TEXT, BOOLEAN, INSTANCE_SWAP or VARIANT property to a Component or Component Set, and optionally bind it to layers inside (bindTo): TEXT drives a text layer's characters, BOOLEAN its visibility, INSTANCE_SWAP which component a nested instance shows — design files only (refused in FigJam, Slides and Dev Mode). For an INSTANCE_SWAP icon, the icon must be an INSTANCE, not loose vectors: before converting the parent, turn the icon into its own component (create_svg, then create_component_from_node outside any component) and place it with create_instance using parentId. Variants of a set are rejected; pass the set. Returns the property key (e.g. 'Label#12:3') and the bound layers.",
    addComponentPropertyInput.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(addComponentPropertyInput, args);
      if (!parsed.success) return parsed.error;
      const { componentId, fileKey, ...params } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("add_component_property", [componentId], params, fileKey)
      );
    }
  );

  server.tool(
    "edit_component_property",
    "Rename a component property or change its default value or INSTANCE_SWAP preferred values — design files only (refused in FigJam, Slides and Dev Mode). Reference the property by display name or full key. Figma does not allow changing a VARIANT property's default this way (it is the top-left variant). Returns the previous and new definition.",
    editComponentPropertyShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.edit_component_property, args);
      if (!parsed.success) return parsed.error;
      const { componentId, fileKey, ...params } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("edit_component_property", [componentId], params, fileKey)
      );
    }
  );

  server.tool(
    "delete_component_property",
    "Delete a TEXT, BOOLEAN or INSTANCE_SWAP property from a Component or Component Set; layers bound to it keep their current values — design files only (refused in FigJam, Slides and Dev Mode). VARIANT properties cannot be deleted this way. Requires confirm: true.",
    deleteComponentPropertyInput.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(deleteComponentPropertyInput, args);
      if (!parsed.success) return parsed.error;
      const { componentId, fileKey, ...params } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("delete_component_property", [componentId], params, fileKey)
      );
    }
  );

  server.tool(
    "create_instance",
    "Place an instance of a local Component — design files only (refused in FigJam, Slides and Dev Mode). For a Component Set, pass variant (e.g. { State: 'Hover' }) or get its default variant. Optionally set component property values, parent, position and name. Returns the instance ID, its main component, size and resolved properties.",
    createInstanceInput.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(createInstanceInput, args);
      if (!parsed.success) return parsed.error;
      const { componentId, fileKey, ...params } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("create_instance", [componentId], params, fileKey)
      );
    }
  );

  server.tool(
    "set_instance_properties",
    "Set component property values on one or more instances: variant values, text, booleans, or instance swaps (component id) — design files only (refused in FigJam, Slides and Dev Mode). Properties are matched by display name or full key. Returns previous and applied properties per instance, with per-node errors for batches.",
    setInstancePropertiesShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.set_instance_properties, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, nodeIds, fileKey, ...params } = parsed.data;
      const ids = nodeIds ?? (nodeId !== undefined ? [nodeId] : []);
      return renderResponse(() =>
        node.sendWithParams("set_instance_properties", ids, params, fileKey)
      );
    }
  );

  server.tool(
    "create_variable_collection",
    "Create a local variable collection with named modes, e.g. 'Theme' with ['Light', 'Dark'] — design files only (refused in FigJam, Slides and Dev Mode). The first mode is the default. Returns the collection and mode IDs.",
    toolInputSchemas.create_variable_collection.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.create_variable_collection, args);
      if (!parsed.success) return parsed.error;
      const { fileKey, ...params } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("create_variable_collection", undefined, params, fileKey)
      );
    }
  );

  server.tool(
    "update_variable_collection",
    "Rename a local variable collection, rename its modes, add modes, or remove modes (with their values; one mode must remain) — design files only (refused in FigJam, Slides and Dev Mode). Removing modes requires confirm: true. Removals run before additions, so a mode can be replaced at the plan's mode limit. Collections and modes are referenced by name or ID. Returns the previous and updated collection.",
    updateVariableCollectionShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.update_variable_collection, args);
      if (!parsed.success) return parsed.error;
      const { fileKey, ...params } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("update_variable_collection", undefined, params, fileKey)
      );
    }
  );

  server.tool(
    "create_variables",
    `Create up to ${MAX_VARIABLE_BATCH} COLOR, FLOAT, STRING or BOOLEAN variables in one local collection — design files only (refused in FigJam, Slides and Dev Mode). Give values per mode (valuesByMode, keyed by mode name) and/or one value for all modes; { alias: 'name' } references another variable, including ones created earlier in the same call. Optional scopes, description and hiddenFromPublishing. Everything is validated before anything is created.`,
    createVariablesInput.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(createVariablesInput, args);
      if (!parsed.success) return parsed.error;
      const { fileKey, ...params } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("create_variables", undefined, params, fileKey)
      );
    }
  );

  server.tool(
    "update_variables",
    `Update up to ${MAX_VARIABLE_BATCH} local variables, referenced by ID or name: rename, change values per mode or as aliases, scopes, description or hiddenFromPublishing — design files only (refused in FigJam, Slides and Dev Mode). Returns the previous and updated variable.`,
    updateVariablesInput.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(updateVariablesInput, args);
      if (!parsed.success) return parsed.error;
      const { fileKey, ...params } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("update_variables", undefined, params, fileKey)
      );
    }
  );

  server.tool(
    "delete_variables",
    "Delete local variables by ID or name, or a whole collection with every variable in it — design files only (refused in FigJam, Slides and Dev Mode). Nodes bound to deleted variables keep their last resolved values. Requires confirm: true.",
    deleteVariablesShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.delete_variables, args);
      if (!parsed.success) return parsed.error;
      const { fileKey, ...params } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("delete_variables", undefined, params, fileKey)
      );
    }
  );

  server.tool(
    "bind_variables",
    "Bind local variables to node fields: sizes, gaps, padding (padding / paddingX / paddingY shorthands), corner radii, stroke weights, opacity, visibility, text content and typography, and the color of a solid fill or stroke — design files only (refused in FigJam, Slides and Dev Mode). Pass null to unbind. Padding needs auto layout on the node; itemSpacing needs horizontal or vertical auto layout, counterAxisSpacing also needs layoutWrap WRAP, and grid gaps (gridRowGap, gridColumnGap) need a grid. fontFamily and fontStyle bindings fail if the font the variable resolves to is not available. Rejects type mismatches and warns when the variable's scopes exclude the field. Supports nodeId or nodeIds with per-node errors; returns previous bindings and verifies each one.",
    bindVariablesShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.bind_variables, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, nodeIds, fileKey, ...params } = parsed.data;
      const ids = nodeIds ?? (nodeId !== undefined ? [nodeId] : []);
      return renderResponse(() => node.sendWithParams("bind_variables", ids, params, fileKey));
    }
  );

  server.tool(
    "set_variable_mode",
    "Pin a variable collection's mode (such as Theme = Dark) on frames, sections or pages, so they and their children resolve that mode's values — design files only (refused in FigJam, Slides and Dev Mode). Pass mode: null to inherit from the parent again. Supports nodeId or nodeIds with per-node errors.",
    setVariableModeShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.set_variable_mode, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, nodeIds, fileKey, ...params } = parsed.data;
      const ids = nodeIds ?? (nodeId !== undefined ? [nodeId] : []);
      return renderResponse(() => node.sendWithParams("set_variable_mode", ids, params, fileKey));
    }
  );

  server.tool(
    "create_paint_style",
    "Create a local Paint Style with one solid or gradient paint — design files only (refused in FigJam, Slides and Dev Mode). Colors can be fixed hex values or bound to COLOR variables; linear gradients accept a CSS-style angle. Style names must be unique.",
    createPaintStyleShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.create_paint_style, args);
      if (!parsed.success) return parsed.error;
      const { fileKey, ...params } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("create_paint_style", undefined, params, fileKey)
      );
    }
  );

  server.tool(
    "create_text_style",
    "Create a local Text Style: font family, style and size, plus optional line height, letter spacing, case, decoration, paragraph spacing, and typography fields bound to variables — design files only (refused in FigJam, Slides and Dev Mode). If the exact font style is missing, a close match of the same family is used and reported as fontFallback.",
    createTextStyleShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.create_text_style, args);
      if (!parsed.success) return parsed.error;
      const { fileKey, ...params } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("create_text_style", undefined, params, fileKey)
      );
    }
  );

  server.tool(
    "create_effect_style",
    "Create a local Effect Style from shadows and blurs, using the same effect shape as set_effects — design files only (refused in FigJam, Slides and Dev Mode).",
    createEffectStyleShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.create_effect_style, args);
      if (!parsed.success) return parsed.error;
      const { fileKey, ...params } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("create_effect_style", undefined, params, fileKey)
      );
    }
  );

  server.tool(
    "update_style",
    "Update a local paint, text or effect style by ID or name: rename, change the description, or change the values that style type supports (solid/gradient, typography fields and bindings, effects) — design files only (refused in FigJam, Slides and Dev Mode). Nodes linked to the style update with it. Returns the previous and updated style.",
    updateStyleShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.update_style, args);
      if (!parsed.success) return parsed.error;
      const { fileKey, ...params } = parsed.data;
      return renderResponse(() => node.sendWithParams("update_style", undefined, params, fileKey));
    }
  );

  server.tool(
    "delete_styles",
    "Delete local styles by ID or name — design files only (refused in FigJam, Slides and Dev Mode). Linked nodes keep the style's values but lose the link. Requires confirm: true.",
    toolInputSchemas.delete_styles.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.delete_styles, args);
      if (!parsed.success) return parsed.error;
      const { fileKey, ...params } = parsed.data;
      return renderResponse(() => node.sendWithParams("delete_styles", undefined, params, fileKey));
    }
  );

  server.tool(
    "apply_text_style",
    "Link a local Text Style (ID or name) to TEXT nodes, preserving the native style association — design files only (refused in FigJam, Slides and Dev Mode). Supports nodeId or nodeIds; non-text nodes are reported as per-node errors.",
    applyStyleShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.apply_text_style, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, nodeIds, fileKey, ...params } = parsed.data;
      const ids = nodeIds ?? (nodeId !== undefined ? [nodeId] : []);
      return renderResponse(() => node.sendWithParams("apply_text_style", ids, params, fileKey));
    }
  );

  server.tool(
    "apply_effect_style",
    "Link a local Effect Style (ID or name) to nodes that support effects, preserving the native style association — design files only (refused in FigJam, Slides and Dev Mode). Supports nodeId or nodeIds with per-node errors.",
    applyStyleShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.apply_effect_style, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, nodeIds, fileKey, ...params } = parsed.data;
      const ids = nodeIds ?? (nodeId !== undefined ? [nodeId] : []);
      return renderResponse(() => node.sendWithParams("apply_effect_style", ids, params, fileKey));
    }
  );

  server.tool(
    "set_flow_starting_points",
    "Replace a page's prototype flow starting points with the given list of { nodeId, name }; pass [] to remove them all — design files only (refused in FigJam, Slides and Dev Mode). Each frame must sit at the top level of the page or inside sections only. Returns the previous and new flows.",
    setFlowStartingPointsInput.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(setFlowStartingPointsInput, args);
      if (!parsed.success) return parsed.error;
      const { fileKey, ...params } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("set_flow_starting_points", undefined, params, fileKey)
      );
    }
  );

  server.tool(
    "set_solid_fill",
    "Replace a node's fill (or stroke) with a single solid paint. Provide a hex color and optional paint opacity — fillHex/fillOpacity are accepted as aliases. Use set_gradient_fill for gradient paints.",
    setSolidFillShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(setSolidFillInput, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, fileKey, ...params } = parsed.data;
      return renderResponse(() => node.sendWithParams("set_solid_fill", [nodeId], params, fileKey));
    }
  );

  server.tool(
    "set_gradient_fill",
    "Replace a node's fill (or stroke) with a gradient paint. Provide ordered stops (position 0..1, hex color, optional alpha) and an optional 2x3 gradientTransform matching Figma's gradientTransform format. Useful for setting linear/radial/angular/diamond gradients programmatically.",
    setGradientFillInput.shape,
    async ({ nodeId, fileKey, ...params }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("set_gradient_fill", [nodeId], params, fileKey)
      );
    }
  );

  server.tool(
    "set_effects",
    "Replace a node's effects list (drop/inner shadows, layer/background blurs). Pass an empty array to clear all effects. Each entry mirrors the shape returned by get_node's `effects` field.",
    setEffectsShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(setEffectsInput, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, fileKey, ...params } = parsed.data;
      return renderResponse(() => node.sendWithParams("set_effects", [nodeId], params, fileKey));
    }
  );

  server.tool(
    "set_stroke_properties",
    "Patch stroke geometry properties: weight, per-side weights (frames, components, instances, rectangles), align, dash pattern, cap, join. Use set_solid_fill/set_gradient_fill with target='stroke' to set the paint itself.",
    setStrokePropertiesInput.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.set_stroke_properties, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, fileKey, ...params } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("set_stroke_properties", [nodeId], params, fileKey)
      );
    }
  );

  server.tool(
    "set_auto_layout",
    "Configure auto-layout on a frame: direction, gap, padding, alignment, sizing modes, wrap. Set layoutMode='NONE' to disable auto-layout on the frame. Not supported on SECTION nodes (Figma's API has no section auto-layout).",
    setAutoLayoutInput.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.set_auto_layout, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, fileKey, ...params } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("set_auto_layout", [nodeId], params, fileKey)
      );
    }
  );

  server.tool(
    "set_layout_sizing",
    "Set horizontal and/or vertical sizing to FIXED, HUG or FILL — design files only (refused in FigJam, Slides and Dev Mode). HUG works on auto-layout frames and text; FILL works on children of auto-layout frames that are not absolutely positioned. Supports nodeId or nodeIds; returns previous and applied sizing plus the resulting size, with per-node errors.",
    setLayoutSizingShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.set_layout_sizing, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, nodeIds, fileKey, ...params } = parsed.data;
      const ids = nodeIds ?? (nodeId !== undefined ? [nodeId] : []);
      return renderResponse(() => node.sendWithParams("set_layout_sizing", ids, params, fileKey));
    }
  );

  server.tool(
    "clear_paints",
    "Remove every fill (target='fill', default) or stroke (target='stroke') from one or more nodes, also unlinking any paint style. Returns the previous paints per node so they can be restored. Works in design files, FigJam and Slides; refused in Dev Mode.",
    clearPaintsShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.clear_paints, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, nodeIds, fileKey, ...params } = parsed.data;
      const ids = nodeIds ?? (nodeId !== undefined ? [nodeId] : []);
      return renderResponse(() => node.sendWithParams("clear_paints", ids, params, fileKey));
    }
  );

  server.tool(
    "create_page",
    "Create a new page in the Figma document, optionally naming it and switching the editor to it. Returns the new page's ID, which can be passed as parentId to create_frame / create_text / create_shape / create_image to author content on that page. When multiple files are connected, specify fileKey.",
    createPageInput.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.create_page, args);
      if (!parsed.success) return parsed.error;
      const { fileKey, ...params } = parsed.data;
      return renderResponse(() => node.sendWithParams("create_page", undefined, params, fileKey));
    }
  );

  server.tool(
    "create_frame",
    "Create a new frame, optionally inside a specified parent. You can set name, size, position, and a solid fill. When multiple files are connected, specify fileKey.",
    createFrameInput.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.create_frame, args);
      if (!parsed.success) return parsed.error;
      const { fileKey, ...params } = parsed.data;
      return renderResponse(() => node.sendWithParams("create_frame", undefined, params, fileKey));
    }
  );

  server.tool(
    "create_text",
    "Create a new text node, optionally inside a specified parent. You can set its content, font, size, alignment, color, position, and bounds. When multiple files are connected, specify fileKey.",
    createTextShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(createTextInput, args);
      if (!parsed.success) return parsed.error;
      const { fileKey, ...params } = parsed.data;
      return renderResponse(() => node.sendWithParams("create_text", undefined, params, fileKey));
    }
  );

  server.tool(
    "create_shape",
    "Create a rectangle, ellipse, or line, optionally inside a specified parent. You can set its size, position, rotation, fill, and stroke. When multiple files are connected, specify fileKey.",
    createShapeShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(createShapeInput, args);
      if (!parsed.success) return parsed.error;
      const { fileKey, ...params } = parsed.data;
      return renderResponse(() => node.sendWithParams("create_shape", undefined, params, fileKey));
    }
  );

  // Image hashes this MCP server process has uploaded, per file. Each process keeps its own (a
  // follower's is not shared with the leader); a follower's can go stale when the leader's socket
  // closes, and the plugin's `image-missing` answer covers that.
  const imageCache = new ImageCache();
  // Uploads in flight, per file and source: a simultaneous call for the same image waits for
  // the first one's hash instead of uploading the bytes again.
  const imageUploads = new Map<string, Promise<void>>();
  node.onFileClosed?.((closedKey) => imageCache.forgetFile(closedKey));

  server.tool(
    "create_image",
    "Create an image-backed rectangle from a local file path, remote URL, or data URI, or fill an existing node with the image via targetNodeId — design files only (refused in FigJam, Slides and Dev Mode). The same file, URL or data is uploaded once per file per relay session; repeats (simultaneous ones included) reuse the upload and return reused: true. Each MCP server process keeps its own list of uploads, so another agent's relay uploads the image once more. A file rewritten with the same timestamp and size, or a changed image at the same URL, reuses the earlier upload; restart the relay or rename the file to force a fresh one. Images over 4096 px are shrunk to fit unless downscale: false. You can set its parent, position, size, corner radius, and fit mode. With targetNodeId the image is appended to that node's fills (replaceFills: true replaces them) and parentId, x, y, width, height, name and cornerRadius are refused. When multiple files are connected, specify fileKey.",
    createImageShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(createImageInput, args);
      if (!parsed.success) return parsed.error;
      const { source, fileKey, downscale, ...params } = parsed.data;
      try {
        const image = await resolveImageSource(source, process.cwd(), imageCache);
        const target = await resolveTarget(fileKey);
        // An older plugin or leader would drop targetNodeId and make a rectangle instead.
        if (params.targetNodeId !== undefined) {
          const refused = unsupportedRefusal(target, "targetNodeId");
          if (refused) return refusal(refused);
        }
        // Hashes only where both ends know them; anywhere else every call sends bytes.
        const scope = supportsFeature(target, "imageHash") ? target.file?.fileKey : undefined;
        return await renderResponse(async () =>
          refuseStrayRectangle(
            params as Record<string, unknown>,
            await sendImage(
              node,
              { cache: imageCache, uploads: imageUploads },
              image,
              scope,
              boundKey(target, fileKey),
              params as Record<string, unknown>,
              { downscale: downscale !== false, runner }
            )
          )
        );
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : String(err),
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "set_image_fill",
    "Replace the fills of existing nodes with an image from a local file path (inside the MCP server working directory), remote URL, or data URI, using FILL, FIT, CROP or TILE scaling. Supports nodeId or nodeIds; the image is uploaded once and per-node errors are reported. Returns the previous fills and the image hash. Images over 4096 px are shrunk to fit. Works in design files and FigJam; refused in Slides and Dev Mode. To add an image above a layer's existing fills, use create_image with targetNodeId.",
    setImageFillShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.set_image_fill, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, nodeIds, source, fileKey, ...params } = parsed.data;
      const ids = nodeIds ?? (nodeId !== undefined ? [nodeId] : []);
      let slot: { release(): void } | undefined;
      try {
        // The image sits in relay memory while it loads and shrinks, so it takes its place first.
        slot = runner.reserve();
        const image = await resolveImageSource(source, process.cwd(), imageCache);
        const { base64, resize } = await prepareImage(image, {
          downscale: true,
          runner,
          retry: "call set_image_fill again",
        });
        return await renderResponse(async () => {
          const resp = await node.sendWithParams(
            "set_image_fill",
            ids,
            { ...params, imageBase64: base64 },
            fileKey
          );
          if (!resize || !resp.data || typeof resp.data !== "object") return resp;
          return { ...resp, data: { ...resp.data, ...resize } };
        });
      } catch (err) {
        return refusal(err instanceof Error ? err.message : String(err));
      } finally {
        slot?.release();
      }
    }
  );

  server.tool(
    "create_svg",
    "Insert SVG as editable vector layers — design files only (refused in FigJam, Slides and Dev Mode), from raw <svg> markup or a .svg file inside the MCP server working directory; URLs and data URIs are not fetched, and the SVG is limited to 2 MiB (2097152 UTF-8 bytes). Figma's own SVG importer does the parsing, so anything it cannot import fails without leaving a node behind. You can set the parent, position (relative to that parent), width and/or height (one alone keeps the other), and name. Returns the new frame's id, type, size and child count. When multiple files are connected, specify fileKey.",
    createSvgInput.shape,
    async ({ source, fileKey, ...params }): Promise<ToolResult> => {
      try {
        const svgText = await loadSvgSource(source, process.cwd());
        return await renderResponse(() =>
          node.sendWithParams("create_svg", undefined, { ...params, svgText }, fileKey)
        );
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : String(err),
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "process_image",
    "Resize, crop, convert or measure an image on the relay server, with no Figma file needed — it reads PNG, JPEG and WebP (GIFs for size only), not AVIF, HEIC, TIFF or PSD. The source is one of a file path inside the MCP server working directory, an http(s) URL (up to 32 MB) or base64 / a data URI, up to 64 MB, 32,767 px on a side and 40 million pixels. Crop (in source pixels) runs first, then resize: maxSidePx, width and height are upper bounds, and the image fits inside every one given, keeps its proportions and is never enlarged; results are limited to 16,384 px on a side and 40 million pixels. format (png, jpeg, webp) and quality (0.1-1, jpeg and webp) apply to the final encode; format defaults to output.path's extension, and a GIF can only be measured with info: true. Pass info: true, or no changes, to get the size and format only. Returns { width, height, format, bytes, original } and either the image (up to 5 MB once base64-encoded for the reply, and 8,000 px on a side) or, with output.path inside the working directory (ending in .png, .jpg, .jpeg or .webp, or with format given), savedTo (an existing file is never overwritten).",
    processImageInput.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(processImageInput, args);
      if (!parsed.success) return parsed.error;
      const { source, output, ...settings } = parsed.data;
      let slot: { release(): void } | undefined;
      try {
        const workspaceRoot = process.cwd();
        const op = buildProcessOp({ ...settings, output });
        const sourceDeps = { cwd: workspaceRoot, fetchImage: fetchImageBytes };
        // Measuring a path or base64 source reads only its header, so it holds no large source
        // and takes no place.
        if (isInfoOnly(op)) {
          const head = await loadImageHeader(source, sourceDeps);
          if (head) {
            const original = { ...head };
            return { content: [textBlock(JSON.stringify({ ...original, original }))] };
          }
        }
        // Anything read whole (a transform, a URL, a header too short to measure) takes its
        // place in line before its source is loaded, so a burst cannot hold every source.
        slot = runner.reserve();
        const outputPath = output
          ? await resolveAndValidateOutputPath(output.path, workspaceRoot, "output.path")
          : undefined;
        if (outputPath !== undefined) await assertOutputPathFree(outputPath, "output.path");
        const image = await loadImageSource(source, sourceDeps);
        const original = {
          width: image.width,
          height: image.height,
          format: image.format,
          bytes: image.bytes.length,
        };

        if (isInfoOnly(op)) {
          await runner.run(image.bytes, { kind: "info" });
          return { content: [textBlock(JSON.stringify({ ...original, original }))] };
        }

        // A plain Uint8Array: a Buffer would cross the helper's IPC as a view at an offset.
        const out = await runner.run<{
          bytes: Uint8Array;
          width: number;
          height: number;
          format: string;
        }>(new Uint8Array(image.bytes), toTransformOp(op, outputPath === undefined));
        const summary: Record<string, unknown> = {
          width: out.width,
          height: out.height,
          format: out.format,
          bytes: out.bytes.length,
          original,
        };
        const { mimeType } = checkProcessResult(
          { width: out.width, height: out.height, format: out.format, bytes: out.bytes.length },
          outputPath === undefined
        );
        const content: ContentBlock[] = [];
        if (outputPath !== undefined) {
          // The helper can take a while; revalidate before writing.
          await resolveAndValidateOutputPath(outputPath, workspaceRoot, "output.path");
          await writeBytesToFile(out.bytes, outputPath, "output.path");
          summary.savedTo = outputPath;
          content.push(textBlock(JSON.stringify(summary)));
        } else {
          content.push(textBlock(JSON.stringify(summary)));
          content.push({
            type: "image",
            data: Buffer.from(out.bytes).toString("base64"),
            mimeType,
          });
        }
        return { content };
      } catch (err) {
        return {
          content: [textBlock(err instanceof Error ? err.message : String(err))],
          isError: true,
        };
      } finally {
        slot?.release();
      }
    }
  );

  server.tool(
    "import_html_layers",
    "Import an HTML page's layers (a JSON file in the MCP server's working directory, saved from the relay's serializer, not a URL or raw HTML) as editable Figma layers in a new wrapper frame, in the design editor only (refused in FigJam, Slides and Dev Mode) and narrower than a browser: gradients, transforms, clip-path, masks, filters, backdrop-filter, blend modes, text-shadow and pseudo-element text are not drawn, and come back in `skipped` as { feature, count }. Frames, text, rectangles and SVG vectors arrive in one call. Images the relay could not load (or that Figma refuses: SVG and AVIF files) count as `image-not-loaded`, with reasons in `notes`. Export with the relay's serializer: load http://127.0.0.1:<port>/html-to-figma.js into the page with a <script src> tag or Playwright `addScriptTag`, not fetch (refused from other sites); the port is 1994 for the stable relay, or the dev slot's port (list_files shows dev:<slot>:<port>). Then save `await htmlFigma.htmlToFigmaAsync('body')` as JSON. The relay loads the images (paths, data URLs, web addresses; 4 at a time, 60 s in all). The file can be up to 80 MB, of which at most 16 MB is not embedded images. Optionally append the wrapper into an existing frame/section via parentId. Trees nested more than 500 levels are refused. Runs as a job: if it answers `running` or `queued`, call get_job; its result carries `changes`. When multiple files are connected, specify fileKey.",
    importHtmlLayersInput.shape,
    async ({ source, fileKey, ...params }): Promise<ToolResult> => {
      try {
        // A keyed retry whose source file is gone (often a temporary file) is answered from its
        // stored job when it has one: the source is read only for a call that will run.
        let loaded: Awaited<ReturnType<typeof loadHtmlImport>>;
        try {
          loaded = await loadHtmlImport(source, process.cwd(), { runner, fetchImage });
        } catch (err) {
          if (params.requestKey === undefined || fileKey === undefined) throw err;
          // The relay's record of an import under exactly this key only: never another file's,
          // whose import is not this call's (a relay without `storedJobOf` has no jobs at all).
          const stored = await node
            .sendWithParams("get_job", undefined, { requestKey: params.requestKey }, fileKey, {
              storedJobOf: "import_html_layers",
            })
            .catch(() => undefined);
          const job = stored?.data as
            { state?: unknown; tool?: unknown; jobId?: unknown } | undefined;
          if (
            !stored ||
            stored.error !== undefined ||
            !job ||
            job.tool !== "import_html_layers" ||
            job.state === "none" ||
            job.state === "expired"
          ) {
            throw err;
          }
          return renderResponse(async () => ({
            ...stored,
            notice: `The source file could not be read (${err instanceof Error ? err.message : String(err)}), so this is the stored record of job ${String(job.jobId)}, which has this requestKey; nothing was sent to Figma. Its parameters could not be compared with this call's.${stored.notice ? `\n\n${stored.notice}` : ""}`,
          }));
        }
        const { layers, images, sourceSha256 } = loaded;
        // A retry with the same requestKey is the same call when the agent's params and the
        // file are: the loaded tree depends on the network, and is too big to hash quickly.
        const callHash =
          typeof params.requestKey === "string"
            ? { [RELAY_PARAMS_HASH]: canonicalParamsHash({ ...params, source, sourceSha256 }) }
            : {};
        const relaySerializer = typeof layers.relaySerializer === "number";
        // The plugin merges the relay's half into its result, so the direct answer and a
        // tracked job's later answer (get_job) carry the same report.
        const relayReport = buildRelayReport(images, { relaySerializer, port });
        // Loaded images travel once each, in a table an older plugin doesn't read (it would
        // drop every image): check the target, and send to the file that was checked.
        let target: RelayTarget | undefined;
        const request = {
          ...params,
          layers,
          ...(relayReport ? { relayReport } : {}),
          ...callHash,
        };
        if (hasImageTable(layers)) {
          target = await resolveTarget(fileKey);
          const refused = unsupportedRefusal(target, "htmlImageTable");
          if (refused) {
            const stored = await storedAnswer("import_html_layers", request, fileKey);
            return stored ? renderResponse(async () => stored) : refusal(refused);
          }
        }
        return await renderResponse(async () =>
          node.sendWithParams(
            "import_html_layers",
            undefined,
            request,
            target ? boundKey(target, fileKey) : fileKey
          )
        );
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : String(err),
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "duplicate_nodes",
    "Duplicate one or more nodes in place, each copy beside its original under the same parent; layers inside an instance are refused, since Figma cannot add a copy there. Every node is checked before the first copy, and if any copy fails, every copy made by the call is removed. When multiple files are connected, specify fileKey.",
    toolInputSchemas.duplicate_nodes.shape,
    async ({ nodeIds, fileKey }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("duplicate_nodes", nodeIds, undefined, fileKey)
      );
    }
  );

  server.tool(
    "duplicate_with_offset",
    "Duplicate nodes and move each copy by offsetX/offsetY from its original, in that original's parent. Works in design files, FigJam and Slides; refused in Dev Mode, for nodes placed by an auto-layout parent and for layers inside an instance. If any copy fails, every copy made by the call is removed. Returns each source id with its copy's id and position. When multiple files are connected, specify fileKey.",
    duplicateWithOffsetInput.shape,
    async ({ nodeIds, offsetX, offsetY, fileKey }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("duplicate_with_offset", nodeIds, { offsetX, offsetY }, fileKey)
      );
    }
  );

  server.tool(
    "fit_to_content",
    "Resize a SECTION to wrap its children with optional padding (default 0) — sections only, in design files and FigJam; refused in Slides and Dev Mode, and for frames use set_auto_layout hug sizing instead. The section keeps its position: its children are moved so their bounding box starts at the padding, then the section is resized to that box plus padding on each side, so the content shifts on the canvas — this is not a crop. Rotated children are refused; an empty section shrinks to twice the padding (at least 0.01). When multiple files are connected, specify fileKey.",
    fitToContentInput.shape,
    async ({ nodeId, padding, fileKey }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("fit_to_content", [nodeId], { padding }, fileKey)
      );
    }
  );

  server.tool(
    "distribute_horizontally",
    "Space three or more existing nodes with equal horizontal gaps between their edges, keeping the leftmost and rightmost exactly where they are. Works in design files, FigJam and Slides; refused in Dev Mode. The nodes must share one parent that does not use auto-layout, and must not be rotated: x/y are relative to that parent, and a rotated node's width and height are not its extent. Anything else is refused before a node moves. The gap can come out negative when the nodes overlap more than the span allows. Returns the gap and the nodes that moved. When multiple files are connected, specify fileKey.",
    distributeInput.shape,
    async ({ nodeIds, fileKey }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("distribute_horizontally", nodeIds, undefined, fileKey)
      );
    }
  );

  server.tool(
    "distribute_vertically",
    "Space three or more existing nodes with equal vertical gaps between their edges, keeping the topmost and bottommost exactly where they are. Works in design files, FigJam and Slides; refused in Dev Mode. The nodes must share one parent that does not use auto-layout, and must not be rotated: x/y are relative to that parent, and a rotated node's width and height are not its extent. Anything else is refused before a node moves. The gap can come out negative when the nodes overlap more than the span allows. Returns the gap and the nodes that moved. When multiple files are connected, specify fileKey.",
    distributeInput.shape,
    async ({ nodeIds, fileKey }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("distribute_vertically", nodeIds, undefined, fileKey)
      );
    }
  );

  server.tool(
    "align_to_grid",
    "Snap each node's x and y, relative to its parent, to the nearest multiple of gridSize. Works in design files, FigJam and Slides; refused in Dev Mode. Nodes placed by an auto-layout parent are refused, since the parent decides their position. When multiple files are connected, specify fileKey.",
    alignToGridInput.shape,
    async ({ nodeIds, gridSize, fileKey }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("align_to_grid", nodeIds, { gridSize }, fileKey)
      );
    }
  );

  server.tool(
    "place_below",
    "Move a node directly below a reference node (relativeToId) with an optional gap (default 0), aligned to the reference's left edge (align: start, default) or centred under it (align: center). Works in design files, FigJam and Slides; refused in Dev Mode. The nodes must share one parent that does not use auto-layout, and must not be rotated: x/y are relative to that parent, and a rotated node's width and height are not its extent. Anything else is refused before a node moves. When multiple files are connected, specify fileKey.",
    placeBelowInput.shape,
    async ({ nodeId, relativeToId, gap, align, fileKey }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("place_below", [nodeId], { relativeToId, gap, align }, fileKey)
      );
    }
  );

  server.tool(
    "place_right_of",
    "Move a node directly to the right of a reference node (relativeToId) with an optional gap (default 0), aligned to the reference's top edge (align: start, default) or centred beside it (align: center). Works in design files, FigJam and Slides; refused in Dev Mode. The nodes must share one parent that does not use auto-layout, and must not be rotated: x/y are relative to that parent, and a rotated node's width and height are not its extent. Anything else is refused before a node moves. When multiple files are connected, specify fileKey.",
    placeRightOfInput.shape,
    async ({ nodeId, relativeToId, gap, align, fileKey }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("place_right_of", [nodeId], { relativeToId, gap, align }, fileKey)
      );
    }
  );

  server.tool(
    "reparent_nodes",
    "Move one or more nodes into a different parent container. When multiple files are connected, specify fileKey.",
    toolInputSchemas.reparent_nodes.shape,
    async ({ nodeIds, parentId, fileKey }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("reparent_nodes", nodeIds, { parentId }, fileKey)
      );
    }
  );

  server.tool(
    "group_nodes",
    "Wrap a list of nodes in a new group. Nodes must share a common parent (or supply parentId explicitly). Returns the new group's node ID.",
    groupNodesInput.shape,
    async ({ nodeIds, fileKey, ...params }): Promise<ToolResult> => {
      return renderResponse(() => node.sendWithParams("group_nodes", nodeIds, params, fileKey));
    }
  );

  server.tool(
    "ungroup_node",
    "Ungroup a group or frame — its children move up to its parent and the wrapper is removed. Returns the IDs of the orphaned children in their new parent.",
    ungroupNodeInput.shape,
    async ({ nodeId, fileKey }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("ungroup_node", [nodeId], undefined, fileKey)
      );
    }
  );

  server.tool(
    "set_reactions",
    "Set prototype reactions (interactions) on a node, e.g. on-click navigation to another frame, an on-hover overlay, or a hover state on a component variant — design files only (refused in FigJam, Slides and Dev Mode). Replaces ALL existing reactions on the node with the given list (pass [] to clear) and returns previousReactions so they can be restored. Each reaction needs a trigger (ON_CLICK, ON_HOVER, AFTER_TIMEOUT, ...) and at least one action (NODE, BACK, CLOSE, URL, ...). A NODE action needs destinationId; navigation defaults to NAVIGATE and transition to null (instant). Transition durations are in seconds, and easing defaults to EASE_OUT. For a variant interaction, set the reaction on a variant (e.g. Default) with navigation CHANGE_TO and the destination variant of the same set (e.g. Hover). Reactions read from get_prototype_connections can be passed back unchanged.",
    toolInputSchemas.set_reactions.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.set_reactions, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, fileKey, ...params } = parsed.data;
      return renderResponse(() => node.sendWithParams("set_reactions", [nodeId], params, fileKey));
    }
  );

  server.tool(
    "set_selection",
    "Set the current page selection to a list of node IDs. Pass an empty array to clear the selection. Works in every editor the plugin runs in.",
    setSelectionInput.shape,
    async ({ nodeIds, fileKey }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("set_selection", nodeIds, undefined, fileKey)
      );
    }
  );

  server.tool(
    "scroll_and_zoom_into_view",
    "Scroll and zoom the Figma viewport so the given nodes are framed in view. Works in every editor the plugin runs in.",
    scrollAndZoomIntoViewInput.shape,
    async ({ nodeIds, fileKey }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("scroll_and_zoom_into_view", nodeIds, undefined, fileKey)
      );
    }
  );

  server.tool(
    "delete_nodes",
    "Delete one or more nodes. This is destructive and requires confirm: true. Page and document nodes cannot be deleted through this tool. When multiple files are connected, specify fileKey.",
    toolInputSchemas.delete_nodes.shape,
    async ({ nodeIds, confirm, fileKey }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("delete_nodes", nodeIds, { confirm }, fileKey)
      );
    }
  );

  server.tool(
    "get_motion_styles",
    "List all available animation presets in Figma (Motion API beta). When multiple files are connected, specify fileKey.",
    toolInputSchemas.get_motion_styles.shape,
    async ({ fileKey }): Promise<ToolResult> => {
      return renderResponse(() => node.send("get_motion_styles", undefined, fileKey));
    }
  );

  server.tool(
    "get_node_motion",
    "Read a node's current animationStyles, animations, manualKeyframeTracks, and timelines (Motion API beta). When multiple files are connected, specify fileKey.",
    toolInputSchemas.get_node_motion.shape,
    async ({ nodeId, fileKey }): Promise<ToolResult> => {
      return renderResponse(() => node.send("get_node_motion", [nodeId], fileKey));
    }
  );

  server.tool(
    "apply_animation_style",
    "Apply a preset animation style to a node (Motion API beta) — design files only (refused in FigJam, Slides and Dev Mode). styleId picks the preset (from get_motion_styles). Optional animationStyleData is { duration?, timelineOffset?, props? } in seconds; preset options such as direction or distance go under props, and a growing timelineOffset per node staggers them. Returns the node's applied animation styles. When multiple files are connected, specify fileKey.",
    toolInputSchemas.apply_animation_style.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.apply_animation_style, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, fileKey, ...properties } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("apply_animation_style", [nodeId], properties, fileKey)
      );
    }
  );

  server.tool(
    "remove_animation_style",
    "Remove an applied animation style from a node (Motion API beta). If no animationStyleId is provided, removes all styles. When multiple files are connected, specify fileKey.",
    toolInputSchemas.remove_animation_style.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.remove_animation_style, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, fileKey, ...properties } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("remove_animation_style", [nodeId], properties, fileKey)
      );
    }
  );

  server.tool(
    "apply_manual_keyframe_track",
    "Applies or replaces the manual Motion keyframe track for a property, paint, or effect field on a node. When multiple files are connected, specify fileKey.",
    toolInputSchemas.apply_manual_keyframe_track.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.apply_manual_keyframe_track, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, fileKey, ...properties } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("apply_manual_keyframe_track", [nodeId], properties, fileKey)
      );
    }
  );

  server.tool(
    "remove_manual_keyframe_track",
    "Removes the manual Motion keyframe track for a property, paint, or effect field on a node. When multiple files are connected, specify fileKey.",
    toolInputSchemas.remove_manual_keyframe_track.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.remove_manual_keyframe_track, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, fileKey, ...properties } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("remove_manual_keyframe_track", [nodeId], properties, fileKey)
      );
    }
  );

  server.tool(
    "set_timeline_duration",
    "Sets the duration (in seconds) for a timeline. When multiple files are connected, specify fileKey.",
    toolInputSchemas.set_timeline_duration.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(toolInputSchemas.set_timeline_duration, args);
      if (!parsed.success) return parsed.error;
      const { nodeId, fileKey, ...properties } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("set_timeline_duration", [nodeId], properties, fileKey)
      );
    }
  );

  server.tool(
    "save_screenshots",
    "Export screenshots for multiple nodes and save them directly to the local filesystem, inside the MCP server working directory. An existing file is replaced only with overwrite: true. Returns metadata only (no base64); width and height are the layer's size, not the image's. When multiple files are connected, specify fileKey; because the exports are written to disk, a fileKey that is not connected right now is refused rather than matched to another file.",
    toolInputSchemas.save_screenshots.shape,
    async ({ items, format, scale, clip, fileKey }): Promise<ToolResult> => {
      try {
        // It writes files from the plugin's answer, so a supplied key is exact from the first
        // export on; with no key the only connected file is used.
        const sender = sameFileSender(
          (requestType, nodeIds, params, key, options) =>
            node.sendWithParams(requestType, nodeIds, params, key, options),
          fileKey,
          fileKey !== undefined
        );
        const result = await executeSaveScreenshots(sender, items, format, scale, clip);
        // Every item refused before its export: the call failed with no send to stand for it.
        const refused = result.succeeded === 0 ? result.results[0]?.error : undefined;
        if (refused) recordOutcome(refused, { errorKind: localErrorKind(refused) });
        return {
          content: appendNotice([textBlock(JSON.stringify(result))], sender.notice),
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : String(err),
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "run_script",
    RUN_SCRIPT_DESCRIPTION,
    toolInputSchemas.run_script.shape,
    async ({ code, fonts, fontsOptional, use, requestKey, fileKey }): Promise<ToolResult> => {
      // An older leader strips `use` and an older plugin ignores it: the script would edit, then
      // fail on a missing helper. Check before sending.
      let target: RelayTarget | undefined;
      // Fonts to preload travel under their own request type: a plugin or leader that predates
      // them refuses it ("Unknown request type") rather than run the script without them.
      const type = fonts && fonts.length > 0 ? RUN_SCRIPT_FONTS : "run_script";
      const params = { code, fonts, fontsOptional, use, requestKey };
      if (use !== undefined && use.length > 0) {
        target = await resolveTarget(fileKey);
        const refused = unsupportedRefusal(target, "scriptUse");
        if (refused) {
          const stored = await storedAnswer(type, params, fileKey);
          return stored ? renderResponse(async () => stored) : refusal(refused);
        }
      }
      return renderResponse(async () =>
        node.sendWithParams(type, undefined, params, target ? boundKey(target, fileKey) : fileKey)
      );
    }
  );

  server.tool(
    "script_helpers",
    "Save, list or delete reusable JavaScript helpers stored in this Figma file, for run_script's `use`, a relay feature Figma's own server lacks: save and delete edit the file (refused in Dev Mode), list reads and works everywhere. A helper is an async function body with `figma` and `relay` in scope that returns an object, e.g. `return { slugify: (s) => s.toLowerCase() }`. A script that lists it in `use` receives each returned key as a variable. Names are lower-case letters, digits and hyphens (40 characters at most); code is at most 50000 characters; run_script's `use` takes at most 5 helpers whose exports must not clash. list returns each helper's name, size and first line. When multiple files are connected, specify fileKey.",
    toolInputSchemas.script_helpers.shape,
    async ({ action, name, code, fileKey }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("script_helpers", undefined, { action, name, code }, fileKey)
      );
    }
  );

  server.tool(
    "file_notes",
    "Read, append to or replace short text notes kept inside this Figma file for agents to hand work to each other, at most 20000 characters in total and per plugin (the stable plugin and a Dev plugin keep separate notes); they are not Figma comments and people do not see them in the file, and append and replace edit the file, so they are refused in Dev Mode (read works everywhere). A relay feature Figma's own server lacks. Read them when list_files shows hasNotes: true for the file; append what you built and what is left at the end. read returns { entries: [{ at, agent, text }], totalChars, limit }. append needs text (1 to 4000 characters) and stamps the time and your client name; past the cap it is refused with the current size, and replace rewrites the notes shorter. replace stores exactly one entry with your text; an empty text clears all notes. list_files shows hasNotes for each file. When multiple files are connected, specify fileKey.",
    toolInputSchemas.file_notes.shape,
    async ({ action, text, fileKey }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("file_notes", undefined, { action, text }, fileKey)
      );
    }
  );

  server.tool(
    "list_fonts",
    "List the fonts available to Figma on this computer and in the file's organisation, not web fonts. Returns { families: [{ family, styles }], total, truncated }, sorted by family, at most 500 families. Pass `family` to filter by name (case-insensitive substring); `refresh: true` re-reads Figma's list. Use it to find the exact style names to pass in run_script's `fonts`. When multiple files are connected, specify fileKey.",
    toolInputSchemas.list_fonts.shape,
    async ({ family, refresh, fileKey }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("list_fonts", undefined, { family, refresh }, fileKey)
      );
    }
  );

  server.tool(
    "check_layout",
    "Check a frame, the selection or the current page for layout problems without changing anything: text that overflows its box, overlapping layers, layers cut off by a clipping frame, missing or mixed fonts, empty or zero-size frames, and hidden layers that still have export settings; pass deep: true to also flag fills whose colour a local variable or paint style already holds. Overlaps are flagged only among siblings in frames without auto layout. Returns { findings: [{ nodeId, name, kind, message }], total, truncated, walkedNodes, notes? }, at most maxFindings (default 200, max 200); notes explain anything skipped, such as text with effects or a failed font lookup. It checks at most 5000 nodes and says so with stoppedAt and a note. Use it to confirm an edit worked without a screenshot. When multiple files are connected, specify fileKey.",
    toolInputSchemas.check_layout.shape,
    async ({ nodeId, deep, maxFindings, fileKey }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams(
          "check_layout",
          nodeId ? [nodeId] : undefined,
          { deep, maxFindings },
          fileKey
        )
      );
    }
  );

  server.tool(
    "find_free_space",
    'Find an empty spot for a new box of a given size, looking only at top-level layers on a page (or a section\'s direct children), not at what is inside them; it moves and creates nothing. It returns { x, y, width, height, pageId, occupiedCount } where x and y are canvas coordinates, kept `gap` pixels (default 200) clear of every layer, as near as possible to nearNodeId, otherwise to the top-left of the content, preferring right of, then below (prefer: "below" flips it). With sectionId it searches that section, stays inside it when the box fits and adds sectionId, relativeX and relativeY: pass relativeX/relativeY to create_frame with parentId set to the section, and x/y when it has no parent. In a section the gap gives way first: a box that fits only touching its neighbours is placed there, and if nothing fits at all it returns the nearest spot on the page near the section, clear of the top-level layers on that page (the section included), with fitsInBounds: false. Hidden layers count as occupied. On a crowded page it tries the 1,000 nearest spots, then one past the right or bottom edge of the content. Call it before placing a new frame, then pass its x and y. When multiple files are connected, specify fileKey.',
    toolInputSchemas.find_free_space.shape,
    async ({ fileKey, ...params }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("find_free_space", undefined, params, fileKey)
      );
    }
  );

  server.tool(
    "get_context_for_code_connect",
    "Describe a Figma component's properties and variant axes so a Code Connect mapping can be authored accurately: the property definitions, the options on each variant axis, the component key, and any description the designer wrote. Pass a COMPONENT or COMPONENT_SET; a variant is described through its set, which is what a mapping should target. When multiple files are connected, specify fileKey.",
    toolInputSchemas.get_context_for_code_connect.shape,
    async ({ nodeId, fileKey }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("get_context_for_code_connect", [nodeId], undefined, fileKey)
      );
    }
  );

  server.tool(
    "whoami",
    "Report the Figma user signed in to the connected plugin as { id, name, photoUrl }. Returns user: null with an explanation when Figma exposes no current user. Also reports plan limits the relay has learned from Figma's refusals in this file, as limits: { variableModesPerCollection, learnedFrom, learnedAt } (learnedAt, an ISO time, is absent on a limit learned before it was recorded). When multiple files are connected, specify fileKey.",
    toolInputSchemas.whoami.shape,
    async ({ fileKey }): Promise<ToolResult> => {
      return renderResponse(() => node.sendWithParams("whoami", undefined, undefined, fileKey));
    }
  );

  server.tool(
    "get_libraries",
    "List the published team libraries enabled for the connected file by their published variable collections — narrower than Figma's own server: the Plugin API exposes variable collections per library, not a component catalogue, so a library that publishes no variables does not appear and this tool cannot enumerate published components. Pass a returned collection key as collectionKey to list that collection's variables with the keys import_library_asset takes. Requires the teamlibrary permission and a Figma plan with team libraries; without them the error says which is missing. When multiple files are connected, specify fileKey.",
    toolInputSchemas.get_libraries.shape,
    async ({ collectionKey, fileKey }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("get_libraries", undefined, { collectionKey }, fileKey)
      );
    }
  );

  server.tool(
    "import_library_asset",
    "Import a published component, component set, style or variable into the connected design file by its key, and return the imported object's id — design files only: refused in FigJam boards and Slides decks (list_files shows each file's editorType). Use the id to place an instance (e.g. with run_script: `(await figma.getNodeByIdAsync(id)).createInstance()`) or bind a variable. Requires the teamlibrary permission and a Figma plan with team libraries; without them the error says which is missing. When multiple files are connected, specify fileKey.",
    toolInputSchemas.import_library_asset.shape,
    async ({ kind, key, fileKey }): Promise<ToolResult> => {
      return renderResponse(() =>
        node.sendWithParams("import_library_asset", undefined, { kind, key }, fileKey)
      );
    }
  );

  server.tool(
    "search_design_system",
    "Search a NARROW slice of the design system — much narrower than Figma's own server: only components and component instances in the open design files (each file's current page, or every page with allPages: true), plus published variable collections. The Figma Plugin API cannot full-text search an organisation's published component libraries, so an empty result does NOT mean the component does not exist; retry with allPages: true, then ask the user to open the library file with the plugin and search there. Every open design file is searched at once unless files names some (by name or fileKey) — when many files are open, check their names with list_files and pass only the relevant ones; fileKey still searches exactly one file. FigJam boards and Slides decks are skipped. Each component appears once: fileKey and fileName say where the hit is, pointing at the original when an open file holds it, and alsoIn lists every other file it appears in with that file's node id. Each hit carries its kind, its key, and remote: true when it comes from a library. Only a remote hit's key is known to be importable with import_library_asset: a local component's key imports only if that component has been published, which the Plugin API cannot tell — in its own file, use its node id. Hits are ranked and capped at limit (default 50); total says how many matched when some were cut (when several files were searched it can be a lower bound, and the note then says 'at least'). files.searched and files.skipped say which files answered and why any did not; a file that failed does not fail the search. A file still searching when the relay stops waiting (allPages on a large file) is listed under jobs with its jobId, even when it is the only file: call get_job with that jobId for its hits instead of searching again. While the relay keeps the earlier call's job, a repeated requestKey answers from it and says duplicate: true; with fileKey it does so even while that file is disconnected. A repeat across several files is answered per connected file: for one that disconnected since, get_job with that requestKey and its fileKey returns its stored result. libraryError says why collections were skipped, and instanceError (instanceErrors, per file, when several were searched) why instances were skipped. allPages loads every page of every searched file first, which is slow on large files.",
    toolInputSchemas.search_design_system.shape,
    async ({ query, limit, allPages, requestKey, fileKey, files }): Promise<ToolResult> => {
      try {
        const result = await searchAcrossFiles(
          {
            // The fan-out pins each file's request to the session it was listed under.
            listFiles: async () => (await connectedFiles(true)).files,
            send: (params, key, options) =>
              node.sendWithParams("search_design_system", undefined, params, key, options),
          },
          { query, limit, allPages, requestKey, fileKey, files }
        );
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (err) {
        return {
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "create_sticky",
    "Create a FigJam sticky note. FigJam boards only — refused in design files and Slides; list_files shows each file's editorType. Set its text (or characters), name, wide shape (isWideWidth), and a parent section or frame — x/y are then relative to that parent. A bad parent creates nothing. Returns the new node's id, type, parentId, position and size. When multiple files are connected, specify fileKey.",
    createStickyShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(createStickyInput, args);
      if (!parsed.success) return parsed.error;
      const { fileKey, ...params } = parsed.data;
      return renderResponse(() => node.sendWithParams("create_sticky", undefined, params, fileKey));
    }
  );

  server.tool(
    "create_shape_with_text",
    "Create a FigJam shape with text inside it — the flowchart building block, with shapes such as SQUARE (default), DIAMOND, ELLIPSE and ENG_DATABASE. FigJam boards only — refused in design files and Slides; use create_shape for design files. Optional name, parent (x/y become relative to it), size (width and height together), rotation, fill and stroke colors and opacities, stroke weight, and the label's font family/style/size and text color. Anything that fails removes the shape again. Returns the new node's id, type, parentId, position and size; pass the id to create_connector to join shapes. When multiple files are connected, specify fileKey.",
    createShapeWithTextShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(createShapeWithTextInput, args);
      if (!parsed.success) return parsed.error;
      const { fileKey, ...params } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("create_shape_with_text", undefined, params, fileKey)
      );
    }
  );

  server.tool(
    "create_connector",
    "Draw a connector on a FigJam board, optionally labelled. FigJam boards only — refused in design files and Slides. Each end is either a node (startNodeId/endNodeId, with an optional side: startAnchor/endAnchor top, bottom, left, right or auto) — the connector attaches and follows it when it moves — or a free point (startX+startY/endX+endY), relative to the connector's parent. Endpoint nodes must exist on the page the connector goes to. Optional name, parent section or frame, stroke color and weight. Figma keeps a connector with a node end in the closest container its ends share, so with a parent the endpoint nodes must sit inside it; if Figma places the connector elsewhere, it is removed and the error names where it went. A failure removes the connector again. Returns the connector's id, type, parentId and the endpoint node ids. When multiple files are connected, specify fileKey.",
    createConnectorShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(createConnectorInput, args);
      if (!parsed.success) return parsed.error;
      const { fileKey, ...params } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("create_connector", undefined, params, fileKey)
      );
    }
  );

  server.tool(
    "create_section",
    "Create a section in a FigJam board or a design file. Refused in Slides. Sections group content on the canvas; move nodes into one with reparent_nodes, and wrap it around them with fit_to_content. Optional name, parent (x/y become relative to it), size (width and height together), background color and opacity, and sectionContentsHidden. A bad parent creates nothing. Returns the new node's id, type, parentId, position and size. When multiple files are connected, specify fileKey.",
    createSectionShape.shape,
    async (args): Promise<ToolResult> => {
      const parsed = parseToolInput(createSectionInput, args);
      if (!parsed.success) return parsed.error;
      const { fileKey, ...params } = parsed.data;
      return renderResponse(() =>
        node.sendWithParams("create_section", undefined, params, fileKey)
      );
    }
  );

  server.tool(
    "generate_diagram",
    "Render a strict subset of Mermaid as a native, editable diagram, on FigJam boards only (refused in design files and Slides) — four diagram types, refused with a line number outside the subset listed below. It draws shapes-with-text joined by connectors, placed to the right of the board's existing content. The subset: flowchart/graph (node shapes A[ ], A( ), A([ ]), A[[ ]], A[( )], A(( )), A{ }, A{{ }}, A[/ /], A[\\ \\], A[/ \\]; links -->, ---, -.->, ==>, --o, <-->, with -->|label| or -- label --> text; chains), sequenceDiagram (participant/actor [as Label], autonumber, messages ->>, -->>, ->, -->, -), --) — drawn with lifelines, one row per message), erDiagram (attribute blocks, relationships with crow's-foot cardinality) and stateDiagram-v2 ([*], transitions with labels, state \"…\" as X, X : description, <<choice>>, direction). Anything else — subgraphs, classDef/style, notes, loop/alt blocks, composite states, other diagram types — is refused with the line number and nothing is drawn; there is no approximate rendering. Limit 200 nodes and 400 edges per call. Runs as a job: if it answers `running` or `queued`, call get_job (listed there as render_diagram). Its progress (shapes and connectors drawn) may reach get_job only when drawing ends, since Figma delivers it only when the plugin pauses; a diagram within these limits is expected to finish well inside the wait limit. The result carries `changes`. When multiple files are connected, specify fileKey.",
    toolInputSchemas.generate_diagram.shape,
    async ({ mermaid, requestKey, fileKey }): Promise<ToolResult> => {
      let diagram;
      try {
        // Parse and lay out here, where a failing test can reach it; the
        // plugin only creates what it is handed.
        diagram = layoutDiagram(parseMermaid(mermaid));
      } catch (err) {
        return {
          content: [
            textBlock(
              `${err instanceof Error ? err.message : String(err)} Nothing was drawn. Fix the source and call generate_diagram again.`
            ),
          ],
          isError: true,
        };
      }
      return renderResponse(() =>
        node.sendWithParams("render_diagram", undefined, { diagram, requestKey }, fileKey)
      );
    }
  );

  server.tool(
    "get_code_connect_map",
    "Map Figma nodes to the components that implement them, read from the *.figma.ts files in this workspace — local files under version control, not Figma cloud records, matched by node id, so unlike Figma's own server it cannot match a library component from a file that consumes the library. Call it before writing code from a design: a mapped node should be implemented with the mapped component, not a new one. Map the COMPONENT or COMPONENT_SET, not an instance; get_design_context already resolves instances to their mappings. Ids listed under ambiguous are mapped in more than one Figma file and no real file key said which — they are mapped, so pass the file key from the file URL rather than writing a new component. Files the parser cannot read are listed under errors — a component there may be mapped even though it is missing from mappings.",
    toolInputSchemas.get_code_connect_map.shape,
    async ({ nodeIds, fileKey }): Promise<ToolResult> => {
      try {
        const index = await buildCodeConnectIndex(process.cwd());
        // One filter for both forms (codeConnectFilter's order). With no fileKey, the listing
        // keeps every mapping; a fileKey that matches no file says so and lists nothing.
        const { filter, files } =
          fileKey === undefined && !nodeIds?.length
            ? { filter: {} as CodeConnectFilter, files: [] as ConnectedFile[] }
            : await resolveCodeConnectFilter(node, port, fileKey, index);
        const open =
          files.length > 0
            ? `Connected files: ${files.map((f) => `"${f.fileName}" (fileKey: ${f.fileKey})`).join(", ")}.`
            : "No files are connected.";
        // A filter that scopes nothing answers in the same JSON envelope callers parse (empty
        // mappings, plus why in `filter`), with the guidance as a second, plain block. It never
        // widens to every mapping.
        const scopesNothing = (
          filterStatus: {
            status: "no-match" | "needs-url-key" | "unknown-session";
            file?: ConnectedFile;
          },
          guidance: string
        ): ToolResult => ({
          content: [
            textBlock(
              JSON.stringify(
                {
                  mappings: [],
                  // The same fields a lookup of this form answers: with nodeIds, `unmapped` too.
                  ...(nodeIds?.length ? { unmapped: [] } : {}),
                  filter: { ...filterStatus, requested: fileKey },
                  filesScanned: index.filesScanned,
                  errors: index.errors,
                },
                null,
                2
              )
            ),
            textBlock(guidance),
          ],
        });
        if (filter.unmatched) {
          return scopesNothing(
            { status: "no-match" },
            `No file matches ${JSON.stringify(fileKey)}, so no mappings were looked up: it is not a key the workspace's mappings use, a connected file's key or name, or a Figma file key. ${open} Pass a key from list_files, the key from the file's URL, or leave fileKey out to list every mapping.`
          );
        }
        // A relay-made key (`relay-…`, `…-w…`, `unsaved-…`) names a relay connection, not a
        // Figma file, so it cannot scope the lookup; reading it as "no filter" would list every
        // file's mappings.
        if (filter.session) {
          const file = `"${filter.session.fileName}" (fileKey: ${filter.session.fileKey})`;
          return scopesNothing(
            {
              status: "needs-url-key",
              file: { fileKey: filter.session.fileKey, fileName: filter.session.fileName },
            },
            `${JSON.stringify(fileKey)} reaches ${file}, which the relay knows only by a session key, not a Figma file key, so no mappings were looked up. Pass the key from the file's URL (the part after /design/, from Share → Copy link) to scope the lookup, or leave fileKey out to list every mapping. ${open}`
          );
        }
        if (filter.goneSession) {
          return scopesNothing(
            { status: "needs-url-key" },
            `${JSON.stringify(fileKey)} is the relay's key (a session, relay- or -w key) for a file that is no longer connected, and such a key is not a Figma file key, so no mappings were looked up. Pass the key from the file's URL (the part after /design/, from Share → Copy link), or leave fileKey out to list every mapping. ${open}`
          );
        }
        // Session-shaped, but not open and not a departure the relay knows of: it cannot tell a
        // closed session from a file that is not open, so it says so and guesses nothing.
        if (filter.unknownSession) {
          return scopesNothing(
            { status: "unknown-session" },
            `${JSON.stringify(fileKey)} looks like a key the relay made (a session, relay- or -w key), but no open file has that key or name and the relay has no record of it closing: it may be a session that has closed, or a file that is not open. No mappings were looked up. Pass the key from the file's URL (the part after /design/), or check list_files for the file's current key. ${open}`
          );
        }
        const key = filter.key;
        const result = nodeIds?.length
          ? selectMappings(index, nodeIds, key)
          : { mappings: mappingsForFile(index, key) };
        return {
          content: [
            textBlock(
              JSON.stringify(
                { ...result, filesScanned: index.filesScanned, errors: index.errors },
                null,
                2
              )
            ),
          ],
        };
      } catch (err) {
        return {
          content: [textBlock(err instanceof Error ? err.message : String(err))],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_code_connect_suggestions",
    "Propose Code Connect mappings by matching Figma component names against the components exported from this workspace's source files — name matching only, so treat every candidate as a proposal and read its evidence before accepting it. Never writes; accept a candidate with add_code_connect_map. A variant is matched through its component set. Components that already have a mapping are reported as mappedTo instead of re-suggested. When multiple files are connected, specify fileKey.",
    toolInputSchemas.get_code_connect_suggestions.shape,
    async ({ nodeIds, fileKey }): Promise<ToolResult> => {
      try {
        const root = process.cwd();
        const [index, exported] = await Promise.all([
          buildCodeConnectIndex(root),
          findExportedComponents(root),
        ]);

        // Every node after the first goes exactly to the file that answered the first.
        const sender = sameFileSender(
          (requestType, ids, params, key, options) =>
            node.sendWithParams(requestType, ids, params, key, options),
          fileKey
        );
        // The mapping scope comes from the FIRST request, answer or error, and holds for the
        // whole batch. Later requests go exactly to that file, so they report `matchedBy: key`,
        // and the file may have been renamed by then: re-deriving the scope from them could turn
        // a rejected name into a lookup by node id alone.
        let scope: ReturnType<typeof answeringCodeConnectScope> | undefined;
        const decideScope = (file: Partial<FileIdentity> | undefined): void => {
          scope ??= answeringCodeConnectScope(
            file?.fileKey,
            fileKey,
            index,
            file?.fileName,
            file?.matchedBy
          );
        };
        const results: Array<Record<string, unknown>> = [];
        let answeredNodes = 0;
        for (const id of nodeIds) {
          let response: BridgeResponse;
          try {
            response = await sender.sendWithParams("get_context_for_code_connect", [id]);
          } catch (err) {
            decideScope(fileOfError(err));
            results.push({ nodeId: id, error: err instanceof Error ? err.message : String(err) });
            continue;
          }
          decideScope(response);
          if (response.error) {
            results.push({ nodeId: id, error: response.error });
            continue;
          }
          answeredNodes += 1;
          const component = response.data as { id: string; name?: string };
          const name = component.name ?? "";
          // A name rejected as a key skips the lookup: by id alone it could claim another
          // file's mapping.
          const existing = scope?.rejected ? undefined : index.lookup(component.id, scope?.key);
          results.push(
            existing
              ? { nodeId: id, target: component.id, name, mappedTo: existing }
              : {
                  nodeId: id,
                  target: component.id,
                  name,
                  candidates: scoreCandidates(name, exported),
                }
          );
        }

        return {
          content: appendNotice(
            [
              textBlock(
                JSON.stringify(
                  { suggestions: results, exportsScanned: exported.length, errors: index.errors },
                  null,
                  2
                )
              ),
            ],
            sender.notice
          ),
          // Every node failed: an error, still with each node's reason. Partial success is not.
          ...(answeredNodes === 0 && nodeIds.length > 0 ? { isError: true } : {}),
        };
      } catch (err) {
        return {
          content: [textBlock(err instanceof Error ? err.message : String(err))],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "add_code_connect_map",
    "Writes a local *.figma.tsx file in this workspace that maps a Figma component to a code component — unlike Figma's own server it publishes nothing to Figma, so commit the file to share the mapping. Creates the file or extends an existing one, and refuses a node that is already mapped anywhere in the workspace. Props are stubbed as figma.string(...) for you to refine. The file must live inside the MCP server working directory. Needs the plugin open in the file, to confirm the node is a component, and the Figma file key — pass figmaFileKey when list_files shows a relay-… or unsaved-… key. When multiple files are connected, specify fileKey exactly as list_files shows it now; a stale key or a file name is refused.",
    toolInputSchemas.add_code_connect_map.shape,
    async ({
      nodeId,
      component,
      importPath,
      file,
      props,
      figmaFileKey,
      fileKey,
    }): Promise<ToolResult> => {
      try {
        // Map the component the plugin confirms — the set, for a variant. The answer becomes a
        // workspace file, so a fileKey must name a file connected right now: a guessed relaunch
        // could pair another file's component with this figmaFileKey.
        const response = await node.sendWithParams(
          "get_context_for_code_connect",
          [nodeId],
          undefined,
          fileKey,
          fileKey ? { exact: true } : {}
        );
        if (response.error) throw new Error(response.error);
        const lookupNotice = response.notice;
        const target = response.data as { id: string; name?: string };

        // The answer becomes a workspace file, so it must say which file and plugin session
        // gave it, and, for a fileKey given, that it is exactly that file.
        const unconfirmed = unconfirmedAnswer(fileKey, response);
        if (unconfirmed) throw new Error(`${unconfirmed} Nothing was written.`);

        // Picked after the plugin confirmed the component, from the file that answered.
        const key =
          figmaFileKey ??
          answeringCodeConnectKey(
            response.fileKey,
            fileKey,
            await buildCodeConnectIndex(process.cwd()),
            response.fileName,
            response.matchedBy
          );
        if (!key) {
          throw new Error(
            "The mapping URL needs the Figma file key, and the plugin cannot read it (Figma only exposes it to private plugins). " +
              "Pass figmaFileKey — the part after /design/ in the file's URL (Share → Copy link)."
          );
        }

        const slug = encodeURIComponent((target.name ?? "").replace(/\s+/g, "-"));
        const url = `https://www.figma.com/design/${key}/${slug}?node-id=${target.id.replace(":", "-")}`;
        const result = await writeMapping(process.cwd(), {
          component,
          importPath,
          url,
          props: props ?? [],
          file,
        });
        return {
          content: appendNotice(
            [
              textBlock(
                JSON.stringify({
                  ...result,
                  nodeId: target.id,
                  url,
                  note: "Local file only — commit it to share the mapping.",
                })
              ),
            ],
            lookupNotice
          ),
        };
      } catch (err) {
        return {
          content: [textBlock(err instanceof Error ? err.message : String(err))],
          isError: true,
        };
      }
    }
  );
}

/**
 * What `get_code_connect_map`'s fileKey filter resolves to, reading only the local index (see
 * `codeConnectFilter` for the order; never a relay-made key), with the connected files it was
 * resolved against. Plugin-backed tools use the answering file's key instead
 * (`answeringCodeConnectKey`).
 * @param node - The node coordinator, for the connected-file list.
 * @param port - The port used for follower-to-leader HTTP calls.
 * @param fileKey - The key the caller passed, if any.
 * @param index - The workspace's mappings: a key they use wins before any name match.
 */
async function resolveCodeConnectFilter(
  node: Node,
  port: number,
  fileKey: string | undefined,
  index: Pick<CodeConnectIndex, "mappings">
): Promise<{ filter: CodeConnectFilter; files: ConnectedFile[] }> {
  let files: ConnectedFile[] = [];
  // The bridge's own departure record: the same one it refuses a departed key with.
  let departed: string[] = [];
  try {
    const local = node.listConnectedFiles();
    if (local) {
      files = local;
      departed = node.departedKeys() ?? [];
    } else {
      const listed = await new Follower(`http://${LOOPBACK_HOST}:${port}`).listFiles();
      files = listed.files;
      departed = listed.departedKeys ?? [];
    }
  } catch {
    // No connection list: the filter can still match the index or a key's shape.
  }
  return { filter: codeConnectFilter(fileKey, files, index, new Set(departed)), files };
}

/**
 * Saves screenshots for multiple nodes to the local filesystem in batch.
 * @param sender - Sender that forwards get_screenshot requests to the plugin.
 * @param items - Screenshot save operations to execute.
 * @param format - Default export format override.
 * @param scale - Default export scale override for raster formats.
 * @param clip - Default clipping override for saved screenshots.
 * @returns Aggregate result with per-item outcomes.
 */
export async function executeSaveScreenshots(
  sender: ScreenshotSender,
  items: SaveScreenshotItemInput[],
  format?: ExportFormat,
  scale?: number,
  clip?: boolean
): Promise<{
  total: number;
  succeeded: number;
  failed: number;
  hasErrors: boolean;
  results: SaveScreenshotItemResult[];
}> {
  const results: SaveScreenshotItemResult[] = [];

  for (const [index, item] of items.entries()) {
    const result = await saveScreenshotItemToFile(
      sender,
      item,
      index,
      process.cwd(),
      format,
      scale,
      clip
    );
    results.push(result);
  }

  const succeeded = results.filter((r) => r.success).length;
  const failed = results.length - succeeded;

  return {
    total: results.length,
    succeeded,
    failed,
    hasErrors: failed > 0,
    results,
  };
}

/**
 * Wraps a bridge call and converts the result into a tool result.
 * @param fn - Bridge call to execute.
 * @param fields - Optional keys to keep in the reply; applied here, after the plugin answers.
 * @returns Tool result with the bridge response or an error message.
 */
async function renderResponse(
  fn: () => Promise<BridgeResponse>,
  fields?: readonly string[]
): Promise<ToolResult> {
  try {
    const resp = await fn();
    if (resp.error) {
      return {
        content: [{ type: "text", text: resp.error }],
        isError: true,
      };
    }
    if (!fields) {
      return { content: appendNotice([textBlock(JSON.stringify(resp.data))], resp.notice) };
    }
    // A paged reply is filtered node by node, so its cursor and joining keys survive.
    const paged = isPagedReply(resp.data) ? resp.data : undefined;
    const picked = paged ? pickPagedFields(paged, fields) : pickFields(resp.data, fields);
    const blocks = [textBlock(JSON.stringify(picked.value))];
    if (!picked.matched)
      blocks.push(textBlock(noMatchHint(paged ? paged.nodes[0]?.node : resp.data)));
    return { content: appendNotice(blocks, resp.notice) };
  } catch (err) {
    return {
      content: [
        {
          type: "text",
          text: err instanceof Error ? err.message : String(err),
        },
      ],
      isError: true,
    };
  }
}

/**
 * Parses raw tool arguments with a Zod schema and returns a typed result or a tool error.
 * @param schema - Zod schema to validate against.
 * @param args - Raw arguments from the MCP client.
 * @returns Parsed data on success, or an error tool result on failure.
 */
function parseToolInput<T>(
  // Input type is left open so transforming schemas (whose output differs from
  // their input, e.g. the alias-normalising set_* inputs) can be passed in.
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  args: unknown
): { success: true; data: T } | { success: false; error: ToolResult } {
  const result = schema.safeParse(args);
  if (result.success) {
    return { success: true, data: result.data };
  }

  return {
    success: false,
    error: {
      content: [{ type: "text", text: describeIssue(result.error.issues[0]) }],
      isError: true,
    },
  };
}

/**
 * Resolves an output path relative to the workspace and ensures it stays inside it.
 * @param outputPath - Relative or absolute output path.
 * @param workspaceRoot - Root directory that must contain the resolved path.
 * @returns Absolute path inside the workspace root.
 */
function resolveAndValidateOutputPath(
  outputPath: string,
  workspaceRoot: string,
  label = "outputPath"
): Promise<string> {
  return resolveWorkspacePath(workspaceRoot, outputPath, label);
}

/**
 * Refuses an output path that already holds a file or folder, before any work is done.
 * The `wx` write stays the final guard against a race.
 */
async function assertOutputPathFree(outputPath: string, label: string): Promise<void> {
  const existing = await stat(outputPath).catch(() => undefined);
  if (!existing) return;
  if (existing.isDirectory()) {
    throw new Error(
      `${label} must name a file, such as out/result.webp; ${outputPath} is a folder.`
    );
  }
  throw new Error(
    `File already exists at ${label}: ${outputPath}. Choose a new file name or delete the old file first.`
  );
}

/**
 * Reads and parses an html-figma layer-tree JSON file from inside the
 * workspace root. Mirrors the local-path rules of loadImageSourceAsBase64.
 * The file may be up to 80 MB, of which at most 16 MB may be anything but image data URLs:
 * the serializer embeds same-origin images, and those count against the image budget instead.
 * @param source - JSON file path (absolute or relative to the workspace root).
 * @param workspaceRoot - The MCP server working directory.
 * @returns The parsed layer tree (root LayerNode) and the SHA-256 (hex) of the file's bytes.
 */
async function loadLayersJson(
  source: string,
  workspaceRoot: string
): Promise<{ root: Record<string, unknown>; sha256: string }> {
  const resolvedRoot = await realpath(path.resolve(workspaceRoot));
  const lexicalPath = path.resolve(resolvedRoot, source);
  // Resolve symlinks before the containment check — a workspace-local symlink
  // must not be able to point the read outside the working directory.
  let resolvedPath: string;
  try {
    resolvedPath = await realpath(lexicalPath);
  } catch {
    throw new Error(`Layers source not found: ${source}`);
  }
  if (!isInsideWorkspace(resolvedRoot, resolvedPath)) {
    throw new Error(
      `layers source must be inside the MCP server working directory: ${resolvedRoot}`
    );
  }
  // Check the size before reading so an oversized file is rejected without
  // allocating its contents.
  const info = await stat(resolvedPath);
  if (!info.isFile()) {
    throw new Error(`Layers source is not a regular file: ${source}`);
  }
  if (info.size > MAX_LAYERS_FILE_BYTES) throw new Error(layersFileRefusal(info.size));
  const bytes = await readFile(resolvedPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error(`Layers source is not valid JSON: ${source}`);
  }
  // htmlToFigma() returns a single root LayerNode; tolerate a one-element array.
  const root = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!root || typeof root !== "object" || typeof (root as { type?: unknown }).type !== "string") {
    throw new Error(
      "Layers JSON must be an html-figma LayerNode tree (object with a `type` field)"
    );
  }
  const dataBytes = bytes.length - imageDataUrlChars(root);
  if (dataBytes > MAX_LAYERS_DATA_BYTES) {
    throw new Error(layersDataRefusal(bytes.length, dataBytes));
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { root: root as Record<string, unknown>, sha256 };
}

/**
 * Loads an import_html_layers source and its images: the layer tree as the plugin should get it
 * (every image fill carrying bytes, or removed), what the relay left out, and the SHA-256 of the
 * file as it was read (the call's identity for requestKey dedupe, whatever the images did).
 */
export async function loadHtmlImport(
  source: string,
  workspaceRoot: string,
  deps: {
    runner: Pick<ImageRunner, "run">;
    fetchImage?: (url: string) => Promise<Uint8Array>;
  }
): Promise<{ layers: Record<string, unknown>; images: HtmlImageReport; sourceSha256: string }> {
  const { root: layers, sha256: sourceSha256 } = await loadLayersJson(source, workspaceRoot);
  const depth = htmlLayerDepth(layers);
  if (depth > MAX_HTML_LAYER_DEPTH) throw new Error(htmlDepthRefusal(depth));
  const images = await resolveHtmlImages(layers, { workspaceRoot, ...deps });
  return { layers, images, sourceSha256 };
}

/** The plugin's structured `code` for a hash Figma no longer knows (nothing was edited). */
const IMAGE_MISSING = "image-missing" as const;

/**
 * A plugin from before `targetNodeId` ignores it and makes a new rectangle. Versions are checked
 * before sending (`unsupportedRefusal`); this is the last guard, for a plugin that reported a
 * wrong version. When a target was asked for, the answer must describe that node; otherwise say
 * what was left behind.
 */
function refuseStrayRectangle(
  params: Record<string, unknown>,
  resp: BridgeResponse
): BridgeResponse {
  const target = params.targetNodeId;
  if (typeof target !== "string" || resp.error) return resp;
  const data = resp.data as { nodeId?: unknown; nodeType?: unknown } | undefined;
  if (typeof data?.nodeType === "string" && data.nodeId === target) return resp;
  const stray = typeof data?.nodeId === "string" ? data.nodeId : "unknown";
  return {
    ...resp,
    error: `This file's relay plugin is too old to fill an existing layer, so it created a new rectangle (${stray}) instead of filling ${target}. Delete that rectangle, then relaunch or update the relay plugin in Figma and try again.`,
  };
}

/**
 * Most passes create_image makes before sending its own bytes: waits for another call's upload
 * and hash placements together. Every pass awaits real work (an upload or a placement).
 */
const MAX_HASH_PASSES = 6;

/** Added to a hash placement's error when the relay can't tell whether Figma placed it. */
const UNKNOWN_IMAGE_OUTCOME =
  "The image may or may not have been placed: the call reached the relay, but no answer came back from Figma, so the bytes were not sent again. Before retrying, check the target (get_node on targetNodeId, or get_screenshot of the parent or page) so a retry doesn't add a second image.";

/**
 * Send create_image, uploading the source at most once per file. A cached hash goes without
 * bytes. The bytes follow only after a refusal made before anything was edited: the plugin's
 * `image-missing` (it no longer has the image) or a leader's validation refusal. A plugin's other
 * errors are its answer; a timeout or lost connection leaves the outcome unknown, and the answer
 * says to look before retrying. A plain upload's result is unchanged; a reused one adds
 * `reused`, and a shrunk one adds `originalSize` and `finalSize`. The shrink runs at most once
 * per call, and a cached entry remembers the sizes, so a hit repeats the oversize rules without
 * any helper work.
 *
 * `scope` is the connected file the call reaches, when its plugin and leader take hashes
 * (`supportsFeature`); without one the call sends bytes and stores nothing. Calls for the same
 * scope and source at the same time share one upload: the others wait for its hash.
 *
 * The hash try is sent unrecorded, and its outcome recorded once (`recordOutcome`), so a call
 * counts once in the history however many sends it took; a bytes send is recorded by the relay.
 */
async function sendImage(
  node: Node,
  state: { cache: ImageCache; uploads: Map<string, Promise<void>> },
  image: ResolvedImageSource,
  scope: string | undefined,
  fileKey: string | undefined,
  params: Record<string, unknown>,
  opts: { downscale: boolean; runner: Pick<ImageRunner, "run"> }
): Promise<BridgeResponse> {
  const { cache, uploads } = state;
  // The shrunk bytes, made once: a resend reuses them.
  let prepared: ReturnType<typeof prepareImage> | undefined;
  const prepare = () => (prepared ??= prepareImage(image, opts));
  const remember = async (
    resp: BridgeResponse,
    resize: ImageResize | undefined,
    reused?: boolean
  ): Promise<BridgeResponse> => {
    const hash = (resp.data as { imageHash?: unknown } | undefined)?.imageHash;
    if (typeof hash === "string" && hash.length > 0 && scope !== undefined) {
      cache.set(scope, image.key, hash, resize);
    }
    if (!resp.data || typeof resp.data !== "object") return resp;
    if (reused === undefined && !resize) return resp;
    return {
      ...resp,
      data: {
        ...(resp.data as object),
        ...(reused === undefined ? {} : { reused }),
        ...resize,
      },
    };
  };
  const upload = async (reused?: boolean) => {
    const { base64, resize } = await prepare();
    return remember(
      await node.sendWithParams(
        "create_image",
        undefined,
        { ...params, imageBase64: base64 },
        fileKey
      ),
      resize,
      reused
    );
  };

  if (scope === undefined) return upload();
  const inFlight = `${scope}\n${image.key}`;
  // The one upload in flight for this image and file: other calls wait for its hash. If it
  // fails, the first caller to wake uploads next and the rest wait for that one.
  const leadUpload = async (reused?: boolean): Promise<BridgeResponse> => {
    let done!: () => void;
    uploads.set(inFlight, new Promise<void>((resolve) => (done = resolve)));
    try {
      return await upload(reused);
    } finally {
      uploads.delete(inFlight);
      done();
    }
  };

  // Each pass first waits for any upload of this image to this file in flight (a real wait, so
  // the loop never spins), then places the cached hash. Figma's `image-missing` code (never the
  // text, which a routing notice can contain) drops that cache entry, by its generation, not
  // its hash: a refresh can bring the same hash back as a new entry. The next pass then waits
  // for the shared refresh, or leads it.
  let failed: number | undefined;
  for (let pass = 0; pass < MAX_HASH_PASSES; pass++) {
    const pending = uploads.get(inFlight);
    if (pending) {
      await pending;
      continue;
    }
    const entry = cache.entry(scope, image.key);
    // Nothing cached, or only the entry Figma lost: lead the upload. Checked and claimed with
    // no await between, so exactly one waiting call leads and the rest wait for it.
    if (entry === undefined || entry.generation === failed) {
      return leadUpload(failed === undefined ? undefined : false);
    }
    // Only a shrunk upload has sizes stored. An image that fit as it was can't break the rules.
    if (entry.resize && !opts.downscale) throw oversizeRefusal(entry.resize.originalSize, false);
    const placed = await placeHash(entry.hash, entry.resize);
    if (placed !== IMAGE_MISSING) return placed;
    cache.forgetEntry(scope, image.key, entry.generation);
    failed = entry.generation;
  }
  // The passes ran out (refreshes kept going missing): send the bytes ourselves.
  return upload(false);

  /**
   * One hash placement, sent unrecorded: its outcome is recorded once here, or by the bytes send
   * that follows a refusal made before any edit (`image-missing`, or a validation refusal).
   */
  async function placeHash(
    hash: string,
    stored: ImageResize | undefined
  ): Promise<BridgeResponse | typeof IMAGE_MISSING> {
    // A leader returns a plugin's answer and throws its own errors (tagged with their kind); a
    // follower throws both, the leader's own tagged and the plugin's not.
    let resp: BridgeResponse;
    try {
      resp = await node.sendWithParams(
        "create_image",
        undefined,
        { ...params, imageHash: hash },
        fileKey,
        { record: false }
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const { errorKind: kind, code } = (err ?? {}) as { errorKind?: unknown; code?: unknown };
      if (code === IMAGE_MISSING) return IMAGE_MISSING;
      // Refused before dispatch (a plugin too old for hashes): the bytes get one try.
      if (kind === "validation") return upload(false);
      if (kind === "timeout" || kind === "not-connected") {
        recordOutcome(message, { errorKind: kind });
        throw new Error(`${message}\n\n${UNKNOWN_IMAGE_OUTCOME}`);
      }
      // A follower's copy of the plugin's own answer, or a relay error of another kind.
      recordOutcome(
        message,
        typeof kind === "string" ? { errorKind: kind as ErrorKind } : undefined
      );
      throw err;
    }
    if (resp.error !== undefined && resp.code === IMAGE_MISSING) return IMAGE_MISSING;
    // The plugin's answer, success or not: the call's outcome.
    recordOutcome(resp.error);
    return resp.error ? resp : remember(resp, stored, true);
  }
}

/**
 * Infers an export format from a file path extension.
 * @param outputPath - Output file path.
 * @returns Export format, or null if the extension is unrecognized.
 */
function inferFormatFromPath(outputPath: string): ExportFormat | null {
  const ext = path.extname(outputPath).toLowerCase();
  switch (ext) {
    case ".png":
      return "PNG";
    case ".svg":
      return "SVG";
    case ".jpg":
    case ".jpeg":
      return "JPG";
    case ".pdf":
      return "PDF";
    default:
      return null;
  }
}

/**
 * Resolves the final export format, ensuring it does not conflict with the file extension.
 * @param format - Explicitly requested format.
 * @param inferredFormat - Format inferred from the output path extension.
 * @returns Resolved export format.
 */
function resolveExportFormat(
  format: ExportFormat | undefined,
  inferredFormat: ExportFormat | null
): ExportFormat {
  if (format && inferredFormat && format !== inferredFormat) {
    throw new Error(`format ${format} conflicts with outputPath extension (${inferredFormat})`);
  }
  return format ?? inferredFormat ?? "PNG";
}

/**
 * Extracts and validates the first screenshot export from plugin response data.
 * @param data - Plugin response payload.
 * @returns Validated screenshot export object.
 */
function getSingleScreenshotExport(data: unknown): ScreenshotExport {
  if (!data || typeof data !== "object") {
    throw new Error("Invalid screenshot response from plugin");
  }

  const exports = (data as { exports?: unknown }).exports;
  if (!Array.isArray(exports) || exports.length === 0) {
    throw new Error("No screenshot export returned by plugin");
  }

  const first = exports[0];
  if (
    !first ||
    typeof first !== "object" ||
    typeof (first as { nodeId?: unknown }).nodeId !== "string" ||
    typeof (first as { nodeName?: unknown }).nodeName !== "string" ||
    typeof (first as { base64?: unknown }).base64 !== "string" ||
    typeof (first as { width?: unknown }).width !== "number" ||
    typeof (first as { height?: unknown }).height !== "number"
  ) {
    throw new Error("Malformed screenshot export payload");
  }

  const screenshot = first as ScreenshotExport;
  return screenshot;
}

/**
 * Saves a single screenshot item to the local filesystem.
 * @param sender - Sender that forwards get_screenshot requests to the plugin.
 * @param item - Screenshot save request.
 * @param index - Index of this item in the batch.
 * @param workspaceRoot - Root directory for resolving output paths.
 * @param defaultFormat - Default export format override.
 * @param defaultScale - Default export scale override.
 * @param defaultClip - Default clipping override.
 * @returns Result of the save operation.
 */
async function saveScreenshotItemToFile(
  sender: ScreenshotSender,
  item: SaveScreenshotItemInput,
  index: number,
  workspaceRoot: string,
  defaultFormat?: ExportFormat,
  defaultScale?: number,
  defaultClip?: boolean
): Promise<SaveScreenshotItemResult> {
  let resolvedOutputPath = item.outputPath;

  try {
    resolvedOutputPath = await resolveAndValidateOutputPath(item.outputPath, workspaceRoot);
    const inferredFormat = inferFormatFromPath(resolvedOutputPath);
    const resolvedFormat = resolveExportFormat(item.format ?? defaultFormat, inferredFormat);
    const resolvedScale = resolveScale(item.scale, defaultScale);
    const resolvedClip = item.clip ?? defaultClip;

    const params: Record<string, unknown> = { format: resolvedFormat };
    if (resolvedScale !== undefined) {
      params.scale = resolvedScale;
    }
    if (resolvedClip !== undefined) {
      params.clip = resolvedClip;
    }

    const resp = await sender.sendWithParams("get_screenshot", [item.nodeId], params);
    if (resp.error) {
      throw new Error(resp.error);
    }

    const screenshotExport = getSingleScreenshotExport(resp.data);
    // The plugin call can take minutes; revalidate before creating directories.
    await resolveAndValidateOutputPath(resolvedOutputPath, workspaceRoot);
    const bytesWritten = await writeBase64ToFile(
      screenshotExport.base64,
      resolvedOutputPath,
      item.overwrite ?? false
    );

    return {
      index,
      nodeId: screenshotExport.nodeId,
      nodeName: screenshotExport.nodeName,
      outputPath: resolvedOutputPath,
      format: resolvedFormat,
      width: screenshotExport.width,
      height: screenshotExport.height,
      bytesWritten,
      success: true,
    };
  } catch (err) {
    return {
      index,
      nodeId: item.nodeId,
      outputPath: resolvedOutputPath,
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Writes base64-encoded bytes to a file, creating parent directories as needed.
 * @param base64 - Base64-encoded file contents.
 * @param outputPath - Destination file path, already checked to be inside the workspace.
 * @param overwrite - Replace an existing file instead of failing.
 * @returns Number of bytes written.
 */
async function writeBase64ToFile(
  base64: string,
  outputPath: string,
  overwrite: boolean
): Promise<number> {
  const bytes = Buffer.from(base64, "base64");
  return overwrite ? replaceFile(bytes, outputPath) : writeBytesToFile(bytes, outputPath);
}

/**
 * Writes bytes to a file, replacing one already there. The bytes land in a temporary file beside
 * it first, so a failed write leaves the old file whole; the rename swaps the name itself, so a
 * link at the destination is replaced, never written through.
 */
async function replaceFile(bytes: Uint8Array, outputPath: string): Promise<number> {
  const existing = await stat(outputPath).catch(() => undefined);
  if (existing?.isDirectory()) {
    throw new Error(
      `outputPath must name a file, such as out/result.png; ${outputPath} is a folder.`
    );
  }
  const folder = path.dirname(outputPath);
  await mkdir(folder, { recursive: true });
  const temp = path.join(folder, `.${path.basename(outputPath)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, bytes, { flag: "wx" });
    await rename(temp, outputPath);
  } catch (err) {
    await unlink(temp).catch(() => {});
    throw err;
  }
  return bytes.length;
}

/**
 * Writes bytes to a new file, creating parent directories as needed. An existing file is never
 * overwritten.
 * @param bytes - File contents.
 * @param outputPath - Destination file path.
 * @param label - Parameter name used in the "already exists" error.
 * @returns Number of bytes written.
 */
async function writeBytesToFile(
  bytes: Uint8Array,
  outputPath: string,
  label?: string
): Promise<number> {
  await mkdir(path.dirname(outputPath), { recursive: true });
  try {
    await writeFile(outputPath, bytes, { flag: "wx" });
  } catch (err) {
    if (isNodeError(err) && err.code === "EEXIST") {
      throw new Error(
        label
          ? `File already exists at ${label}: ${outputPath}. Choose a new file name or delete the old file first.`
          : `File already exists at outputPath: ${outputPath}. Pass overwrite: true to replace it.`
      );
    }
    throw err;
  }
  return bytes.length;
}

/**
 * Writes one fitted screenshot into the working directory, never over an existing file: a taken
 * name gets `-2`, `-3` and so on before the extension.
 * @returns The path actually written.
 */
export async function writeScreenshotFile(file: string, bytes: Uint8Array): Promise<string> {
  const ext = path.extname(file);
  const stem = file.slice(0, file.length - ext.length);
  for (let attempt = 1; attempt <= 1000; attempt++) {
    const candidate = attempt === 1 ? file : `${stem}-${attempt}${ext}`;
    const safe = await resolveWorkspacePath(process.cwd(), candidate, "screenshot file");
    await mkdir(path.dirname(safe), { recursive: true });
    try {
      await writeFile(safe, bytes, { flag: "wx" });
      return safe;
    } catch (err) {
      if (!(isNodeError(err) && (err as NodeJS.ErrnoException).code === "EEXIST")) throw err;
    }
  }
  throw new Error(`Every numbered name for ${file} is already taken.`);
}

/**
 * Resolves the effective screenshot scale from item and default values.
 * @param itemScale - Scale specified for the item.
 * @param defaultScale - Default scale for the batch.
 * @returns Positive scale value, or undefined if not applicable.
 */
function resolveScale(itemScale?: number, defaultScale?: number): number | undefined {
  const resolvedScale = itemScale ?? defaultScale;
  if (resolvedScale === undefined || resolvedScale <= 0) {
    return undefined;
  }
  return resolvedScale;
}

/**
 * Type guard that checks whether a value is a NodeJS error with an optional code.
 * @param err - Value to check.
 * @returns True when the value is an Error instance.
 */
function isNodeError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error;
}
