import { getLayoutTree } from "./layout-tree";
import {
  CHECKPOINTS_PER_NODE,
  serializeNode,
  serializeShell,
  type SerializeOptions,
  type SerializedNode,
} from "./serializer";
import {
  OverBudget,
  READ_PAGE_CHARS,
  ReadVersions,
  continueRead,
  openCursor,
  readFromStart,
  wholeAsPaged,
  type CursorDeps,
  type PageableNode,
  type PagedRead,
  type PagedTool,
  type ReadDeps,
} from "./paged-read";
import { countNodes, progressReporter, scriptProgress, type Countable } from "./read-progress";
import { addLayersToFrame } from "../html-figma/figma";
import {
  HTML_IMPORT_DEADLINE_MS,
  findImportParent,
  newImportTally,
  partialImportWarning,
  placeImportWrapper,
  type ImportParent,
} from "../html-figma/figma/images";
import {
  MAX_HTML_LAYER_DEPTH,
  buildImportReport,
  countLayers,
  htmlDepthRefusal,
  htmlLayerDepth,
  takeRelayFields,
} from "./html-import";
import { runScript } from "./script-runner";
import { cancelJob, PluginJobs, readProgressMessages, TRACKED_TOOLS } from "./jobs";
import { CancelledError, guardFigma, type CancelToken } from "./script-guard";
import { FontCatalogue, listFonts, runScriptWithFonts } from "./fonts";
import { findFreeSpaceInFile } from "./free-space";
import { appendNote, hasNotes, readNotes, replaceNotes } from "./file-notes";
import { deleteHelper, listHelpers, loadHelpers, saveHelper } from "./helpers-store";
import { loadColourSources, loadOwningPage, runLayoutCheck } from "./layout-check";
import { assertEditorSupports, type EditorType } from "./capabilities";
import {
  EditQueue,
  NOT_STARTED_CODE,
  NotStartedError,
  PREPARED_TOO_LATE_MESSAGE,
  ReleasedJobs,
  LEGACY_WAIT_MS,
  dispatchDeadline,
  startDeadline,
} from "./edit-queue";
import { safeCommit, isEditingRequest, withUndoStep } from "./undo";
import {
  ChangeTracker,
  attachChanges,
  attachUnreliable,
  followPageSwitches,
  snapshotPage,
  type ChangeRecord,
  type UnreliableChanges,
} from "./change-record";
import {
  IMAGE_MISSING,
  errorCode,
  imageFromHash,
  prepareImageFill,
  targetNotFound,
} from "./image-fill";
import { newRetrySpend, retryTransient, uploadImage, withSpentRetries } from "./retry";
import {
  attachConnector,
  capFor,
  fontLoader,
  labelFont,
  magnetFor,
  placementOrigin,
  readDiagramPayload,
  removeOnFailure,
  shapeFor,
  strokeFor,
  type ConnectorAnchor,
  type RenderEdge,
  type RenderSegment,
} from "./diagram";
import type { Box } from "./intent";
import { describeForCodeConnect } from "./component-identity";
import {
  findSearchableNodes,
  getLibraries,
  importLibraryAsset,
  searchDesignSystem,
  whoami,
} from "./library";
import {
  getPrototypeConnections,
  scanPrototype,
  tracePrototypeFlow,
  type PrototypeContext,
} from "./prototype";
import {
  applyNodeProperties,
  preflightNodeProperties,
  readNodePropertyPatch,
} from "./node-properties";
import {
  assertDuplicableInPlace,
  duplicateInPlace,
  executeLayoutAction,
  type LayoutRequestType,
} from "./layout-actions";
import { assertTextPropertiesSupported, getTextTargetById } from "./text-target";
import { withHint } from "./error-hints";
import { PlanLimits, withLimits } from "./plan-limits";
import {
  DEFAULT_BUDGET,
  MAX_FULL_EXPORT_BYTES,
  createTotalGuard,
  entrySize,
  exportFitted,
} from "./screenshot-budget";
import { FILE_ID_KEY, FILE_NAME_KEY, createFileIdentity, newRelayId } from "./file-identity";
import { UI_COLLAPSED_HEIGHT, UI_WIDTH, uiExpandedHeight } from "./panel-size";
import { createThemeOverrideSaver, loadThemeOverride, type ThemeOverride } from "../theme-override";
import { assign, fail, isNumber, messageOf, num, str } from "./util";

/** Request params: JSON the server has validated, still read defensively. */
type Params = Record<string, any>;

type ServerRequest = {
  type: RequestType;
  requestId: string;
  nodeIds?: string[];
  params?: Params;
  /** The calling MCP client's name, when the relay knows it; file_notes stamps it on an entry. */
  agent?: string;
  /** How long the relay waits for the answer; an untracked edit gives up in the queue before. */
  waitBudgetMs?: number;
  /** When the relay stops waiting (epoch ms, stamped at send); wins over waitBudgetMs. */
  deadlineAt?: number;
  /** When the panel received it (epoch ms); an older relay's wait counts from here. */
  panelReceivedAt?: number;
  /** A tracked job's latest start (epoch ms, the relay's 60-minute cap). */
  startBy?: number;
  /** The panel's tags for this request, echoed on the answer so it reaches the right socket. */
  panelSeq?: number;
  panelTracked?: boolean;
};

/** A request as a handler receives it: params and nodeIds are always there. */
type Req = ServerRequest & { params: Params; nodeIds: string[] };
type Handler = (req: Req, token?: CancelToken) => unknown;

type PluginResponse = {
  type: RequestType;
  requestId: string;
  data?: unknown;
  error?: string;
  /** A failed tracked job's change record (see attachChanges and attachUnreliable). */
  changes?: ChangeRecord | UnreliableChanges;
  /** On an error: why. The relay trusts this code, never the words of the message. */
  code?:
    | "unknown-request-type"
    | "tool-error"
    | "cancelled"
    | typeof IMAGE_MISSING
    | typeof NOT_STARTED_CODE;
};

type ParentNode = BaseNode & ChildrenMixin;

const fileIdentity = createFileIdentity({
  figmaFileKey: () => figma.fileKey,
  fileName: () => figma.root.name,
  readStored: () => figma.root.getPluginData(FILE_ID_KEY),
  readStoredName: () => figma.root.getPluginData(FILE_NAME_KEY),
  writeStored: (id, name) => {
    figma.root.setPluginData(FILE_ID_KEY, id);
    figma.root.setPluginData(FILE_NAME_KEY, name);
  },
  newId: newRelayId,
});

/** Plan limits learned from Figma's refusals, kept per file key (R-CAP-01). */
const planLimits = new PlanLimits({
  fileKey: () => fileIdentity.current().fileKey,
  storage: {
    getAsync: (key) => figma.clientStorage.getAsync(key),
    setAsync: (key, value) => figma.clientStorage.setAsync(key, value),
  },
});

const safeHasNotes = (): boolean => {
  try {
    return hasNotes(figma.root);
  } catch {
    return false;
  }
};

const post = (message: object): void => figma.ui.postMessage(message);

const sendStatus = () => {
  const { fileKey, durable, keyReason } = fileIdentity.current();
  const { selection } = figma.currentPage;
  post({
    type: "plugin-status",
    payload: {
      fileName: figma.root.name,
      fileKey,
      durable,
      keyReason,
      session: fileIdentity.session,
      hasNotes: safeHasNotes(),
      editorType: figma.editorType,
      selectionCount: selection.length,
      /** Lets the panel tell whether the selection is still the one an agent just read. */
      selectionIds: selection.map((node) => node.id),
      // The panel lists these in its hello after a reconnect. A released job may run on: it stays
      // listed so the relay keeps its recovery, marked so the panel stops showing it.
      runningJobs: pluginJobs
        .running()
        .map((job) => (releasedJobs.isReleased(job.requestId) ? { ...job, released: true } : job)),
    },
  });
};

/**
 * Serializer options for a read the panel may show as "Syncing": counts the nodes the walk will
 * visit, then posts the percent done as it goes and lets the walk yield so the posts arrive.
 */
const readOptions = (
  request: Req,
  roots: readonly (SceneNode | PageNode)[],
  maxDepth?: number,
  ceiling?: number
): SerializeOptions => ({
  maxDepth,
  onNode: progressReporter(
    countNodes(roots as unknown as readonly Countable[], maxDepth, ceiling) * CHECKPOINTS_PER_NODE,
    (percent) => readProgressMessages(request.type, request.requestId, percent).forEach(post),
    Date.now
  ),
});

/** Sizes a later part's progress: it walks a few thousand nodes of a page that may hold far more. */
const PART_PROGRESS_NODES = 5000;

/** A paged read stops before the node count its progress was sized for: show it finished. */
const postReadDone = (request: Req) =>
  readProgressMessages(request.type, request.requestId, 100).forEach(post);

/** What a paged read walks: scene nodes and pages. */
type ReadNode = (SceneNode | PageNode) & PageableNode;

/** Page versions for read cursors (paged-read.ts); edits move them through `whileEditing`. */
const readVersions = new ReadVersions();

/** Editing tools that write only `figma.root` plugin data, so they retire no read cursor (R13). */
const ROOT_DATA_ONLY: ReadonlySet<string> = new Set(["file_notes", "script_helpers"]);

/**
 * Tells the read versions when an editing request starts and ends: Figma sends no nodechange for
 * this plugin's own edits, and while one runs a paged read hands out no cursor (R12). A job the
 * queue released while it still runs keeps counting until it ends.
 */
const whileEditing = async <T>(request: ServerRequest, run: () => Promise<T>): Promise<T> => {
  if (!isEditingRequest(request.type, request.params) || ROOT_DATA_ONLY.has(request.type)) {
    return run();
  }
  readVersions.editStarted();
  try {
    return await run();
  } finally {
    readVersions.editFinished();
  }
};

/** Under dynamic-page access a page has no readable children until it is loaded. */
const loadIfPage = async <N extends BaseNode>(node: N): Promise<N> => {
  if (node.type === "PAGE") await (node as PageNode).loadAsync();
  return node;
};

const readCursors: CursorDeps<ReadNode> = {
  versions: readVersions,
  pageOf: (node) => pageOf(node),
  resolve: async (id) => {
    const node = await figma.getNodeByIdAsync(id);
    return !node || node.type === "DOCUMENT" ? null : ((await loadIfPage(node)) as ReadNode);
  },
};

/** The serializer for a paged read, with the request's progress reporting. */
const pagedReadDeps = (options: SerializeOptions): ReadDeps<ReadNode> => ({
  serialize: (node, { depth, maxDepth, budget }) =>
    serializeNode(node, { ...options, maxDepth, budget }, depth),
  shell: (node, { depth, maxDepth }) => serializeShell(node, { ...options, maxDepth }, depth),
});

/** The part a cursor asks for. The cursor names its own root and depth. */
const readNextPart = async (req: Req, tool: PagedTool): Promise<PagedRead> => {
  const opened = await openCursor(tool, req.params.cursor, readCursors);
  const options = readOptions(req, [opened.root], opened.cursor.depth, PART_PROGRESS_NODES);
  const part = await continueRead(opened, pagedReadDeps(options), readCursors);
  postReadDone(req);
  return part;
};

const postJobProgress = (jobId: string, progress: object): void =>
  post({ type: "job-progress", jobId, progress });

/** A tracked built-in tool's throttled progress; a no-op for an untracked request. */
const toolProgress = (req: Req): ((done: number, total?: number, note?: string) => void) =>
  TRACKED_TOOLS.has(req.type)
    ? scriptProgress((progress) => postJobProgress(req.requestId, progress))
    : () => {};

/** Tells the panel what an agent just read or drew. Posted before the response it belongs to. */
const postPanelEvent = (
  type: "selection-sent" | "diagram-drawn",
  requestId: string,
  nodes: readonly { id: string }[]
) => {
  if (nodes.length > 0) post({ type, requestId, nodeIds: nodes.map((node) => node.id) });
};

const serializeVariableValue = (value: VariableValue): unknown => {
  if (typeof value !== "object" || value === null) return value;
  if ("type" in value && value.type === "VARIABLE_ALIAS") {
    return { type: "VARIABLE_ALIAS", id: value.id };
  }
  if ("r" in value && "g" in value && "b" in value) {
    const { r, g, b, a = 1 } = value as RGBA;
    return { type: "COLOR", r, g, b, a };
  }
  return value;
};

const isSceneNode = (node: BaseNode | null): node is SceneNode =>
  node !== null && node.type !== "DOCUMENT" && node.type !== "PAGE";

const getSceneNodeById = async (nodeId: string): Promise<SceneNode> => {
  const node = await figma.getNodeByIdAsync(nodeId);
  return isSceneNode(node) ? node : fail(`Node not found: ${nodeId}`);
};

/** The request's node id, for a tool that takes one. */
const oneId = (req: Req): string => req.nodeIds[0] || fail(`nodeIds is required for ${req.type}`);

const oneNode = (req: Req): Promise<SceneNode> => getSceneNodeById(oneId(req));

/** Every node the request names, found before anything is changed. */
const allNodes = async (req: Req): Promise<SceneNode[]> => {
  oneId(req);
  return Promise.all(req.nodeIds.map(getSceneNodeById));
};

const supportsChildren = (node: BaseNode): node is ParentNode => "appendChild" in node;

/** Whether a layer holds other layers, so an export too large could be split into them. */
const hasChildLayers = (node: BaseNode): boolean =>
  "children" in node && Array.isArray(node.children) && node.children.length > 0;

/** The request's node, which must have the motion API; `method` names it in the refusal. */
const motionNode = async (req: Req, method: string): Promise<SceneNode & MotionNodeMixin> => {
  const node = (await oneNode(req)) as SceneNode & MotionNodeMixin;
  if (!("applyAnimationStyle" in node)) fail(`Node does not support ${method}: ${oneId(req)}`);
  return node;
};

const getParentNodeById = async (parentId: string): Promise<ParentNode> => {
  const parent = await figma.getNodeByIdAsync(parentId);
  if (!parent || parent.type === "DOCUMENT" || !supportsChildren(parent)) {
    return fail(`Parent does not support children: ${parentId}`);
  }
  return loadIfPage(parent);
};

/** A creator's parent, resolved (and its page loaded) before anything is created. */
const optionalParent = async (parentId: unknown): Promise<ParentNode | undefined> =>
  typeof parentId === "string" ? getParentNodeById(parentId) : undefined;

const parseHexColor = (hex: string): RGB => {
  let digits = hex.trim().replace(/^#/, "");
  if (digits.length === 3) digits = digits.replace(/./g, "$&$&");
  if (!/^[0-9a-fA-F]{6}$/.test(digits)) fail(`Invalid hex color: ${hex}`);
  const channel = (at: number) => parseInt(digits.slice(at, at + 2), 16) / 255;
  return { r: channel(0), g: channel(2), b: channel(4) };
};

const solid = (hex: string, opacity: unknown): SolidPaint => ({
  type: "SOLID",
  color: parseHexColor(hex),
  opacity: num(opacity) ?? 1,
});

type PaintTarget = "fill" | "stroke";
const paintTarget = (value: unknown): PaintTarget => (value === "stroke" ? "stroke" : "fill");

const setPaint = (node: SceneNode, target: PaintTarget, paint: Paint): void => {
  const key = `${target}s`;
  if (!(key in node)) fail(`Node does not support ${key}: ${node.id}`);
  (node as unknown as Record<string, Paint[]>)[key] = [paint];
};

/** Sets a creator's optional fill and stroke colours. */
const paintFromParams = (node: SceneNode, p: Params): void => {
  if (typeof p.fillHex === "string") setPaint(node, "fill", solid(p.fillHex, p.fillOpacity));
  if (typeof p.strokeHex === "string") {
    setPaint(node, "stroke", solid(p.strokeHex, p.strokeOpacity));
  }
};

const loadFontsForTextNode = async (node: TextNode | TextSublayerNode): Promise<void> => {
  const fonts =
    node.characters.length > 0
      ? node.getRangeAllFontNames(0, node.characters.length)
      : typeof node.fontName !== "symbol"
        ? [node.fontName]
        : fail(
            `Cannot determine font for empty mixed-font text node: ${"id" in node ? node.id : "text sublayer"}`
          );
  const unique = new Map(fonts.map((font) => [`${font.family}::${font.style}`, font]));
  await Promise.all([...unique.values()].map((font) => figma.loadFontAsync(font)));
};

/** One catalogue per plugin run: filled on first use, cleared by list_fonts with refresh. */
const fontCatalogue = new FontCatalogue(() => figma.listAvailableFontsAsync());

const ensureFont = async (family: string, style: string): Promise<FontName> => {
  const font: FontName = { family, style };
  await figma.loadFontAsync(font);
  return font;
};

const positionNode = (node: SceneNode, p: Params): void => {
  if (typeof p.x === "number") node.x = p.x;
  if (typeof p.y === "number") node.y = p.y;
};

const resizeNode = (node: SceneNode, { width, height }: Params): void => {
  if (typeof width !== "number" && typeof height !== "number") return;
  const target = node as FrameNode;
  if (typeof target.resize !== "function") fail(`Node does not support resizing: ${node.id}`);
  target.resize(num(width) ?? node.width, num(height) ?? node.height);
};

/**
 * Creates one layer from the usual params (name, parentId, x, y). The parent is found first and
 * a failure removes the layer, so a refused call leaves nothing on the canvas. The position is
 * set after the append, since it is relative to the parent.
 */
const create = async <N extends SceneNode>(
  p: Params,
  make: () => N,
  style: (node: N) => void | Promise<void>
): Promise<N> => {
  const parent = await optionalParent(p.parentId);
  const created: SceneNode[] = [];
  return removeOnFailure(created, async () => {
    const node = make();
    created.push(node);
    if (typeof p.name === "string") node.name = p.name;
    await style(node);
    parent?.appendChild(node);
    positionNode(node, p);
    return node;
  });
};

/** What every creator answers about its new layer. */
const describeCreated = (node: SceneNode) => ({
  nodeId: node.id,
  nodeName: node.name,
  parentId: node.parent?.id,
  x: node.x,
  y: node.y,
  width: node.width,
  height: node.height,
});

/** The FigJam creators also name the type. */
const describeFigJam = (node: SceneNode) => ({ ...describeCreated(node), type: node.type });

const isFigJam = (): boolean => figma.editorType === "figjam";
const editor = (): EditorType => figma.editorType as EditorType;

/** The Figma lookups prototype.ts takes, so it never names the global itself. */
const prototypeContext = (): PrototypeContext => ({
  getNodeByIdAsync: (id) => figma.getNodeByIdAsync(id),
  getVariableByIdAsync: (id) => figma.variables.getVariableByIdAsync(id),
  getVariableCollectionByIdAsync: (id) => figma.variables.getVariableCollectionByIdAsync(id),
  fileName: figma.root.name,
  fileKey: figma.fileKey,
});

/**
 * A node, or an error that says how to find a real id: Figma reports an unknown id in an unsaved
 * file as a network error.
 */
const findNode = async (nodeId: string, advice: string): Promise<BaseNode> =>
  (await figma.getNodeByIdAsync(nodeId).catch(() => null)) ??
  fail(`Node ${nodeId} not found in this file. Check the id with ${advice}`);

const findPrototypeNode = (nodeId: string): Promise<BaseNode> =>
  findNode(nodeId, "get_document or get_selection, and the fileKey with list_files.");

/** The page a node sits on, or the node itself when it is a page. */
const pageOf = (node: BaseNode): PageNode | null => {
  for (let current: BaseNode | null = node; current; current = current.parent) {
    if (current.type === "PAGE") return current as PageNode;
  }
  return null;
};

/** One end of a create_connector: a node it attaches to, or a free point in the parent. */
type ConnectorEnd = { nodeId: string; anchor?: ConnectorAnchor } | { position: Vector };

/**
 * Figma reads an unattached connector end as a canvas location, while create_connector takes it
 * relative to the parent: map it through the parent's transform. A page's space is the canvas.
 */
const toCanvasPoint = (parent: BaseNode | undefined, { x, y }: Vector): Vector => {
  if (!parent || parent.type === "PAGE" || !("absoluteTransform" in parent)) return { x, y };
  const [[a, b, tx], [c, d, ty]] = (parent as SceneNode).absoluteTransform;
  return { x: a * x + b * y + tx, y: c * x + d * y + ty };
};

/**
 * The free end of a connector whose other end is a node. Figma keeps such a connector in the
 * closest container its ends share, and a bare position belongs to the page. Anchored to the
 * parent instead, the point stays in it, in the parent's own coordinates.
 */
const freeEndBesideNode = (parent: BaseNode | undefined, position: Vector): ConnectorEndpoint =>
  parent && parent.type !== "PAGE" ? { endpointNodeId: parent.id, position } : { position };

/** Caps, stroke and label shared by node-to-node edges and free segments. */
const styleConnector = async (
  connector: ConnectorNode,
  line: RenderEdge | RenderSegment,
  loadFont: (font: FontName) => Promise<void>
): Promise<void> => {
  connector.connectorStartStrokeCap = capFor(line.startCap, "start");
  connector.connectorEndStrokeCap = capFor(line.endCap, "end");
  Object.assign(connector, strokeFor(line.style));
  if (line.label) {
    await loadFont(labelFont(connector.text.fontName as FontName));
    connector.text.characters = line.label;
  }
};

const pluginJobs = new PluginJobs();

/** Jobs the queue moved on from while they still ran (a hung, cancelled script). */
const releasedJobs = new ReleasedJobs();

/** This window's editing calls run one at a time; a tracked one tells the relay its place in line. */
const editQueue = new EditQueue(
  (requestId, queuePosition, behind) => {
    if (!pluginJobs.setQueuePosition(requestId, queuePosition)) return;
    // Names the job it waits behind. An untracked call is no job, so the relay then says "behind
    // other editing calls".
    const waitingBehind =
      queuePosition > 0 && behind?.relayJob
        ? { waitingBehind: { jobId: behind.requestId, tool: behind.type } }
        : {};
    postJobProgress(requestId, { queuePosition, ...waitingBehind });
    // The panel's running list feeds its hello after a reconnect: keep each job's place current.
    sendStatus();
  },
  undefined,
  (requestId) => {
    releasedJobs.release(requestId);
    // The panel stops showing it; the relay still hears of it; a late answer still goes through.
    post({ type: "job-released", requestId });
    sendStatus();
  }
);

/** Said in the change record when Figma refused the page-switch listener. */
const NO_PAGE_FOLLOWING_NOTE =
  "Page switches made outside the script couldn't be followed, so those pages are not compared.";

/** The change tracker of the editing job now running; the edit queue keeps it to one at a time. */
let activeTracker: ChangeTracker | undefined;

/**
 * Each call's start deadline: checked by the queue before it starts the call, and again once the
 * call is prepared. Boxed, so a call can tell its own entry from a newer one under the same id.
 */
const startDeadlines = new Map<string, { at: number }>();

/** True once the call may no longer start its work: the relay has (nearly) stopped waiting. */
const pastStart = (requestId: string): boolean => {
  const deadline = startDeadlines.get(requestId);
  return deadline !== undefined && Date.now() >= deadline.at;
};

/** A refusal to start (font preload, deadline, cancel before start): it changed nothing. */
const notStarted = (response: PluginResponse): boolean => response.code === NOT_STARTED_CODE;

/** Whether the relay keeps this job (0.14 and later send startBy). An older one has no get_job. */
const relayKeepsJob = (request: ServerRequest): boolean => request.startBy !== undefined;

/**
 * Runs a tracked job between a before and an after snapshot of the pages it touches, and puts the
 * created and removed layers on its response. Quick editing calls skip it: two page walks would
 * break their 10 ms overhead budget (R-X-06). A failure to snapshot never fails the job.
 */
const withChangeRecord = async (
  request: ServerRequest,
  run: () => Promise<PluginResponse>
): Promise<PluginResponse> => {
  const { type, requestId } = request;
  if (!TRACKED_TOOLS.has(type) || !isEditingRequest(type, request.params)) return run();
  // A tool this editor refuses (a write in Dev Mode) fails in `run` at once: never walk the page.
  try {
    assertEditorSupports(type, editor());
  } catch {
    return run();
  }
  const tooLate = (): PluginResponse => ({
    type,
    requestId,
    error: PREPARED_TOO_LATE_MESSAGE,
    code: NOT_STARTED_CODE,
  });
  const tracker = new ChangeTracker({
    snapshot: (page) => snapshotPage(page as PageNode, figma),
    isRemoved: (page) => (page as PageNode).removed,
    pageIds: () => figma.root.children.map((page) => page.id),
  });
  // A released script still running can edit the file beside this job until it ends.
  const beside = releasedJobs.othersRunning(requestId);
  tracker.markOverlapped(beside);
  /** The answer of a job with no record: the overlap must be said all the same. */
  const withoutRecord = (answer: PluginResponse): PluginResponse =>
    beside.length > 0 && !notStarted(answer) ? attachUnreliable(answer, beside) : answer;
  // Pages made current outside the script's guard are compared too, from before the opening
  // snapshot. A listener Figma refuses costs only that, never the job.
  let stopFollowing = (): void => {};
  try {
    stopFollowing = followPageSwitches(figma, tracker);
  } catch {
    tracker.addNote(NO_PAGE_FOLLOWING_NOTE);
  }
  const letGo = (): void => {
    stopFollowing();
    // A hung job the queue moved on from may end while the next job's tracker is active.
    if (activeTracker === tracker) activeTracker = undefined;
  };
  // Released at any point from here, the next job owns the file: stop following at once.
  const keepOnRelease = releasedJobs.atRelease(requestId, letGo);
  /** Every way out of this function. */
  const done = (): void => {
    keepOnRelease();
    letGo();
  };
  try {
    await tracker.begin(figma.currentPage);
    // Every page made current meanwhile has its baseline before the job starts counting.
    await tracker.ready();
  } catch {
    done();
    return pastStart(requestId) ? tooLate() : withoutRecord(await run());
  }
  // The snapshot of a big page can take seconds: past the deadline now, the job never starts.
  if (pastStart(requestId)) {
    done();
    return tooLate();
  }
  // Released during the first snapshot: nothing this job lists can be told from the next job's.
  if (releasedJobs.isReleased(requestId)) {
    done();
    const answer = await run();
    return notStarted(answer) ? answer : attachUnreliable(answer);
  }
  activeTracker = tracker;
  let response: PluginResponse;
  try {
    response = await run();
  } finally {
    done();
  }
  // Its work never began: whatever the snapshots differ by is someone else's.
  if (notStarted(response)) return response;
  // An after-snapshot would hold the next job's edits too: say so instead of listing ids.
  if (releasedJobs.isReleased(requestId)) return attachUnreliable(response);
  let record: ChangeRecord;
  try {
    record = await tracker.finish();
  } catch {
    return withoutRecord(response);
  }
  // Released while the last snapshot was taken: it may hold the next job's layers.
  if (releasedJobs.isReleased(requestId)) return attachUnreliable(response);
  return attachChanges(response, record, relayKeepsJob(request));
};

const TEXT_ALIGN = ["LEFT", "CENTER", "RIGHT", "JUSTIFIED"];
const TEXT_AUTO_RESIZE = ["NONE", "WIDTH_AND_HEIGHT", "HEIGHT", "TRUNCATE"];
const AXIS_SIZING = ["FIXED", "AUTO"];

const AUTO_LAYOUT_PROPERTIES = {
  layoutMode: ["NONE", "HORIZONTAL", "VERTICAL"],
  itemSpacing: "number",
  counterAxisSpacing: "number",
  paddingTop: "number",
  paddingRight: "number",
  paddingBottom: "number",
  paddingLeft: "number",
  primaryAxisAlignItems: ["MIN", "MAX", "CENTER", "SPACE_BETWEEN"],
  counterAxisAlignItems: ["MIN", "MAX", "CENTER", "BASELINE"],
  primaryAxisSizingMode: AXIS_SIZING,
  counterAxisSizingMode: AXIS_SIZING,
  layoutWrap: ["NO_WRAP", "WRAP"],
} as const;

/** One set_effects entry, checked and in Figma's shape. */
const buildEffect = (raw: Params, i: number): Effect => {
  const { type, radius, offset } = raw;
  const needNumber = () =>
    typeof radius === "number" ? radius : fail(`effects[${i}].radius must be a number`);
  const visible = raw.visible === undefined ? true : Boolean(raw.visible);
  if (type === "LAYER_BLUR" || type === "BACKGROUND_BLUR") {
    return { type, radius: needNumber(), visible } as Effect;
  }
  if (type !== "DROP_SHADOW" && type !== "INNER_SHADOW") {
    return fail(`Unsupported effect type at effects[${i}]: ${String(type)}`);
  }
  if (typeof raw.color !== "string") fail(`effects[${i}].color must be a hex string`);
  if (typeof offset?.x !== "number" || typeof offset.y !== "number") {
    fail(`effects[${i}].offset must be {x,y} numbers`);
  }
  return {
    type,
    radius: needNumber(),
    color: { ...parseHexColor(raw.color), a: num(raw.opacity) ?? 1 },
    offset: { x: offset.x, y: offset.y },
    spread: num(raw.spread) ?? 0,
    visible,
    blendMode: (str(raw.blendMode) ?? "NORMAL") as BlendMode,
  };
};

const createShape = {
  ELLIPSE: () => figma.createEllipse(),
  LINE: () => figma.createLine(),
  RECTANGLE: () => figma.createRectangle(),
};

const GRADIENTS = ["LINEAR", "RADIAL", "ANGULAR", "DIAMOND"];

/** Exports one node for get_screenshot; the guards refuse a reply too large for one message. */
const exportNode = async (
  node: SceneNode,
  p: Params,
  countFitted: ReturnType<typeof createTotalGuard>,
  countFull: ReturnType<typeof createTotalGuard>
): Promise<Record<string, unknown>> => {
  const format = screenshotFormat(p);
  const requested = num(p.scale) ?? 2;
  const clip = p.clip === true;
  // Budgeting is opt-in: save_screenshots and design context keep their full-size exports.
  const fit: "tiles" | "single" | undefined =
    p.fit === "tiles" || p.fit === "single" ? p.fit : undefined;
  const raster = format === "PNG" || format === "JPG";
  const exportAt = (value: number) =>
    node.exportAsync({
      format,
      ...(raster ? { constraint: { type: "SCALE", value } } : {}),
      ...(clip ? { contentsOnly: true, useAbsoluteBounds: true } : {}),
    } as ExportSettings);
  const subject = { nodeId: node.id, nodeName: node.name, format };
  const hasChildren = hasChildLayers(node);
  const answer = (bytes: Uint8Array, count: typeof countFull, size: object) => {
    const entry = { ...subject, ...size };
    // The reply carries the base64 and these fields, so both count toward its size.
    count(bytes.length, entrySize(entry), node.id, hasChildren);
    return { ...entry, base64: figma.base64Encode(bytes) };
  };
  if (!fit || !raster) {
    const { width, height } = node;
    return answer(await exportAt(requested), countFull, { width, height });
  }
  const { absoluteBoundingBox, absoluteRenderBounds } = node as Partial<FrameNode>;
  const box = clip ? absoluteBoundingBox : (absoluteRenderBounds ?? absoluteBoundingBox);
  const { bytes, scaleUsed, width, height, tiles } = await exportFitted({
    width: box?.width ?? node.width,
    height: box?.height ?? node.height,
    requested,
    format,
    fit,
    budget: DEFAULT_BUDGET,
    subject: `"${node.name}" (${node.id})`,
    hasChildren,
    exportAt,
  });
  const tiled = tiles && tiles.length > 1 ? { tiles } : {};
  return answer(bytes, countFitted, { scaleUsed, width, height, ...tiled });
};

const screenshotFormat = (p: Params): "PNG" | "SVG" | "JPG" | "PDF" =>
  ["SVG", "PDF", "JPG"].includes(p.format) ? p.format : "PNG";

/** What get_design_context reads when no node is named: the selection, else the page. */
const selectionOrPage = (): (SceneNode | PageNode)[] => {
  const { selection } = figma.currentPage;
  return selection.length > 0 ? [...selection] : [figma.currentPage];
};

/**
 * The roots of a get_design_context, whole, or the first in parts when they pass the budget. Parts
 * only when the relay asks for them (R11): an older leader drops `pageable`.
 */
const readContext = async (
  roots: readonly (SceneNode | PageNode)[],
  depth: number,
  options: SerializeOptions,
  pageable: boolean
): Promise<{ context: SerializedNode[] } | PagedRead> => {
  const tool = "get_design_context";
  const all = (extra?: Partial<SerializeOptions>) =>
    Promise.all(roots.map((node) => serializeNode(node, { ...options, ...extra })));
  if (!pageable) return { context: await all() };
  if (roots.length > 1) {
    try {
      return { context: await all({ budget: { spent: 0, limit: READ_PAGE_CHARS } }) };
    } catch (err) {
      if (!(err instanceof OverBudget)) throw err;
    }
  }
  const root = roots[0] as ReadNode;
  const read = await readFromStart(tool, root, depth, pagedReadDeps(options), readCursors);
  if (!("whole" in read)) return read;
  return roots.length > 1 ? wholeAsPaged(tool, read.whole) : { context: [read.whole] };
};

/** In FigJam, which may lack an API, a failed read becomes a note; elsewhere it is an error. */
const readUnlessFigJam = async <T>(
  load: () => Promise<T>,
  orElse: (reason: string) => T
): Promise<T> => {
  try {
    return await load();
  } catch (err) {
    if (!isFigJam()) throw err;
    return orElse(messageOf(err));
  }
};

const layoutAction: Handler = (req) =>
  executeLayoutAction(req.type as LayoutRequestType, req.nodeIds, req.params, {
    getSceneNodeById,
  });

const pick = (value: object, ...keys: string[]): Record<string, unknown> =>
  Object.fromEntries(keys.map((key) => [key, (value as Record<string, unknown>)[key]]));

/** run_script, with its helpers and fonts loaded first. */
const runScriptRequest: Handler = async ({ params, requestId }, token) => {
  const { code, fonts, use } = params;
  if (typeof code !== "string") fail("run_script requires a `code` string parameter.");
  const wantsHelpers = Array.isArray(use) && use.length > 0;
  if (wantsHelpers && !token) {
    fail("run_script's use needs a tracked job, and this call has none.");
  }
  // An unknown helper fails before any font loads or the script runs.
  const helpers = wantsHelpers
    ? loadHelpers(
        figma.root,
        use.filter((name) => typeof name === "string")
      )
    : undefined;
  const outcome = await runScriptWithFonts(
    code,
    Array.isArray(fonts) ? fonts : undefined,
    params.fontsOptional === true,
    {
      load: (font) => figma.loadFontAsync(font),
      catalogue: fontCatalogue,
      run: (source) =>
        token
          ? runScript(source, undefined, {
              figma: guardFigma(figma, token, {
                onSetCurrentPage: (page) => activeTracker?.visit(page as PageNode),
              }),
              relay: {
                progress: scriptProgress((progress) => postJobProgress(requestId, progress)),
                cancelled: () => token.cancelled,
              },
              // Declared its own figma: no guard, so no cancel and no early queue release.
              onUnguarded: () => pluginJobs.markUnguarded(requestId),
              helpers,
              // Checked after its fonts loaded, just before the body runs.
              mayStart: () => !pastStart(requestId),
              tooLate: PREPARED_TOO_LATE_MESSAGE,
            })
          : runScript(source),
    }
  );
  // On the response's `error` channel, so the MCP layer marks the result as an error.
  if (!outcome.ok) {
    const Kind = outcome.notStarted ? NotStartedError : outcome.cancelled ? CancelledError : Error;
    throw new Kind(outcome.error);
  }
  return outcome;
};

/** Every request type, and what answers it. A handler returns the reply's data or throws. */
const handlers = {
  get_document: async (req) => {
    if (req.params.cursor !== undefined) return readNextPart(req, "get_document");
    const page = figma.currentPage as ReadNode;
    const options = readOptions(req, [page]);
    if (req.params.pageable !== true) return serializeNode(page, options);
    const deps = pagedReadDeps(options);
    const read = await readFromStart("get_document", page, undefined, deps, readCursors);
    if ("whole" in read) return read.whole;
    postReadDone(req);
    return read;
  },
  get_selection: async (req) => {
    const selection = [...figma.currentPage.selection];
    const options = readOptions(req, selection);
    const data = await Promise.all(selection.map((node) => serializeNode(node, options)));
    postPanelEvent("selection-sent", req.requestId, selection);
    return data;
  },
  get_layout_tree: ({ nodeIds, params }) =>
    getLayoutTree(nodeIds[0] || fail("rootId is required"), Number(params.maxNodes ?? 2000), {
      getNodeByIdAsync: (id) => figma.getNodeByIdAsync(id),
      fileKey: figma.fileKey,
      fileName: figma.root.name,
    }),
  get_node: async (req) => {
    const nodeId = oneId(req);
    const node = (await figma.getNodeByIdAsync(nodeId)) as SceneNode | PageNode | null;
    if (!node || (node as BaseNode).type === "DOCUMENT") return fail(`Node not found: ${nodeId}`);
    // The prototype scan has its own gate: plain get_node runs in every editor.
    const includePrototype = req.params.includePrototype === true;
    if (includePrototype) assertEditorSupports("get_node_prototype", editor());
    await loadIfPage(node);
    const data = await serializeNode(node, readOptions(req, [node]));
    if (!includePrototype) return data;
    return { ...data, prototype: await scanPrototype(node, undefined, prototypeContext()) };
  },
  get_prototype_connections: async ({ nodeIds, params }) =>
    getPrototypeConnections(
      (nodeIds[0] ? await findPrototypeNode(nodeIds[0]) : figma.currentPage) as PageNode,
      { maxNodes: num(params.maxNodes), includeEmpty: params.includeEmpty === true },
      prototypeContext()
    ),
  trace_prototype_flow: async ({ nodeIds, params }) =>
    tracePrototypeFlow(
      (await findPrototypeNode(
        nodeIds[0] ||
          fail("trace_prototype_flow requires a node id: pass the screen to start from.")
      )) as SceneNode,
      {
        maxScreens: num(params.maxScreens),
        maxNodesPerScreen: num(params.maxNodesPerScreen),
      },
      prototypeContext()
    ),
  get_styles: async () => {
    const notes: string[] = [];
    const read = async (label: string, load: () => Promise<BaseStyle[]>, ...keys: string[]) => {
      const styles = await readUnlessFigJam(load, (reason) => {
        notes.push(`${label} styles could not be read in this FigJam board: ${reason}`);
        return [];
      });
      return styles.map((style) => pick(style, "id", "name", ...keys));
    };
    const [paints, text, effects, grids] = await Promise.all([
      read("Paint", () => figma.getLocalPaintStylesAsync(), "paints"),
      read(
        "Text",
        () => figma.getLocalTextStylesAsync(),
        "fontSize",
        "fontName",
        "textDecoration",
        "lineHeight",
        "letterSpacing"
      ),
      read("Effect", () => figma.getLocalEffectStylesAsync(), "effects"),
      // FigJam has no layout grids, so their styles are not asked for.
      isFigJam() ? [] : read("Grid", () => figma.getLocalGridStylesAsync(), "layoutGrids"),
    ]);
    return { paints, text, effects, grids, ...(notes.length > 0 ? { notes } : {}) };
  },
  get_metadata: () => ({
    fileName: figma.root.name,
    editorType: figma.editorType,
    currentPageId: figma.currentPage.id,
    currentPageName: figma.currentPage.name,
    pageCount: figma.root.children.length,
    pages: figma.root.children.map(({ id, name }) => ({ id, name })),
  }),
  get_design_context: async (req) => {
    const header = () => ({
      fileName: figma.root.name,
      currentPage: { id: figma.currentPage.id, name: figma.currentPage.name },
      selectionCount: figma.currentPage.selection.length,
    });
    // A cursor names its root and depth; nodeId, depth and the selection are not read.
    if (req.params.cursor !== undefined) {
      const part = await readNextPart(req, "get_design_context");
      return { ...header(), rootCount: 1, ...part };
    }
    // Floored: a cursor carries the depth and accepts only a whole number of 0 or more.
    const depth = Math.max(0, Math.floor(num(req.params.depth) ?? 2));
    const [requestedId] = req.nodeIds;
    let roots = selectionOrPage();
    if (typeof requestedId === "string") {
      const requested = await findNode(
        requestedId,
        "get_document or get_selection, or omit nodeId to describe the selection."
      );
      if (requested.type === "DOCUMENT") {
        fail(
          `${requestedId} is the document root. Pass a page id (see get_metadata) or a node id instead.`
        );
      }
      roots = [(await loadIfPage(requested)) as SceneNode | PageNode];
    }
    const options = readOptions(req, roots, depth);
    const { selection } = figma.currentPage;
    const read = await readContext(roots, depth, options, req.params.pageable === true);
    if (typeof requestedId !== "string") {
      postPanelEvent("selection-sent", req.requestId, selection);
    }
    if ("context" in read) return { ...header(), selectionCount: selection.length, ...read };
    postReadDone(req);
    return { ...header(), rootCount: roots.length, ...read };
  },
  get_variable_defs: () =>
    readUnlessFigJam<object>(
      async () => {
        const collections = await figma.variables.getLocalVariableCollectionsAsync();
        const describeVariable = (variable: Variable) => ({
          ...pick(variable, "id", "name", "resolvedType"),
          valuesByMode: Object.fromEntries(
            Object.entries(variable.valuesByMode).map(([modeId, value]) => [
              modeId,
              serializeVariableValue(value),
            ])
          ),
        });
        return {
          collections: await Promise.all(
            collections.map(async ({ id, name, modes, variableIds }) => {
              const variables = await Promise.all(
                variableIds.map((variableId) => figma.variables.getVariableByIdAsync(variableId))
              );
              return {
                id,
                name,
                modes: modes.map((mode) => pick(mode, "modeId", "name")),
                variables: variables.flatMap((v) => (v ? [describeVariable(v)] : [])),
              };
            })
          ),
        };
      },
      (reason) => ({
        collections: [],
        note: `Variables could not be read in this FigJam board (${reason}). get_styles and get_document still work here.`,
      })
    ),
  get_screenshot: async ({ nodeIds, params, requestId }) => {
    const named = nodeIds.length > 0;
    const targets = named
      ? (await Promise.all(nodeIds.map((id) => figma.getNodeByIdAsync(id)))).filter(isSceneNode)
      : [...figma.currentPage.selection];
    if (targets.length === 0) fail("No nodes to export. Select nodes or provide nodeIds.");
    // One at a time: every export travels in one socket message, so each is checked on its own,
    // then a running total decides when to refuse.
    const isRaster = !["SVG", "PDF"].includes(screenshotFormat(params));
    const countFitted = createTotalGuard(targets.length);
    const countFull = createTotalGuard(targets.length, MAX_FULL_EXPORT_BYTES, isRaster);
    const exports: Array<Record<string, unknown>> = [];
    for (const node of targets) {
      exports.push(await exportNode(node, params, countFitted, countFull));
    }
    if (!named) postPanelEvent("selection-sent", requestId, targets);
    return { exports };
  },
  set_node_visibility: async ({ params: { items } }) => {
    if (!Array.isArray(items) || items.length === 0) {
      return fail("items is required for set_node_visibility");
    }
    const results: object[] = [];
    for (const { nodeId, visible } of items) {
      const node = await figma.getNodeByIdAsync(nodeId);
      if (!isSceneNode(node)) {
        results.push({ nodeId, error: `Node not found: ${nodeId}` });
        continue;
      }
      const previousVisible = node.visible;
      node.visible = visible;
      results.push({ nodeId, previousVisible, visible });
    }
    return { results };
  },
  set_text_content: async (req) => {
    const nodeId = oneId(req);
    const text = str(req.params.text) ?? fail("text is required for set_text_content");
    const target = await getTextTargetById(nodeId, req.type, (id) => figma.getNodeByIdAsync(id));
    await loadFontsForTextNode(target.text);
    const previousCharacters = target.text.characters;
    target.text.characters = text;
    return {
      nodeId: target.node.id,
      nodeName: target.node.name,
      previousCharacters,
      characters: target.text.characters,
    };
  },
  set_text_properties: async (req) => {
    const { params } = req;
    const target = await getTextTargetById(oneId(req), req.type, (id) =>
      figma.getNodeByIdAsync(id)
    );
    // Refuse what the target cannot take before the first write.
    assertTextPropertiesSupported(target, params);
    const { node, text } = target;
    await loadFontsForTextNode(text);

    const applied: Record<string, unknown> = {};
    const { fontFamily, fontStyle, lineHeightPx, letterSpacingPx } = params;
    if (typeof fontFamily === "string" || typeof fontStyle === "string") {
      const current = typeof text.fontName === "symbol" ? null : text.fontName;
      const family = str(fontFamily) ?? current?.family;
      const style = str(fontStyle) ?? current?.style;
      text.fontName =
        family && style
          ? await ensureFont(family, style)
          : fail(
              "fontFamily and fontStyle must resolve to a concrete font for set_text_properties"
            );
      applied.fontName = text.fontName;
    }
    const px = (value: unknown) =>
      typeof value === "number" ? { unit: "PIXELS", value } : undefined;
    const write = (to: object, values: Params, rules: Parameters<typeof assign>[2]) => {
      // Read back: Figma may round what it was given.
      Object.assign(applied, pick(to, ...Object.keys(assign(to, values, rules))));
    };
    write(text, params, { fontSize: "number" });
    write(node, params, {
      textAlignHorizontal: TEXT_ALIGN,
      textAlignVertical: ["TOP", "CENTER", "BOTTOM"],
      textAutoResize: TEXT_AUTO_RESIZE,
    });
    write(
      text,
      { lineHeight: px(lineHeightPx), letterSpacing: px(letterSpacingPx) },
      { lineHeight: "object", letterSpacing: "object" }
    );
    if (typeof params.fillHex === "string") {
      text.fills = [solid(params.fillHex, params.fillOpacity)];
      applied.fillHex = params.fillHex;
      applied.fillOpacity = num(params.fillOpacity) ?? 1;
    }
    if (typeof params.x === "number" || typeof params.y === "number") {
      positionNode(node, params);
      Object.assign(applied, pick(node, "x", "y"));
    }
    if (typeof params.width === "number" || typeof params.height === "number") {
      resizeNode(node, params);
      Object.assign(applied, pick(node, "width", "height"));
    }
    return { nodeId: node.id, nodeName: node.name, applied };
  },
  set_node_properties: async ({ nodeIds, params }) => {
    // Each id once, in the order first given.
    const ids = [...new Set(nodeIds)];
    if (ids.length === 0) fail("set_node_properties requires nodeId or nodeIds.");
    const patch = readNodePropertyPatch(params);
    if (Object.keys(patch).length === 0) {
      fail("At least one property is required for set_node_properties");
    }
    // Find and check every node before writing to any, so a missing id or an unsupported
    // property cannot leave part of the batch applied.
    const nodes = await Promise.all(ids.map(getSceneNodeById));
    for (const node of nodes) preflightNodeProperties(node, patch);
    const results = nodes.map((node) => {
      const applied = applyNodeProperties(node, patch);
      return { nodeId: node.id, nodeName: node.name, applied };
    });
    return results.length === 1 ? results[0] : { updatedCount: results.length, results };
  },
  set_solid_fill: async (req) => {
    const node = await oneNode(req);
    const hex = str(req.params.hex) ?? fail("hex is required");
    const target = paintTarget(req.params.target);
    const paint = solid(hex, req.params.opacity);
    setPaint(node, target, paint);
    const applied = { target, hex, opacity: paint.opacity };
    return { nodeId: node.id, nodeName: node.name, applied };
  },
  set_gradient_fill: async (req) => {
    const node = await oneNode(req);
    const { gradientStops: stops, gradientTransform, opacity } = req.params;
    const target = paintTarget(req.params.target);
    const kind = str(req.params.gradientType) ?? "LINEAR";
    if (!GRADIENTS.includes(kind)) fail(`Unsupported gradient type: ${kind}`);
    if (!Array.isArray(stops) || stops.length < 2) {
      return fail("gradientStops must have at least 2 entries");
    }
    const type = `GRADIENT_${kind}` as GradientPaint["type"];
    setPaint(node, target, {
      type,
      gradientStops: stops.map((stop) => ({
        position: stop.position,
        color: { ...parseHexColor(stop.hex), a: stop.opacity ?? 1 },
      })),
      // The identity by default: horizontal, left to right.
      gradientTransform:
        Array.isArray(gradientTransform) && gradientTransform.length === 2
          ? (gradientTransform as unknown as Transform)
          : [
              [1, 0, 0],
              [0, 1, 0],
            ],
      opacity: num(opacity) ?? 1,
    });
    const applied = { target, gradientType: type, stops: stops.length };
    return { nodeId: node.id, nodeName: node.name, applied };
  },
  set_effects: async (req) => {
    const node = await oneNode(req);
    if (!("effects" in node)) return fail(`Node does not support effects: ${node.id}`);
    const { effects } = req.params;
    if (!Array.isArray(effects)) return fail("effects must be an array (pass [] to clear)");
    node.effects = effects.map(buildEffect);
    return { nodeId: node.id, nodeName: node.name, applied: { count: effects.length } };
  },
  set_stroke_properties: async (req) => {
    const node = await oneNode(req);
    const pattern = req.params.dashPattern;
    if (Array.isArray(pattern)) {
      const bad = pattern.findIndex((n) => typeof n !== "number" || n < 0);
      if (bad >= 0) fail(`dashPattern[${bad}] must be a non-negative number`);
    }
    const applied = assign(
      node,
      { ...req.params, dashPattern: Array.isArray(pattern) ? pattern : undefined },
      {
        strokeWeight: "number",
        strokeAlign: ["INSIDE", "OUTSIDE", "CENTER"],
        dashPattern: "object",
        strokeCap: "string",
        strokeJoin: "string",
      },
      (key) => fail(`Node does not support ${key}: ${node.id}`)
    );
    return { nodeId: node.id, nodeName: node.name, applied };
  },
  set_auto_layout: async (req) => {
    const node = await oneNode(req);
    if (node.type === "SECTION") {
      fail(`Auto-layout is not supported on sections in Figma's API: ${node.id}`);
    }
    if (!("layoutMode" in node)) fail(`Node does not support auto-layout: ${node.id}`);
    const applied = assign(node, req.params, AUTO_LAYOUT_PROPERTIES);
    return { nodeId: node.id, nodeName: node.name, applied };
  },
  create_page: async ({ params }) => {
    const page = figma.createPage();
    if (typeof params.name === "string") page.name = params.name;
    // With documentAccess "dynamic-page", assigning figma.currentPage throws.
    if (params.setAsCurrent === true) await figma.setCurrentPageAsync(page);
    return {
      pageId: page.id,
      pageName: page.name,
      index: figma.root.children.indexOf(page),
      isCurrentPage: figma.currentPage.id === page.id,
    };
  },
  create_frame: async ({ params }) =>
    describeCreated(
      await create(
        params,
        () => figma.createFrame(),
        (frame) => {
          frame.resize(num(params.width) ?? 100, num(params.height) ?? 100);
          paintFromParams(frame, { ...params, strokeHex: undefined });
        }
      )
    ),
  create_text: async ({ params }) => {
    const text = await create(
      params,
      () => figma.createText(),
      async (node) => {
        const { fontFamily, fontStyle } = params;
        node.fontName = await ensureFont(str(fontFamily) ?? "Inter", str(fontStyle) ?? "Regular");
        assign(node, params, { characters: "string", fontSize: "number" });
        if (typeof params.fillHex === "string") {
          node.fills = [solid(params.fillHex, params.fillOpacity)];
        }
        assign(node, params, {
          textAlignHorizontal: TEXT_ALIGN,
          textAutoResize: TEXT_AUTO_RESIZE,
        });
        resizeNode(node, params);
      }
    );
    return { ...describeCreated(text), characters: text.characters };
  },
  create_shape: async ({ params }) => {
    const { shapeType } = params;
    if (shapeType === "LINE" && typeof params.fillHex === "string") {
      fail("LINE shapes do not support fillHex — use strokeHex instead");
    }
    if (shapeType === "LINE" && typeof params.strokeHex !== "string") {
      fail(
        "LINE shapes require strokeHex (lines have no fill, so without a stroke they are invisible)"
      );
    }
    const make = createShape[shapeType as keyof typeof createShape] ?? createShape.RECTANGLE;
    const shape = await create<SceneNode>(params, make, (node) => {
      resizeNode(node, params);
      paintFromParams(node, params);
      assign(node, params, { rotation: "number", strokeWeight: "number" });
      if ("cornerRadius" in node) assign(node, params, { cornerRadius: "number" });
    });
    return { ...describeCreated(shape), shapeType };
  },
  create_image: async ({ params }) => {
    const { imageBase64, imageHash, targetNodeId, width, height } = params;
    if (Boolean(str(imageBase64)) === Boolean(str(imageHash))) {
      fail("create_image needs exactly one of imageBase64 and imageHash");
    }
    const scaleMode = params.scaleMode === "FIT" ? "FIT" : "FILL";
    let retries = 0;
    let knownSize: { width: number; height: number } | undefined;
    // Bytes are uploaded (with retries) and a hash is looked up; either gives the image.
    const getImage = async (): Promise<Image> => {
      if (!imageBase64) return imageFromHash((h) => figma.getImageByHash(h), imageHash);
      let bytes: Uint8Array;
      try {
        bytes = figma.base64Decode(imageBase64);
      } catch {
        return fail("Invalid base64 image payload");
      }
      // A failed upload still says what its retries cost.
      const spend = newRetrySpend();
      const uploaded = await retryTransient(() => uploadImage((b) => figma.createImage(b), bytes), {
        spend,
      }).catch((error: unknown) => {
        throw withSpentRetries(error, spend);
      });
      knownSize = uploaded.value.imageSize;
      retries = uploaded.retries;
      return uploaded.value.image;
    };
    const answer = (node: object, image: Image) => ({
      ...node,
      imageHash: image.hash,
      ...(retries > 0 ? { retries } : {}),
    });

    if (typeof targetNodeId === "string") {
      const target = (await figma.getNodeByIdAsync(targetNodeId)) as RectangleNode | null;
      if (!target) return fail(targetNotFound(targetNodeId));
      // A bad target is refused before the upload, so it leaves no orphan image.
      const replace = params.replaceFills === true;
      const { image, fills } = await prepareImageFill(
        target,
        replace,
        figma.mixed,
        scaleMode,
        getImage
      );
      target.fills = fills as Paint[];
      return answer({ nodeId: target.id, nodeType: target.type, nodeName: target.name }, image);
    }

    const image = await getImage();
    const size = knownSize ?? (await retryTransient(() => image.getSizeAsync())).value;
    // One side given: the other keeps the image's proportions.
    const ratio = size.width / size.height;
    const node = await create(
      params,
      () => figma.createRectangle(),
      (rectangle) => {
        rectangle.resize(
          num(width) ?? (isNumber(height) ? height * ratio : size.width),
          num(height) ?? (isNumber(width) ? width / ratio : size.height)
        );
        rectangle.fills = [{ type: "IMAGE", imageHash: image.hash, scaleMode }];
        assign(rectangle, params, { cornerRadius: "number" });
      }
    );
    return answer(describeCreated(node), image);
  },
  create_svg: async ({ params }) => {
    if (!str(params.svgText)?.trim()) {
      fail("svgText is required for create_svg. Pass SVG markup or a .svg file path.");
    }
    const node = await create(
      params,
      () => figma.createNodeFromSvg(params.svgText),
      (svg) => resizeNode(svg, params)
    );
    return { ...describeCreated(node), nodeType: node.type, childCount: node.children.length };
  },
  import_html_layers: async (req) => {
    const { params } = req;
    // The import's deadline and retry budget start before any await: a slow parent lookup counts
    // too. A relay from before jobs stops waiting 180 s after it sent the call, queue included.
    const tally = newImportTally(
      Date.now,
      relayKeepsJob(req)
        ? undefined
        : dispatchDeadline(req, Date.now()) - (LEGACY_WAIT_MS - HTML_IMPORT_DEADLINE_MS)
    );
    const root = params.layers;
    if (typeof root?.type !== "string") {
      fail("layers (an html-figma LayerNode tree) is required for import_html_layers");
    }
    // The relay's keys on the root are data, not node properties: take them off before the
    // renderer assigns the root.
    const { relayImages, relaySkipped } = takeRelayFields(root);
    tally.relayImages = relayImages;
    const depth = htmlLayerDepth(root);
    if (depth > MAX_HTML_LAYER_DEPTH) fail(htmlDepthRefusal(depth));

    // The parent is found first, each lookup raced against the deadline, and the wrapper is
    // created, appended and placed in one step that checks the deadline again.
    const wrapper = await placeImportWrapper(
      tally,
      async () =>
        typeof params.parentId === "string"
          ? findImportParent<ParentNode & ImportParent>(
              params.parentId,
              {
                getNodeByIdAsync: (id) => figma.getNodeByIdAsync(id),
                supportsChildren: (node: BaseNode) => supportsChildren(node),
                visitPage: (page) => activeTracker?.visit(page as PageNode, { untouched: true }),
              },
              tally
            )
          : undefined,
      () => {
        const frame = figma.createFrame();
        frame.name = str(params.name) || "imported layers";
        frame.resize(Math.max(num(root.width) ?? 100, 1), Math.max(num(root.height) ?? 100, 1));
        frame.fills = [];
        frame.clipsContent = true;
        return frame;
      },
      (frame) => positionNode(frame, params),
      // The lookup may have outlasted the job's own start deadline, which is the relay's.
      () => !pastStart(req.requestId)
    );

    // The renderer catches a layer's error and goes on, so count the tree up front and compare
    // with how many layers rendered.
    const expectedLayerCount = countLayers(root);
    let layerCount = 0;
    const progress = toolProgress(req);
    await addLayersToFrame(
      [root],
      wrapper,
      () => progress(++layerCount, expectedLayerCount, "layers imported"),
      tally
    );
    const missing = expectedLayerCount - layerCount;
    return {
      ...describeCreated(wrapper),
      layerCount,
      expectedLayerCount,
      ...(tally.imageRetries > 0 ? { imageRetries: tally.imageRetries } : {}),
      ...buildImportReport(
        relaySkipped,
        tally.imagesDropped,
        params.relayReport,
        tally.firstUploadError
      ),
      ...(missing > 0
        ? { warning: partialImportWarning(missing, expectedLayerCount, wrapper.id, tally) }
        : {}),
    };
  },
  duplicate_nodes: async (req) => {
    // Check every node before the first clone, so a refusal copies nothing.
    const originals = await allNodes(req);
    for (const node of originals) {
      if (typeof (node as Partial<FrameNode>).clone !== "function") {
        fail(`Node does not support duplication: ${node.id}`);
      }
      assertDuplicableInPlace(req.type, node);
    }
    return duplicateInPlace(originals);
  },
  fit_to_content: layoutAction,
  distribute_horizontally: layoutAction,
  distribute_vertically: layoutAction,
  align_to_grid: layoutAction,
  place_below: layoutAction,
  place_right_of: layoutAction,
  duplicate_with_offset: layoutAction,
  reparent_nodes: async (req) => {
    oneId(req);
    const parentId = str(req.params.parentId) ?? fail("parentId is required for reparent_nodes");
    const parent = await getParentNodeById(parentId);
    const moved = [];
    for (const nodeId of req.nodeIds) {
      const node = await getSceneNodeById(nodeId);
      parent.appendChild(node);
      moved.push({ nodeId: node.id, nodeName: node.name, parentId: node.parent?.id });
    }
    return { movedCount: moved.length, moved };
  },
  group_nodes: async (req) => {
    const nodes = await allNodes(req);
    let parent: BaseNode | null | undefined = await optionalParent(req.params.parentId);
    if (!parent) {
      parent = nodes[0].parent;
      if (!parent || nodes.some((node) => node.parent?.id !== parent?.id)) {
        fail("group_nodes requires all nodes to share a parent, or pass parentId explicitly");
      }
    }
    if (!parent || !supportsChildren(parent)) {
      return fail("Shared parent does not support children");
    }
    const group = figma.group(nodes, parent);
    if (typeof req.params.name === "string") group.name = req.params.name;
    return {
      nodeId: group.id,
      nodeName: group.name,
      parentId: group.parent?.id,
      childIds: group.children.map((child) => child.id),
    };
  },
  ungroup_node: async (req) => {
    const node = await oneNode(req);
    if (node.type !== "GROUP" && node.type !== "FRAME") {
      return fail(`ungroup_node only works on GROUP or FRAME nodes, got ${node.type}`);
    }
    const parentId = node.parent?.id;
    return { parentId, orphanIds: figma.ungroup(node).map((orphan) => orphan.id) };
  },
  set_selection: async ({ nodeIds }) => {
    const nodes = await Promise.all(nodeIds.map(getSceneNodeById));
    figma.currentPage.selection = nodes;
    return { selectedCount: nodes.length, selectedIds: nodes.map((node) => node.id) };
  },
  scroll_and_zoom_into_view: async (req) => {
    const nodes = await allNodes(req);
    figma.viewport.scrollAndZoomIntoView(nodes);
    return { framedCount: nodes.length, framedIds: nodes.map((node) => node.id) };
  },
  delete_nodes: async (req) => {
    if (req.params.confirm !== true) fail("delete_nodes requires confirm: true");
    const nodes = await allNodes(req);
    const deletions = nodes.map((node) => ({
      nodeId: node.id,
      nodeName: node.name,
      parentId: node.parent?.id,
    }));
    for (const node of nodes) node.remove();
    return { deletedCount: deletions.length, deletions };
  },
  get_motion_styles: () => ({
    styles:
      typeof figma.motion?.figmaAnimationStyles === "function"
        ? figma.motion.figmaAnimationStyles()
        : fail("figma.motion.figmaAnimationStyles is not available in this Figma version"),
  }),
  get_node_motion: async (req) =>
    pick(
      await motionNode(req, "animations"),
      "animationStyles",
      "animations",
      "manualKeyframeTracks",
      "timelines"
    ),
  apply_animation_style: async (req) => {
    const styleId =
      str(req.params.styleId) ?? fail("styleId is required for apply_animation_style");
    const node = await motionNode(req, "applyAnimationStyle");
    node.applyAnimationStyle(styleId, req.params.animationStyleData);
    return { nodeId: node.id, animationStyles: node.animationStyles };
  },
  remove_animation_style: async (req) => {
    const node = await motionNode(req, "removeAnimationStyle");
    const styleId = str(req.params.animationStyleId);
    const styleIds =
      styleId !== undefined ? [styleId] : (node.animationStyles ?? []).map((style) => style.id);
    for (const id of styleIds) node.removeAnimationStyle(id);
    return { nodeId: node.id, animationStyles: node.animationStyles };
  },
  apply_manual_keyframe_track: async (req) => {
    const { field, track } = req.params;
    if (!field || !track) fail("field and track are required for apply_manual_keyframe_track");
    const node = await motionNode(req, "applyManualKeyframeTrack");
    node.applyManualKeyframeTrack(field, track);
    return { nodeId: node.id, manualKeyframeTracks: node.manualKeyframeTracks };
  },
  remove_manual_keyframe_track: async (req) => {
    const { field } = req.params;
    if (!field) fail("field is required for remove_manual_keyframe_track");
    const node = await motionNode(req, "removeManualKeyframeTrack");
    node.removeManualKeyframeTrack(field);
    return { nodeId: node.id, manualKeyframeTracks: node.manualKeyframeTracks };
  },
  set_timeline_duration: async (req) => {
    const { timelineId, duration } = req.params;
    if (typeof timelineId !== "string" || typeof duration !== "number") {
      fail("timelineId and duration are required for set_timeline_duration");
    }
    const node = await motionNode(req, "setTimelineDuration");
    node.setTimelineDuration(timelineId, duration);
    return { nodeId: node.id, timelines: node.timelines };
  },
  run_script: runScriptRequest,
  // run_script with fonts to preload. Its own type, so a plugin that predates font preloading
  // refuses it instead of running it without the fonts.
  run_script_fonts: runScriptRequest,
  script_helpers: ({ params: { action, name, code } }) => {
    if (action === "save") return saveHelper(figma.root, name, code);
    if (action === "delete") return deleteHelper(figma.root, name);
    if (action === "list") return { helpers: listHelpers(figma.root) };
    return fail("script_helpers action must be save, list or delete.");
  },
  file_notes: ({ params: { action, text }, agent }) => {
    if (action === "read") return readNotes(figma.root);
    if (action === "append") return appendNote(figma.root, text, agent);
    if (action === "replace") return replaceNotes(figma.root, text, agent);
    return fail("file_notes action must be read, append or replace.");
  },
  get_context_for_code_connect: async ({ nodeIds: [nodeId] }) => {
    if (!nodeId) fail("get_context_for_code_connect requires a node id.");
    const node = await figma.getNodeByIdAsync(nodeId);
    if (!node) return fail(`Node ${nodeId} not found in this file. Check the id and the fileKey.`);
    const main = node.type === "INSTANCE" ? await node.getMainComponentAsync() : null;
    return describeForCodeConnect(node as never, main?.id);
  },
  create_sticky: async ({ params }) =>
    describeFigJam(
      await create(
        params,
        () => figma.createSticky(),
        async (sticky) => {
          assign(sticky, params, { isWideWidth: "boolean" });
          // FigJam text needs its font loaded before characters change, as design text does.
          await figma.loadFontAsync(sticky.text.fontName as FontName);
          assign(sticky.text, { characters: params.text }, { characters: "string" });
        }
      )
    ),
  create_shape_with_text: async ({ params }) =>
    describeFigJam(
      await create(
        params,
        () => figma.createShapeWithText(),
        async (shape) => {
          const { text } = shape;
          // A new shape takes the one last picked in the toolbar; the tool promises SQUARE.
          shape.shapeType = (str(params.shapeType) ?? "SQUARE") as ShapeWithTextNode["shapeType"];
          // The label's current font must be loaded before its text changes, and a new one before
          // it is assigned.
          const current = text.fontName as FontName;
          await figma.loadFontAsync(current);
          const { fontFamily, fontStyle, textFillHex } = params;
          if (typeof fontFamily === "string" || typeof fontStyle === "string") {
            text.fontName = await ensureFont(
              str(fontFamily) ?? current.family,
              str(fontStyle) ?? current.style
            );
          }
          assign(
            text,
            { characters: params.text, fontSize: params.fontSize },
            { characters: "string", fontSize: "number" }
          );
          if (typeof textFillHex === "string") {
            text.fills = [solid(textFillHex, params.textFillOpacity)];
          }
          paintFromParams(shape, params);
          assign(shape, params, { strokeWeight: "number" });
          if (isNumber(params.width) && isNumber(params.height)) {
            shape.resize(params.width, params.height);
          }
          assign(shape, params, { rotation: "number" });
        }
      )
    ),
  create_connector: async ({ params }) => {
    const [start, end] = (["start", "end"] as const).map((side): ConnectorEnd => {
      const nodeId = params[`${side}NodeId`];
      const x = params[`${side}X`];
      const y = params[`${side}Y`];
      if (typeof nodeId === "string") return { nodeId, anchor: params[`${side}Anchor`] };
      if (typeof x === "number" && typeof y === "number") return { position: { x, y } };
      return fail(
        `create_connector needs ${side}NodeId, or both ${side}X and ${side}Y, for its ${side}.`
      );
    });
    const parent = await optionalParent(params.parentId);
    // Everything a connector joins must be on the page it is drawn on; checked before creating.
    const targetPage = parent ? pageOf(parent) : figma.currentPage;
    for (const joined of [start, end]) {
      if (!("nodeId" in joined)) continue;
      const endpoint = await figma.getNodeByIdAsync(joined.nodeId);
      if (!isSceneNode(endpoint)) {
        return fail(
          `Connector endpoint ${joined.nodeId} is not a node on this board. Check the id with get_document and the fileKey with list_files.`
        );
      }
      const endpointPage = pageOf(endpoint);
      if (targetPage && endpointPage && endpointPage.id !== targetPage.id) {
        fail(
          `Connector endpoint ${joined.nodeId} is on another page (${endpointPage.name}). Draw the connector on that page, or move the node first.`
        );
      }
    }
    const created: SceneNode[] = [];
    const connector = await removeOnFailure(created, async () => {
      const connector = figma.createConnector();
      created.push(connector);
      assign(connector, params, { name: "string" });
      // Join the parent first, so node ends attach in their final parent.
      parent?.appendChild(connector);
      if ("nodeId" in start && "nodeId" in end) {
        attachConnector(connector, start.nodeId, end.nodeId, {
          start: start.anchor,
          end: end.anchor,
        });
      } else {
        // A connector takes the toolbar's line type, and a straight one refuses side magnets:
        // set it before any node end.
        connector.connectorLineType = "ELBOWED";
        const mixed = "nodeId" in start || "nodeId" in end;
        const endpoint = (side: ConnectorEnd): ConnectorEndpoint => {
          if ("nodeId" in side) {
            return { endpointNodeId: side.nodeId, magnet: magnetFor(side.anchor) };
          }
          return mixed
            ? freeEndBesideNode(parent, side.position)
            : { position: toCanvasPoint(parent, side.position) };
        };
        connector.connectorStart = endpoint(start);
        connector.connectorEnd = endpoint(end);
      }
      paintFromParams(connector, { strokeHex: params.strokeHex });
      assign(connector, params, { strokeWeight: "number" });
      if (typeof params.text === "string" && params.text !== "") {
        await figma.loadFontAsync(labelFont(connector.text.fontName as FontName));
        connector.text.characters = params.text;
      }
      // Figma moves a connector with a node end into the closest container its ends share; one
      // that ended up elsewhere is removed, not returned under a parent nobody asked for.
      const placed = connector.parent;
      if (parent && placed?.id !== parent.id) {
        fail(
          `Figma put the connector in ${placed?.name} (${placed?.id}), not in ${parent.name} (${parent.id}): a connector stays in the closest container its node ends share. Pass parentId ${placed?.id}, or move the endpoint nodes so ${parent.id} is the closest container they share.`
        );
      }
      return connector;
    });
    return {
      nodeId: connector.id,
      nodeName: connector.name,
      type: connector.type,
      parentId: connector.parent?.id,
      startNodeId: "nodeId" in start ? start.nodeId : undefined,
      endNodeId: "nodeId" in end ? end.nodeId : undefined,
    };
  },
  create_section: async ({ params }) =>
    describeFigJam(
      await create(
        params,
        () => figma.createSection(),
        (section) => {
          if (isNumber(params.width) && isNumber(params.height)) {
            section.resizeWithoutConstraints(params.width, params.height);
          }
          paintFromParams(section, { ...params, strokeHex: undefined });
          assign(section, params, { sectionContentsHidden: "boolean" });
        }
      )
    ),
  render_diagram: async (req) => {
    // Parsed and laid out server-side; readDiagramPayload refuses anything this could not draw
    // exactly, before anything is created.
    const { kind, nodes, edges, segments } = readDiagramPayload(req.params.diagram);
    const origin = placementOrigin(
      figma.currentPage.children
        .map((child) => child.absoluteBoundingBox)
        .filter((box): box is Box => box !== null)
    );
    const at = ({ x, y }: Vector): Vector => ({ x: origin.x + x, y: origin.y + y });
    const created: SceneNode[] = [];
    const shapeIds = new Map<string, string>();
    // Every new shape and connector starts in the same default font.
    const loadFont = fontLoader((font) => figma.loadFontAsync(font));
    const progress = toolProgress(req);
    const steps = nodes.length + edges.length + segments.length;
    const drawn = (): void => progress(created.length, steps, "shapes and connectors drawn");
    const drawLine = async (
      line: RenderEdge | RenderSegment,
      place: (connector: ConnectorNode) => void
    ): Promise<void> => {
      const connector = figma.createConnector();
      created.push(connector);
      place(connector);
      await styleConnector(connector, line, loadFont);
      drawn();
    };
    try {
      await removeOnFailure(created, async () => {
        for (const item of nodes) {
          const shape = figma.createShapeWithText();
          created.push(shape);
          shape.shapeType = shapeFor(item.shape);
          await loadFont(shape.text.fontName as FontName);
          shape.text.characters = item.label;
          shape.resize(item.width, item.height);
          positionNode(shape, at(item));
          if (item.shape === "start" || item.shape === "end") {
            shape.fills = [{ type: "SOLID", color: { r: 0.12, g: 0.12, b: 0.12 } }];
          }
          shapeIds.set(item.id, shape.id);
          drawn();
        }
        for (const edge of edges) {
          await drawLine(edge, (connector) =>
            attachConnector(connector, shapeIds.get(edge.from)!, shapeIds.get(edge.to)!)
          );
        }
        for (const segment of segments) {
          await drawLine(segment, (connector) => {
            connector.connectorLineType = "STRAIGHT";
            connector.connectorStart = { position: at(segment.start) };
            connector.connectorEnd = { position: at(segment.end) };
          });
        }
      });
    } catch (err) {
      fail(`Drawing the diagram failed, and nothing was left on the board: ${messageOf(err)}`);
    }
    figma.currentPage.selection = created;
    figma.viewport.scrollAndZoomIntoView(created);
    postPanelEvent("diagram-drawn", req.requestId, created);
    return {
      kind,
      createdNodeIds: created.map((node) => node.id),
      nodeCount: nodes.length,
      connectorCount: edges.length + segments.length,
      origin,
    };
  },
  // The reads from here on are absent from CAPABILITIES: they work in every editor.
  list_fonts: ({ params }) =>
    listFonts(fontCatalogue, { family: str(params.family), refresh: params.refresh === true }),
  find_free_space: ({ params }) => {
    const width = num(params.width);
    const height = num(params.height);
    if (width === undefined || height === undefined) {
      return fail("find_free_space needs width and height.");
    }
    return findFreeSpaceInFile(
      {
        pageId: str(params.pageId),
        sectionId: str(params.sectionId),
        nearNodeId: str(params.nearNodeId),
        prefer: params.prefer === "below" || params.prefer === "right" ? params.prefer : undefined,
        gap: num(params.gap),
        width,
        height,
      },
      figma as never
    );
  },
  check_layout: async ({ nodeIds: [nodeId], params }) => {
    let roots = selectionOrPage();
    if (nodeId) {
      const found = await figma.getNodeByIdAsync(nodeId);
      if (!found || found.type === "DOCUMENT") {
        return fail(`Node not found: ${nodeId}. Check the id with get_selection or get_metadata.`);
      }
      roots = [found as SceneNode | PageNode];
    }
    for (const root of roots) await loadOwningPage(root as never);
    const deep = params.deep === true;
    // No progress tick: the walk is bounded and short, and in a background tab every pause waits
    // on a throttled timer.
    return runLayoutCheck(roots as never, {
      deep,
      maxFindings: num(params.maxFindings),
      fonts: fontCatalogue,
      ...(deep ? await loadColourSources(figma as never) : {}),
    });
  },
  cancel_job: ({ params: { jobId } }) => {
    // Not an editing request, so it never waits behind the job it stops. A job still waiting in
    // the edit queue is simply removed.
    if (typeof jobId === "string" && editQueue.remove(jobId)) {
      return {
        jobId,
        outcome: "cancelled",
        message: "Removed from the queue before it started. Nothing was changed.",
      };
    }
    const answer = cancelJob(pluginJobs, jobId);
    // A script that ignores the cancel must not hold the queue: 10 s on, the next call starts,
    // unless the script turns out by then to run without the guard.
    if (answer.outcome === "cancelled") {
      editQueue.cancelRequested(answer.jobId, () => !pluginJobs.unguarded(answer.jobId));
    }
    return answer;
  },
  whoami: async () => {
    const who = await whoami(() => figma.currentUser);
    await planLimits.load();
    return withLimits(who, planLimits.get());
  },
  get_libraries: ({ params }) => getLibraries(() => figma.teamLibrary, str(params.collectionKey)),
  import_library_asset: ({ params }) =>
    importLibraryAsset(
      {
        component: (key) => figma.importComponentByKeyAsync(key),
        componentSet: (key) => figma.importComponentSetByKeyAsync(key),
        style: (key) => figma.importStyleByKeyAsync(key),
        variable: (key) => figma.variables.importVariableByKeyAsync(key),
      },
      params.kind,
      params.key
    ),
  search_design_system: async (req) => {
    const allPages = req.params.allPages === true;
    const progress = toolProgress(req);
    // Loading every page can take minutes on a large file: say it has begun.
    if (allPages) progress(0, undefined, "loading every page");
    return searchDesignSystem(
      req.params.query,
      {
        nodes: await findSearchableNodes(figma as never, allPages),
        allPages,
        readTeamLibrary: () => figma.teamLibrary,
        onProgress: (done, total) => progress(done, total, "instances resolved"),
      },
      req.params.limit
    );
  },
} satisfies Record<string, Handler>;

type RequestType = keyof typeof handlers;

/** An error's answer code. The relay trusts it, not the message. */
const codeOf = (error: unknown): PluginResponse["code"] =>
  error instanceof NotStartedError
    ? NOT_STARTED_CODE
    : error instanceof CancelledError
      ? "cancelled"
      : (errorCode(error) ?? "tool-error");

const handleRequest = async (
  request: ServerRequest,
  token?: CancelToken
): Promise<PluginResponse> => {
  const { type, requestId, params = {} } = request;
  let known = true;
  try {
    // Refuses a tool this editor cannot run before it fails deep inside the Plugin API. Listing
    // helpers and reading notes only read, so they skip the gate their other actions have.
    const readsOnly = ROOT_DATA_ONLY.has(type) && !isEditingRequest(type, params);
    if (!readsOnly) assertEditorSupports(type, editor());
    known = Object.prototype.hasOwnProperty.call(handlers, type);
    if (!known) fail(`Unknown request type: ${type}`);
    const handler: Handler = handlers[type];
    const data = await handler({ ...request, params, nodeIds: request.nodeIds ?? [] }, token);
    return { type, requestId, data };
  } catch (error) {
    // Learn from Figma's error before the hint, so the hint can name the remembered limit.
    const message = messageOf(error);
    await planLimits.load();
    planLimits.learn(message);
    return {
      type,
      requestId,
      error: withHint(message, planLimits.get()),
      code: known ? codeOf(error) : "unknown-request-type",
    };
  }
};

/** Set only in a dev slot's build (dev-slot.ts): its panel has an extra Theme row. */
const DEV_BUILD = Boolean(import.meta.env.VITE_FIGMA_DESIGN_RELAY_SLOT);
const UI_EXPANDED_HEIGHT = uiExpandedHeight(DEV_BUILD);
const UI_COLLAPSED_KEY = "ui-collapsed";

let uiCollapsed = false;
/** A dev build's theme override (theme-override.ts); always null in a stable build. */
let themeOverride: ThemeOverride = null;
const saveThemeOverride = createThemeOverrideSaver(DEV_BUILD, (key, value) =>
  figma.clientStorage.setAsync(key, value)
);

const applyUiSize = () =>
  figma.ui.resize(UI_WIDTH, uiCollapsed ? UI_COLLAPSED_HEIGHT : UI_EXPANDED_HEIGHT);

const postUiState = () => {
  post({ type: "ui-collapse-state", payload: { collapsed: uiCollapsed } });
  if (DEV_BUILD) post({ type: "ui-theme-override", payload: { override: themeOverride } });
};

// Start hidden so the window never flashes at full height before the stored collapsed state is
// restored. themeColors puts figma-light or figma-dark on the iframe's <html>.
figma.showUI(__html__, {
  width: UI_WIDTH,
  height: UI_EXPANDED_HEIGHT,
  visible: false,
  themeColors: true,
});

// Each read falls back on its own, so a failed one never keeps the window hidden.
Promise.all([
  figma.clientStorage.getAsync(UI_COLLAPSED_KEY).catch(() => false),
  loadThemeOverride(DEV_BUILD, (key) => figma.clientStorage.getAsync(key)),
]).then(([collapsed, override]) => {
  uiCollapsed = collapsed === true;
  themeOverride = override;
  applyUiSize();
  postUiState();
  figma.ui.show();
});
sendStatus();

figma.on("selectionchange", sendStatus);

/**
 * The panel's Show in canvas (zoom only) and Select it (select, then zoom). Goes to the nodes'
 * page first; nodes deleted since are skipped.
 */
const showNodes = async (nodeIds: unknown, select: boolean) => {
  const ids = Array.isArray(nodeIds) ? nodeIds.filter((id) => typeof id === "string") : [];
  const found = await Promise.all(ids.map((id) => figma.getNodeByIdAsync(id).catch(() => null)));
  const nodes = found.filter(isSceneNode);
  if (nodes.length === 0) {
    figma.notify("Those layers are gone.");
    return;
  }
  const page = pageOf(nodes[0]);
  if (page && page.id !== figma.currentPage.id) await figma.setCurrentPageAsync(page);
  const onPage = nodes.filter((node) => pageOf(node)?.id === figma.currentPage.id);
  if (select) figma.currentPage.selection = onPage;
  figma.viewport.scrollAndZoomIntoView(onPage);
};

const answerServerRequest = async (request: ServerRequest) => {
  const { type, requestId, params } = request;
  // Read first: the relay's deadline can already be near if Figma was busy when it arrived.
  const relayDeadline = dispatchDeadline(request, Date.now());
  const token = TRACKED_TOOLS.has(type) ? pluginJobs.start(requestId, type) : undefined;
  if (token) sendStatus();
  // A tracked job outlives the relay's wait on a relay with jobs: its own limit is that relay's
  // 60-minute cap (startBy). An older relay sends none and times it out like any other call.
  const deadlineAt = (token && num(request.startBy)) ?? relayDeadline;
  const startBefore = { at: startDeadline(deadlineAt) };
  startDeadlines.set(requestId, startBefore);
  let response: PluginResponse;
  try {
    response = await editQueue.run(
      requestId,
      type,
      () =>
        whileEditing(request, () =>
          withUndoStep(
            type,
            editor(),
            () => withChangeRecord(request, () => handleRequest(request, token)),
            // A released job's late end must not close the next job's undo step.
            safeCommit(figma.editorType, () => {
              if (!releasedJobs.isReleased(requestId)) figma.commitUndo();
            }),
            undefined,
            params
          )
        ),
      { params, deadlineAt, ...(token ? { tracked: true, relayJob: relayKeepsJob(request) } : {}) }
    );
  } catch (err) {
    // A task removed from the queue, or an error handleRequest did not answer itself.
    const error = messageOf(err);
    planLimits.learn(error);
    const code = err instanceof NotStartedError ? { code: NOT_STARTED_CODE } : {};
    response = { type, requestId, error, ...(code as Pick<PluginResponse, "code">) };
  } finally {
    if (token) pluginJobs.finish(requestId, token);
    releasedJobs.forget(requestId);
    // A newer call under the same id has set its own.
    if (startDeadlines.get(requestId) === startBefore) startDeadlines.delete(requestId);
  }
  // Before the response, so the panel's list never names a job whose answer it already holds.
  if (token || type === "file_notes") sendStatus();
  // The panel sends the answer only on the socket that brought the request, unless the relay
  // marked it tracked.
  const tags = {
    ...(request.panelSeq === undefined ? {} : { panelSeq: request.panelSeq }),
    ...(request.panelTracked === true ? { panelTracked: true } : {}),
  };
  try {
    post({ ...response, ...tags });
  } catch (err) {
    post({ type, requestId, ...tags, error: messageOf(err) });
  }
};

figma.ui.onmessage = async (message) => {
  switch (message.type) {
    case "ui-ready":
      return sendStatus();
    case "relay-rekey":
      // The relay found another live copy of this file under our key: take a session key.
      fileIdentity.rekey();
      return sendStatus();
    case "relay-socket-gone":
      // The relay has told the callers of every call that came on that socket "Plugin
      // disconnected", so an edit still in line would double a retry.
      return editQueue.dropOrphans();
    case "request-ui-state":
      postUiState();
      return sendStatus();
    case "set-theme-override":
      themeOverride = saveThemeOverride(message.override);
      return;
    case "set-ui-collapsed":
      uiCollapsed = message.collapsed === true;
      applyUiSize();
      // Best-effort: the window is already resized.
      figma.clientStorage.setAsync(UI_COLLAPSED_KEY, uiCollapsed).catch(() => {});
      return;
    case "show-nodes":
      return showNodes(message.nodeIds, message.select === true);
    case "server-request":
      return answerServerRequest(message.payload as ServerRequest);
  }
};
