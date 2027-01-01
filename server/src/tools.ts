import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import path from "node:path";
import type { z } from "zod";
import { localErrorKind, recordingServer, recordOutcome, trackedNode } from "./call-record.js";
import {
  addCodeConnectMap,
  getCodeConnectMap,
  getCodeConnectSuggestions,
} from "./code-connect/tools.js";
import { appendNotice, errorResult, textBlock, textResult, type ToolResult } from "./content.js";
import { ImageSender } from "./create-image.js";
import { getDesignContext } from "./design-context.js";
import { isPagedReply, noMatchHint, pickFields, pickPagedFields } from "./fields.js";
import { Follower } from "./follower.js";
import { loadHtmlImport } from "./html-images.js";
import { buildRelayReport } from "./html-report.js";
import { resolveImageSource } from "./image-cache.js";
import { fetchImageBytes } from "./image-fetch.js";
import { prepareImage } from "./image-prepare.js";
import { imageRunner, type ImageRunner } from "./image-runner.js";
import { canonicalParamsHash, RELAY_PARAMS_HASH, resolveWaitLimit } from "./jobs.js";
import { layoutDiagram } from "./mermaid/layout.js";
import { parseMermaid } from "./mermaid/parse.js";
import type { Node } from "./node.js";
import { processImage } from "./process-image.js";
import { followUpBlocker, sameFileSender, type FileSender } from "./same-file.js";
import { executeSaveScreenshots, writeScreenshotFile } from "./save-files.js";
import { describeIssue, shapeOf, toolInputSchemas, type ToolName } from "./schema.js";
import {
  IMAGE_BYTES_BUDGET,
  screenshotResult,
  type ScreenshotExport,
  type ShrinkImage,
  type SizedImage,
} from "./screenshot-result.js";
import { scriptPictures } from "./script-screenshot.js";
import { searchAcrossFiles } from "./search/index.js";
import { loadSvgSource } from "./svg.js";
import { TOOL_DESCRIPTIONS } from "./tool-descriptions.js";
import { compact, errorText, LOOPBACK_HOST, NO_STORED_JOB_CODE } from "./types.js";
import { RUN_SCRIPT_FONTS } from "./types.js";
import type { BridgeResponse, ConnectedFile, ListedFile } from "./types.js";
import { VERSION } from "./version.js";
import {
  hasImageTable,
  supportsFeature,
  unsupportedRefusal,
  versionSummary,
  type RelayFeature,
  type RelayTarget,
} from "./versions.js";

type Params = Record<string, unknown>;
type Handlers = {
  [T in ToolName]?: (input: z.output<(typeof toolInputSchemas)[T]>) => Promise<ToolResult>;
};

/** Seams for the image helper, web image downloads and the file listing. */
export interface ToolDeps {
  imageRunner?: Pick<ImageRunner, "run" | "reserve">;
  fetchImage?: (url: string) => Promise<Uint8Array>;
  listFiles?: () => Promise<Listing>;
}

interface Listing {
  files: ListedFile[];
  serverVersion?: string;
  departedKeys?: string[];
}

/** A plugin's answer as a tool result, trimmed to `fields` when given. */
function renderResponse(resp: BridgeResponse, fields?: readonly string[]): ToolResult {
  const { data, error, notice } = resp;
  if (error) return errorResult(error);
  if (!fields) return { content: appendNotice([textBlock(JSON.stringify(data))], notice) };
  const paged = isPagedReply(data) ? data : undefined;
  const { value, matched } = paged ? pickPagedFields(paged, fields) : pickFields(data, fields);
  const blocks = [textBlock(JSON.stringify(value))];
  if (!matched) blocks.push(textBlock(noMatchHint(paged ? paged.nodes[0]?.node : data)));
  return { content: appendNotice(blocks, notice) };
}

/** One list of a call's layers. With both nodeId and nodeIds given, neither is ignored. */
function allTargets({ nodeId, nodeIds, ...rest }: Params): Params {
  if (nodeId === undefined && nodeIds === undefined) return rest;
  const all = [nodeId, ...((nodeIds as string[] | undefined) ?? [])];
  return { ...rest, nodeIds: [...new Set(all.filter((id) => id !== undefined))] };
}

/** Register every tool. One without a handler here is forwarded to the plugin as it is. */
export function registerTools(
  mcpServer: McpServer,
  relayNode: Node,
  port: number,
  deps: ToolDeps = {}
): void {
  const server = recordingServer(mcpServer, relayNode);
  const node = trackedNode(relayNode);
  const { imageRunner: runner = imageRunner, fetchImage = fetchImageBytes } = deps;
  const images = new ImageSender(node, runner);
  relayNode.onFileClosed?.((fileKey) => images.cache.forgetFile(fileKey));

  const shrinkImage: ShrinkImage = (bytes, format, maxSidePx) =>
    runner.run<SizedImage>(new Uint8Array(bytes), {
      kind: "transform",
      maxSidePx,
      format: format === "JPG" ? "jpeg" : "png",
    });

  /** The connected files. The plugins connect to the leader, so a follower asks it. */
  const connectedFiles = async (sessions = false): Promise<Listing> => {
    if (deps.listFiles) return deps.listFiles();
    const files = node.listConnectedFiles(sessions);
    return files
      ? { files, serverVersion: VERSION, departedKeys: node.departedKeys?.() }
      : new Follower(`http://${LOOPBACK_HOST}:${port}`).listFiles({ sessions });
  };

  /**
   * The file a call with newer parameters will reach. Stricter than the bridge's own lookup: a
   * supplied key must be exact, and an omitted one needs exactly one open file.
   */
  const resolveTarget = async (fileKey: string | undefined): Promise<RelayTarget> => {
    try {
      const { files, serverVersion } = await connectedFiles();
      const only: ConnectedFile | undefined = files.length === 1 ? files[0] : undefined;
      const exact = files.find((file) => file.fileKey === fileKey?.trim());
      const file = fileKey === undefined ? only : exact;
      return { ...compact({ file, requested: fileKey }), files, leaderVersion: serverVersion };
    } catch (err) {
      return { error: errorText(err) };
    }
  };

  /**
   * Send a call whose newer parameter an older plugin or leader would drop, to the file that was
   * checked. When the check refuses it, a keyed retry may still have its first run's answer.
   */
  const sendGuarded = async (
    feature: RelayFeature,
    requestType: string,
    params: Params,
    fileKey?: string
  ): Promise<BridgeResponse> => {
    const target = await resolveTarget(fileKey);
    const refused = unsupportedRefusal(target, feature);
    if (!refused) {
      const key = target.file?.fileKey ?? fileKey;
      return node.sendWithParams(requestType, undefined, params, key);
    }
    if (params.requestKey !== undefined && fileKey !== undefined) {
      const stored = await node
        .sendWithParams(requestType, undefined, params, fileKey, { exact: true, storedOnly: true })
        .catch(() => undefined);
      if (stored && stored.code !== NO_STORED_JOB_CODE) return stored;
    }
    return { type: requestType, requestId: "", error: refused };
  };

  /** Images of layers, sized to fit a reply; `send` picks the file. */
  const takeScreenshot = async (
    send: FileSender["sendWithParams"],
    nodeIds: string[] | undefined,
    params: Params
  ): Promise<ToolResult> => {
    // The export waits in relay memory for the image helper, so it takes a place before the
    // plugin is asked. An SVG or PDF never goes there.
    const { format } = params;
    const slot = format === "SVG" || format === "PDF" ? undefined : runner.reserve();
    try {
      const resp = await send("get_screenshot", nodeIds, { ...params, fit: "tiles" });
      if (resp.error) return errorResult(resp.error);
      const result = await screenshotResult(resp.data, {
        dir: path.join(process.cwd(), "figma-screenshots"),
        write: writeScreenshotFile,
        cutTiles: async (png, tiles) => {
          const op = { kind: "tiles", tiles, maxBytes: IMAGE_BYTES_BUDGET } as const;
          return (await runner.run<{ tiles: SizedImage[] }>(new Uint8Array(png), op)).tiles;
        },
        shrink: shrinkImage,
      });
      return { ...result, content: appendNotice(result.content, resp.notice) };
    } finally {
      slot?.release();
    }
  };

  /** The common case: ids beside the params, and `fields` applied to the answer here. */
  const forward = async (requestType: string, input: Params): Promise<ToolResult> => {
    const { nodeId, rootId, componentId, nodeIds, fileKey, fields, ...params } = input as Params & {
      nodeId?: string;
      rootId?: string;
      componentId?: string;
      nodeIds?: string[];
      fileKey?: string;
      fields?: string[];
    };
    const id = nodeId ?? rootId ?? componentId;
    const ids = nodeIds ?? (id === undefined ? undefined : [id]);
    return renderResponse(await node.sendWithParams(requestType, ids, params, fileKey), fields);
  };

  const handlers: Handlers = {
    // Parts only without fields: a filtered read is one whole read, so it can't go stale halfway.
    get_document: (input) =>
      forward("get_document", input.fields ? input : { ...input, pageable: true }),

    get_design_context: (input) => getDesignContext(input, { node, runner, shrinkImage }),

    async get_screenshot({ nodeIds, raw, scale, fileKey, ...rest }) {
      const params: Params = { ...rest, ...(scale && scale > 0 && { scale }) };
      if (raw) return forward("get_screenshot", { ...params, nodeIds, fileKey });
      return takeScreenshot(
        (type, ids, sent) => node.sendWithParams(type, ids, sent, fileKey),
        nodeIds,
        params
      );
    },

    async create_image({ source, fileKey, downscale = true, ...params }) {
      const image = await resolveImageSource(source, process.cwd());
      const target = await resolveTarget(fileKey);
      if (params.targetNodeId !== undefined) {
        const refused = unsupportedRefusal(target, "targetNodeId");
        if (refused) return errorResult(refused);
      }
      const key = target.file?.fileKey;
      const scope = supportsFeature(target, "imageHash") ? key : undefined;
      return renderResponse(
        await images.send({ image, scope, fileKey: key ?? fileKey, params, downscale })
      );
    },

    // The image sits in relay memory while it loads and shrinks, so it takes its place first.
    async set_image_fill({ source, nodeIds, fileKey, ...params }) {
      const slot = runner.reserve();
      try {
        const image = await resolveImageSource(source, process.cwd());
        const retry = "call set_image_fill again";
        const { base64, resize } = await prepareImage(image, { downscale: true, runner, retry });
        const sent = { ...params, imageBase64: base64 };
        const resp = await node.sendWithParams("set_image_fill", nodeIds, sent, fileKey);
        const { data } = resp;
        if (!resize || !data || typeof data !== "object") return renderResponse(resp);
        return renderResponse({ ...resp, data: { ...data, ...resize } });
      } finally {
        slot.release();
      }
    },

    create_svg: async ({ source, ...input }) =>
      forward("create_svg", { ...input, svgText: await loadSvgSource(source, process.cwd()) }),

    process_image: (input) => processImage(input, runner),

    async import_html_layers({ source, fileKey, ...params }) {
      let loaded: Awaited<ReturnType<typeof loadHtmlImport>>;
      try {
        loaded = await loadHtmlImport(source, process.cwd(), { runner, fetchImage });
      } catch (err) {
        // A keyed retry whose source file is gone (often a temporary one) still has its first
        // run's record, under exactly this key: never another file's.
        const { requestKey } = params;
        if (requestKey === undefined || fileKey === undefined) throw err;
        const tool = "import_html_layers";
        const stored = await node
          .sendWithParams("get_job", undefined, { requestKey }, fileKey, { storedJobOf: tool })
          .catch(() => undefined);
        const job = stored?.data as { state?: string; tool?: string; jobId?: string } | undefined;
        const usable = job?.tool === tool && job.state !== "none" && job.state !== "expired";
        if (!stored || stored.error !== undefined || !usable) throw err;
        return renderResponse({
          ...stored,
          notice: `The source file could not be read (${errorText(err)}), so this is the stored record of job ${job.jobId}, which has this requestKey; nothing was sent to Figma. Its parameters could not be compared with this call's.${stored.notice ? `\n\n${stored.notice}` : ""}`,
        });
      }
      const { layers, images: report, sourceSha256 } = loaded;
      const relaySerializer = typeof layers.relaySerializer === "number";
      const request: Params = {
        ...params,
        layers,
        ...compact({ relayReport: buildRelayReport(report, { relaySerializer, port }) }),
      };
      if (params.requestKey !== undefined) {
        // A retry is the same call when its params and file are; the loaded tree also depends on
        // the network.
        request[RELAY_PARAMS_HASH] = canonicalParamsHash({ ...params, source, sourceSha256 });
      }
      return hasImageTable(layers)
        ? renderResponse(
            await sendGuarded("htmlImageTable", "import_html_layers", request, fileKey)
          )
        : forward("import_html_layers", { ...request, fileKey });
    },

    async save_screenshots({ items, fileKey, ...defaults }) {
      // It writes files from the answers, so a supplied key is exact from the first export on.
      const exact = fileKey !== undefined;
      const sender = sameFileSender(node.sendWithParams.bind(node), fileKey, exact);
      const result = await executeSaveScreenshots(sender, items, defaults);
      // With every item refused before its export, no send stands for the call.
      const refused = result.succeeded === 0 ? result.results[0]?.error : undefined;
      if (refused) recordOutcome(refused, { errorKind: localErrorKind(refused) });
      return { content: appendNotice([textBlock(JSON.stringify(result))], sender.notice) };
    },

    async run_script({ fileKey, screenshot, ...params }) {
      // The pictures must fit in the time one call may take, or the client gives up on the edit.
      const answerBy = Date.now() + resolveWaitLimit(process.env, () => {});
      const type = params.fonts?.length ? RUN_SCRIPT_FONTS : "run_script";
      const resp = params.use?.length
        ? await sendGuarded("scriptUse", type, params, fileKey)
        : await node.sendWithParams(type, undefined, params, fileKey);
      const result = renderResponse(resp);
      if (!screenshot || result.isError) return result;
      const take = async (ids: string[]) => {
        const blocked = followUpBlocker(resp);
        if (blocked) return errorResult(blocked);
        const send = node.sendWithParams.bind(node);
        const sender = sameFileSender(send, resp.fileKey, true, resp.session);
        let shown: string[] | undefined;
        const result = await takeScreenshot(
          async (...request) => {
            const exported = await sender.sendWithParams(...request);
            const { exports } = (exported.data ?? {}) as { exports?: ScreenshotExport[] };
            shown = exports?.map(({ nodeId }) => nodeId);
            return exported;
          },
          ids,
          {}
        );
        return { ...result, shown };
      };
      const timeLeft = answerBy - Date.now();
      const pictures = await scriptPictures(screenshot, resp.data, take, timeLeft, resp.fileKey);
      return { content: [...result.content, ...pictures] };
    },

    async generate_diagram({ mermaid, ...input }) {
      let diagram;
      try {
        diagram = layoutDiagram(parseMermaid(mermaid));
      } catch (err) {
        return errorResult(
          `${errorText(err)} Nothing was drawn. Fix the source and call generate_diagram again.`
        );
      }
      return forward("render_diagram", { ...input, diagram });
    },

    async search_design_system(input) {
      const result = await searchAcrossFiles(
        {
          listFiles: async () => (await connectedFiles(true)).files,
          send: (params, key, options) =>
            node.sendWithParams("search_design_system", undefined, params, key, options),
        },
        input
      );
      return textResult(JSON.stringify(result));
    },

    get_code_connect_map: (input) => getCodeConnectMap(input, connectedFiles),
    get_code_connect_suggestions: (input) => getCodeConnectSuggestions(input, node),
    add_code_connect_map: (input) => addCodeConnectMap(input, node),
  };

  const orError =
    <T>(handle: (args: T) => Promise<ToolResult>) =>
    (args: T): Promise<ToolResult> =>
      Promise.resolve()
        .then(() => handle(args))
        .catch((err) => errorResult(errorText(err)));

  server.tool(
    "list_files",
    TOOL_DESCRIPTIONS.list_files,
    orError(async () => {
      const { files, serverVersion } = await connectedFiles();
      const summary = versionSummary(VERSION, serverVersion, files).join("\n");
      return { content: [textBlock(JSON.stringify(files)), textBlock(summary)] };
    })
  );
  for (const name of Object.keys(toolInputSchemas) as ToolName[]) {
    const schema: z.ZodTypeAny = toolInputSchemas[name];
    const handle = handlers[name] as ((input: Params) => Promise<ToolResult>) | undefined;
    const shape = shapeOf(schema);
    // set_node_properties predates the rest: its nodeIds replace nodeId.
    const isBatch = "nodeId" in shape && "nodeIds" in shape && name !== "set_node_properties";
    server.tool(
      name,
      TOOL_DESCRIPTIONS[name],
      shape,
      orError(async (args: Params) => {
        // The SDK checked the fields; the rules across them are checked here.
        const parsed = schema.safeParse(args);
        if (!parsed.success) return errorResult(describeIssue(parsed.error.issues[0]));
        const input = isBatch ? allTargets(parsed.data) : parsed.data;
        return handle ? handle(input) : forward(name, input);
      })
    );
  }
}
