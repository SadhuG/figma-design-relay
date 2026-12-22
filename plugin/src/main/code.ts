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
  type RetryTally,
} from "../html-figma/figma/images";
import {
  countLayers,
  htmlLayerDepth,
  MAX_HTML_LAYER_DEPTH,
  buildImportReport,
  htmlDepthRefusal,
  takeRelayFields,
} from "./html-import";
import { runScript } from "./script-runner";
import { cancelJob, PluginJobs, readProgressMessages, TRACKED_TOOLS } from "./jobs";
import { CancelledError, guardFigma, type CancelToken } from "./script-guard";
import { FontCatalogue, listFonts, runScriptWithFonts } from "./fonts";
import { findFreeSpaceInFile, type FreeSpaceApi } from "./free-space";
import { appendNote, hasNotes, readNotes, replaceNotes } from "./file-notes";
import { deleteHelper, listHelpers, loadHelpers, saveHelper } from "./helpers-store";
import {
  loadColourSources,
  type ColourSourceEnv,
  loadOwningPage,
  runLayoutCheck,
  type PageLinked,
  type SourceNode,
} from "./layout-check";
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
  type FillTarget,
} from "./image-fill";
import { newRetrySpend, retryTransient, uploadImage, withSpentRetries } from "./retry";
import {
  attachConnector,
  capFor,
  fontLoader,
  labelFont,
  magnetFor,
  type ConnectorAnchor,
  placementOrigin,
  readDiagramPayload,
  removeOnFailure,
  shapeFor,
  strokeFor,
  type RenderEdge,
  type RenderSegment,
} from "./diagram";
import type { Box } from "./intent";
import { describeForCodeConnect, type NodeLike } from "./component-identity";
import {
  findSearchableNodes,
  getLibraries,
  importLibraryAsset,
  searchDesignSystem,
  whoami,
  type SearchRoots,
} from "./library";
import {
  getPrototypeConnections,
  scanPrototype,
  tracePrototypeFlow,
  type PrototypeContext,
} from "./prototype";
import { createSvg, type SvgPlacement } from "./svg";
import {
  applyNodeProperties,
  preflightNodeProperties,
  readNodePropertyPatch,
} from "./node-properties";
import {
  assertDuplicableInPlace,
  executeLayoutAction,
  keepBesideOriginal,
  type LayoutParams,
} from "./layout-actions";
import { assertTextPropertiesSupported, getTextTargetById, type TextTarget } from "./text-target";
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

export type RequestType =
  | "get_document"
  | "get_selection"
  | "get_node"
  | "get_prototype_connections"
  | "trace_prototype_flow"
  | "get_layout_tree"
  | "get_styles"
  | "get_metadata"
  | "get_design_context"
  | "get_variable_defs"
  | "get_screenshot"
  | "set_node_visibility"
  | "set_text_content"
  | "set_text_properties"
  | "set_node_properties"
  | "set_solid_fill"
  | "set_gradient_fill"
  | "set_effects"
  | "set_stroke_properties"
  | "set_auto_layout"
  | "create_page"
  | "create_frame"
  | "create_text"
  | "create_shape"
  | "create_image"
  | "create_svg"
  | "import_html_layers"
  | "duplicate_nodes"
  | "duplicate_with_offset"
  | "fit_to_content"
  | "distribute_horizontally"
  | "distribute_vertically"
  | "align_to_grid"
  | "place_below"
  | "place_right_of"
  | "reparent_nodes"
  | "group_nodes"
  | "ungroup_node"
  | "set_selection"
  | "scroll_and_zoom_into_view"
  | "delete_nodes"
  | "get_motion_styles"
  | "get_node_motion"
  | "apply_animation_style"
  | "remove_animation_style"
  | "apply_manual_keyframe_track"
  | "remove_manual_keyframe_track"
  | "set_timeline_duration"
  | "run_script"
  | "script_helpers"
  | "file_notes"
  | "run_script_fonts"
  | "get_context_for_code_connect"
  | "whoami"
  | "cancel_job"
  | "list_fonts"
  | "check_layout"
  | "find_free_space"
  | "get_libraries"
  | "import_library_asset"
  | "search_design_system"
  | "create_sticky"
  | "create_shape_with_text"
  | "create_connector"
  | "create_section"
  | "render_diagram";

type ServerRequestParams = Record<string, unknown> & {
  format?: "PNG" | "SVG" | "JPG" | "PDF";
  scale?: number;
  /**
   * When true, export the node using its absolute bounds (the same behavior
   * exposed by Figma REST image export via `use_absolute_bounds`). This clips
   * raster exports such as PNG to the node's logical bounds instead of the
   * rendered/tight bounds including overflow/effects.
   */
  clip?: boolean;
  depth?: number;
  maxNodes?: number;
  includeEmpty?: boolean;
  includePrototype?: boolean;
  maxScreens?: number;
  maxNodesPerScreen?: number;
  styleId?: string;
  animationStyleId?: string;
  animationStyleData?: Record<string, unknown>;
  field?: any;
  track?: any;
  timelineId?: string;
  duration?: number;
  code?: string;
};

type ServerRequest = {
  type: RequestType;
  requestId: string;
  nodeIds?: string[];
  params?: ServerRequestParams;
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
  /** The panel's tag for this request; echoed on the answer so it reaches the right socket. */
  panelSeq?: number;
  /** The panel's own word that the relay marked this request tracked; echoed with panelSeq. */
  panelTracked?: boolean;
};

type PluginResponse = {
  type: RequestType;
  requestId: string;
  data?: unknown;
  error?: string;
  /** A failed tracked job's change record (see attachChanges and attachUnreliable). */
  changes?: ChangeRecord | UnreliableChanges;
  /**
   * On an error: whether the dispatcher refused the request type or the tool failed, or that the
   * file has no image with the hash the relay sent (`image-missing`, image-fill.ts).
   */
  code?:
    | "unknown-request-type"
    | "tool-error"
    | "cancelled"
    | typeof IMAGE_MISSING
    | typeof NOT_STARTED_CODE;
};

/** The dispatcher's refusal of a request type it does not know. */
class UnknownRequestType extends Error {
  constructor(type: string) {
    super(`Unknown request type: ${type}`);
  }
}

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

const sendStatus = () => {
  figma.ui.postMessage({
    type: "plugin-status",
    payload: {
      fileName: figma.root.name,
      fileKey: fileIdentity.current().fileKey,
      durable: fileIdentity.current().durable,
      keyReason: fileIdentity.current().keyReason,
      session: fileIdentity.session,
      /** Whether this plugin has notes in the file; the panel tells the relay for list_files. */
      hasNotes: safeHasNotes(),
      editorType: figma.editorType,
      selectionCount: figma.currentPage.selection.length,
      /** Lets the panel tell whether the selection is still the one an agent just read. */
      selectionIds: figma.currentPage.selection.map((node) => node.id),
      /** The tracked jobs running now: the panel lists them in its hello after a reconnect. */
      // A released job may run on: it stays listed (the relay's hello must name it so a
      // reconnect keeps its recovery), marked so the panel stops showing it.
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
  request: { type: string; requestId: string },
  roots: readonly (SceneNode | PageNode)[],
  maxDepth?: number,
  ceiling?: number
): SerializeOptions => ({
  maxDepth,
  onNode: progressReporter(
    countNodes(roots as unknown as readonly Countable[], maxDepth, ceiling) * CHECKPOINTS_PER_NODE,
    (percent) => {
      // A tracked request's percent also reaches the relay as job progress.
      for (const message of readProgressMessages(request.type, request.requestId, percent)) {
        figma.ui.postMessage(message);
      }
    },
    Date.now
  ),
});

/**
 * A later part of a paged read walks a few thousand nodes of a page that may hold far more: its
 * progress is sized by at most this many, not by counting the whole page again for every part.
 */
const PART_PROGRESS_NODES = 5000;

/** A paged read stops before the node count its progress was sized for: show it finished. */
const postReadDone = (request: { type: string; requestId: string }) => {
  for (const message of readProgressMessages(request.type, request.requestId, 100)) {
    figma.ui.postMessage(message);
  }
};

/** What a paged read walks: scene nodes and pages. */
type ReadNode = (SceneNode | PageNode) & PageableNode;

/** Page versions for read cursors (paged-read.ts); edits move them through `whileEditing`. */
const readVersions = new ReadVersions();

/** Editing tools that write only `figma.root` plugin data: file_notes and script_helpers. */
const ROOT_DATA_ONLY: ReadonlySet<string> = new Set(["file_notes", "script_helpers"]);

/**
 * Runs an editing request's queue task with the read versions told when it starts and ends.
 * Figma sends no nodechange for this plugin's own edits, so this is what retires read cursors,
 * and while any edit runs a paged read hands out none (R12). The count drops when the task
 * itself ends, so a job the queue released while it still runs keeps counting until then.
 * Edits that write only root plugin data change no page, so they retire nothing (R13).
 */
const whileEditing = async <T>(
  request: { type: string; params?: Record<string, unknown> },
  run: () => Promise<T>
): Promise<T> => {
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

const readCursors: CursorDeps<ReadNode> = {
  versions: readVersions,
  pageOf: (node) => pageOf(node),
  resolve: async (id) => {
    const node = await figma.getNodeByIdAsync(id);
    if (!node || node.type === "DOCUMENT") return null;
    // Under dynamic-page access another page has no readable children until it is loaded.
    if (node.type === "PAGE") await (node as PageNode).loadAsync();
    return node as ReadNode;
  },
};

/** The serializer for a paged read, with the request's progress reporting. */
const pagedReadDeps = (options: SerializeOptions): ReadDeps<ReadNode> => ({
  serialize: (node, { depth, maxDepth, budget }) =>
    serializeNode(node, { ...options, maxDepth, budget }, depth),
  shell: (node, { depth, maxDepth }) => serializeShell(node, { ...options, maxDepth }, depth),
});

/**
 * A tracked built-in tool's progress (search batches, imported layers, diagram steps): the same
 * throttled `job-progress` frames a script's relay.progress posts, so a long one is seen working
 * and its ceiling extends. Untracked requests get a no-op.
 */
const toolProgress = (request: {
  type: string;
  requestId: string;
}): ((done: number, total?: number, note?: string) => void) =>
  TRACKED_TOOLS.has(request.type)
    ? scriptProgress((progress) =>
        figma.ui.postMessage({ type: "job-progress", jobId: request.requestId, progress })
      )
    : () => {};

/** Tells the panel what an agent just read or drew. Posted before the response it belongs to. */
const postPanelEvent = (
  type: "selection-sent" | "diagram-drawn",
  requestId: string,
  nodes: readonly { id: string }[]
) => {
  if (nodes.length === 0) return;
  figma.ui.postMessage({ type, requestId, nodeIds: nodes.map((node) => node.id) });
};

const serializeVariableValue = (value: VariableValue): unknown => {
  if (typeof value === "object" && value !== null) {
    if ("type" in value && value.type === "VARIABLE_ALIAS") {
      return { type: "VARIABLE_ALIAS", id: value.id };
    }
    if ("r" in value && "g" in value && "b" in value) {
      // It's an RGB or RGBA color
      const color = value as RGBA;
      return {
        type: "COLOR",
        r: color.r,
        g: color.g,
        b: color.b,
        a: "a" in color ? color.a : 1,
      };
    }
  }
  return value;
};

const isSceneNode = (node: BaseNode | null): node is SceneNode =>
  node !== null && node.type !== "DOCUMENT" && node.type !== "PAGE";

const getSceneNodeById = async (nodeId: string): Promise<SceneNode> => {
  const node = await figma.getNodeByIdAsync(nodeId);
  if (!isSceneNode(node)) {
    throw new Error(`Node not found: ${nodeId}`);
  }
  return node;
};

/** A text tool's target, resolved through the injected lookup in text-target.ts. */
const findTextTarget = (nodeId: string, toolName: string): Promise<TextTarget> =>
  getTextTargetById(nodeId, toolName, (id) => figma.getNodeByIdAsync(id));

const supportsChildren = (node: BaseNode): node is BaseNode & ChildrenMixin =>
  "appendChild" in node;

/** Whether a layer holds other layers, so an export too large could be split into them. */
const hasChildLayers = (node: BaseNode): boolean =>
  "children" in node && Array.isArray(node.children) && node.children.length > 0;

const isMotionNode = (node: SceneNode): node is SceneNode & MotionNodeMixin =>
  "applyAnimationStyle" in node;

const getParentNodeById = async (parentId: string): Promise<BaseNode & ChildrenMixin> => {
  const parent = await figma.getNodeByIdAsync(parentId);
  if (!parent || parent.type === "DOCUMENT" || !supportsChildren(parent)) {
    throw new Error(`Parent does not support children: ${parentId}`);
  }
  // Under `documentAccess: "dynamic-page"` a page's children are inaccessible
  // until the page is explicitly loaded, so every caller would otherwise have
  // to guard before appending.
  if (parent.type === "PAGE") {
    await parent.loadAsync();
  }
  return parent;
};

const parseHexColor = (hex: string): RGB => {
  const normalized = hex.trim().replace(/^#/, "");
  if (normalized.length !== 3 && normalized.length !== 6) {
    throw new Error(`Invalid hex color: ${hex}`);
  }

  const expanded =
    normalized.length === 3
      ? normalized
          .split("")
          .map((char) => `${char}${char}`)
          .join("")
      : normalized;

  if (!/^[0-9a-fA-F]{6}$/.test(expanded)) {
    throw new Error(`Invalid hex color: ${hex}`);
  }

  return {
    r: parseInt(expanded.slice(0, 2), 16) / 255,
    g: parseInt(expanded.slice(2, 4), 16) / 255,
    b: parseInt(expanded.slice(4, 6), 16) / 255,
  };
};

const setSolidFill = (
  node: SceneNode,
  fillHex: string,
  fillOpacity?: number,
  target: "fill" | "stroke" = "fill"
): void => {
  const paint: SolidPaint = {
    type: "SOLID",
    color: parseHexColor(fillHex),
    opacity: fillOpacity ?? 1,
  };

  if (target === "stroke") {
    if (!("strokes" in node)) {
      throw new Error(`Node does not support strokes: ${node.id}`);
    }
    (node as GeometryMixin & { strokes: ReadonlyArray<Paint> }).strokes = [paint];
    return;
  }

  if (!("fills" in node)) {
    throw new Error(`Node does not support fills: ${node.id}`);
  }
  (node as GeometryMixin & { fills: ReadonlyArray<Paint> }).fills = [paint];
};

type GradientStopInput = { position: number; hex: string; opacity?: number };
type GradientPaintType =
  "GRADIENT_LINEAR" | "GRADIENT_RADIAL" | "GRADIENT_ANGULAR" | "GRADIENT_DIAMOND";

const buildGradientPaint = (
  paintType: GradientPaintType,
  stops: GradientStopInput[],
  transform: Transform | undefined,
  opacity: number | undefined
): GradientPaint => {
  const colorStops = stops.map((stop) => {
    const rgb = parseHexColor(stop.hex);
    return {
      position: stop.position,
      color: { r: rgb.r, g: rgb.g, b: rgb.b, a: stop.opacity ?? 1 },
    };
  });
  // Identity transform: [[1,0,0],[0,1,0]] (Figma-default, horizontal L→R).
  const gradientTransform: Transform = transform ?? [
    [1, 0, 0],
    [0, 1, 0],
  ];
  const paint: GradientPaint = {
    type: paintType,
    gradientStops: colorStops,
    gradientTransform,
    opacity: opacity ?? 1,
  };
  return paint;
};

const loadFontsForTextNode = async (node: TextNode | TextSublayerNode): Promise<void> => {
  const fonts = new Map<string, FontName>();

  if (node.characters.length > 0) {
    for (const font of node.getRangeAllFontNames(0, node.characters.length)) {
      fonts.set(`${font.family}::${font.style}`, font);
    }
  } else if (typeof node.fontName !== "symbol") {
    fonts.set(`${node.fontName.family}::${node.fontName.style}`, node.fontName);
  } else {
    throw new Error(
      `Cannot determine font for empty mixed-font text node: ${"id" in node ? node.id : "text sublayer"}`
    );
  }

  await Promise.all([...fonts.values()].map((font) => figma.loadFontAsync(font)));
};

/** One catalogue per plugin run: filled on first use, cleared by list_fonts with refresh. */
const fontCatalogue = new FontCatalogue(() => figma.listAvailableFontsAsync());

const ensureFont = async (family: string, style: string): Promise<FontName> => {
  const font: FontName = { family, style };
  await figma.loadFontAsync(font);
  return font;
};

const applyTextFill = (
  node: TextNode | TextSublayerNode,
  fillHex: string,
  fillOpacity?: number
): void => {
  node.fills = [
    {
      type: "SOLID",
      color: parseHexColor(fillHex),
      opacity: fillOpacity ?? 1,
    },
  ];
};

const positionNode = (node: SceneNode, x: unknown, y: unknown): void => {
  if ("x" in node && typeof x === "number") {
    node.x = x;
  }
  if ("y" in node && typeof y === "number") {
    node.y = y;
  }
};

const resizeNodeIfSupported = (node: SceneNode, width: unknown, height: unknown): void => {
  if (typeof width !== "number" && typeof height !== "number") {
    return;
  }
  if (!("resize" in node) || typeof node.resize !== "function") {
    throw new Error(`Node does not support resizing: ${node.id}`);
  }
  const nextWidth = typeof width === "number" ? width : node.width;
  const nextHeight = typeof height === "number" ? height : node.height;
  node.resize(nextWidth, nextHeight);
};

const appendToParentIfProvided = async (node: SceneNode, parentId: unknown): Promise<void> => {
  if (typeof parentId !== "string") {
    return;
  }
  const parent = await getParentNodeById(parentId);
  parent.appendChild(node);
};

const decodeBase64ToBytes = (base64: string): Uint8Array => {
  try {
    return figma.base64Decode(base64);
  } catch {
    throw new Error("Invalid base64 image payload");
  }
};

/** The response every FigJam creator returns, shaped like the design creators'. */
const describeCreated = (node: SceneNode) => ({
  nodeId: node.id,
  nodeName: node.name,
  type: node.type,
  x: node.x,
  y: node.y,
  width: node.width,
  height: node.height,
});

const isFigJam = (): boolean => figma.editorType === "figjam";

/** The Figma lookups prototype.ts takes, so it never names the global itself. */
const prototypeContext = (): PrototypeContext => ({
  getNodeByIdAsync: (id) => figma.getNodeByIdAsync(id),
  getVariableByIdAsync: (id) => figma.variables.getVariableByIdAsync(id),
  getVariableCollectionByIdAsync: (id) => figma.variables.getVariableCollectionByIdAsync(id),
  fileName: figma.root.name,
  fileKey: figma.fileKey,
});

/** A prototype root or start, with an error that says how to find a real id. */
const findPrototypeNode = async (nodeId: string): Promise<BaseNode> => {
  let node: BaseNode | null = null;
  try {
    node = await figma.getNodeByIdAsync(nodeId);
  } catch {
    node = null;
  }
  if (!node) {
    throw new Error(
      `Node ${nodeId} not found in this file. Check the id with get_document or get_selection, and the fileKey with list_files.`
    );
  }
  return node;
};

/** A numeric option, or undefined so the module's default applies. */
const numberParam = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** One end of a create_connector: a node it attaches to, or a free point in the parent. */
type ConnectorEnd =
  { kind: "node"; nodeId: string; anchor?: ConnectorAnchor } | { kind: "point"; position: Vector };

/** A creator's parent, resolved (and its page loaded) before anything is created. */
const optionalParent = async (
  parentId: unknown
): Promise<(BaseNode & ChildrenMixin) | undefined> =>
  typeof parentId === "string" ? getParentNodeById(parentId) : undefined;

/** The page a node sits on, or the node itself when it is a page. */
const pageOf = (node: BaseNode): PageNode | null => {
  for (let current: BaseNode | null = node; current; current = current.parent) {
    if (current.type === "PAGE") return current as PageNode;
  }
  return null;
};

/**
 * Figma reads an unattached connector end as a canvas location, while
 * create_connector takes it relative to the parent: map it through the
 * parent's transform. A page's space is the canvas.
 */
const toCanvasPoint = (parent: BaseNode | undefined, { x, y }: Vector): Vector => {
  if (!parent || parent.type === "PAGE" || !("absoluteTransform" in parent)) return { x, y };
  const [[a, b, tx], [c, d, ty]] = (parent as SceneNode).absoluteTransform;
  return { x: a * x + b * y + tx, y: c * x + d * y + ty };
};

/**
 * The free end of a connector whose other end is a node. Figma keeps such a
 * connector in the closest container its two ends share, and a bare position
 * belongs to the page, so in a section it would move to the page. Anchored to
 * the parent instead, the point stays in it, and Figma reads the position in
 * the parent's own coordinates — no canvas mapping.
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
  const { dashPattern, strokeWeight } = strokeFor(line.style);
  connector.dashPattern = dashPattern;
  connector.strokeWeight = strokeWeight;
  if (line.label) {
    await loadFont(labelFont(connector.text.fontName as FontName));
    connector.text.characters = line.label;
  }
};

const pluginJobs = new PluginJobs();

/** Jobs the queue moved on from while they still ran (a hung, cancelled script). */
const releasedJobs = new ReleasedJobs();

/** This plugin window's editing calls run one at a time; a tracked one tells the relay its place in line. */
const editQueue = new EditQueue(
  (requestId, queuePosition, behind) => {
    if (!pluginJobs.setQueuePosition(requestId, queuePosition)) return;
    // A waiting job names the job it waits behind, so the relay's answer can say so. An
    // untracked call has no job to look up: the relay then says "behind other editing calls".
    const waitingBehind =
      queuePosition > 0 && behind?.relayJob
        ? { waitingBehind: { jobId: behind.requestId, tool: behind.type } }
        : {};
    figma.ui.postMessage({
      type: "job-progress",
      jobId: requestId,
      progress: { queuePosition, ...waitingBehind },
    });
    // The panel's running list feeds its hello after a reconnect: keep each job's place current.
    sendStatus();
  },
  undefined,
  (requestId) => {
    releasedJobs.release(requestId);
    // The panel stops showing it; the relay still hears of it; a late answer still goes through.
    figma.ui.postMessage({ type: "job-released", requestId });
    sendStatus();
  }
);

/** Said in the change record when Figma refused the page-switch listener. */
const NO_PAGE_FOLLOWING_NOTE =
  "Page switches made outside the script couldn't be followed, so those pages are not compared.";

/** The change tracker of the editing job now running; the edit queue keeps it to one at a time. */
let activeTracker: ChangeTracker | undefined;

/**
 * Each call's start deadline (see startDeadline): the queue checks it before starting the call,
 * and the call checks it again once prepared, right before its own work begins. Boxed, so a call
 * can tell its own entry from a newer call's under the same id, even with an equal time.
 */
const startDeadlines = new Map<string, { at: number }>();

/** True once the call may no longer start its work: the relay has (nearly) stopped waiting. */
const pastStart = (requestId: string): boolean => {
  const deadline = startDeadlines.get(requestId);
  return deadline !== undefined && Date.now() >= deadline.at;
};

/** A call's answer when its preparation outlasted its deadline. */
const preparedTooLate = (request: ServerRequest): PluginResponse => ({
  type: request.type,
  requestId: request.requestId,
  error: PREPARED_TOO_LATE_MESSAGE,
  code: NOT_STARTED_CODE,
});

/**
 * Runs a tracked job (a script, an HTML import, a diagram) between a before and an after snapshot of the pages it touches, and
 * puts the created and removed layers on its response. Quick editing calls skip it: two page walks
 * would break their 10 ms overhead budget (R-X-06). A failure to snapshot never fails the job.
 */
/** A refusal to start (font preload, deadline, cancel before start): it changed nothing. */
const notStarted = (response: PluginResponse): boolean => response.code === NOT_STARTED_CODE;

/**
 * Whether the relay keeps this job (0.14 and later, which send startBy). An older one has no
 * get_job, so no answer may point to it.
 */
const relayKeepsJob = (request: ServerRequest): boolean => request.startBy !== undefined;

const withChangeRecord = async (
  request: ServerRequest,
  run: () => Promise<PluginResponse>
): Promise<PluginResponse> => {
  if (!TRACKED_TOOLS.has(request.type) || !isEditingRequest(request.type, request.params))
    return run();
  // A tool this editor refuses (a write in Dev Mode) fails in `run` at once: never walk the page.
  try {
    assertEditorSupports(request.type, figma.editorType as EditorType);
  } catch {
    return run();
  }
  const tracker = new ChangeTracker({
    snapshot: (page) => snapshotPage(page as PageNode, figma),
    isRemoved: (page) => (page as PageNode).removed,
    pageIds: () => figma.root.children.map((page) => page.id),
  });
  // A released script still running can edit the file beside this job until it ends.
  const beside = releasedJobs.othersRunning(request.requestId);
  tracker.markOverlapped(beside);
  /** The answer of a job with no record: the overlap must be said all the same. */
  const withoutRecord = (answer: PluginResponse): PluginResponse =>
    beside.length > 0 && !notStarted(answer) ? attachUnreliable(answer, beside) : answer;
  // Pages made current outside the script's guard (by hand, or "show nodes") are compared too,
  // from before the opening snapshot: a switch while it is taken must not go unseen. A
  // listener Figma refuses costs only that, never the job.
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
  // Released from the queue at any point from here (a cancelled job whose baseline hangs
  // included): the next job owns the file from then on, so stop following its pages at once.
  const keepOnRelease = releasedJobs.atRelease(request.requestId, letGo);
  /** Stop following pages and drop the release hook: every way out of this function. */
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
    return pastStart(request.requestId) ? preparedTooLate(request) : withoutRecord(await run());
  }
  // Released from the queue while the first snapshot was taken: the next job owns the file and
  // its tracker now. Run without one; nothing this job could list can be told from the next's.
  if (releasedJobs.isReleased(request.requestId)) {
    done();
    if (pastStart(request.requestId)) return preparedTooLate(request);
    const answer = await run();
    return notStarted(answer) ? answer : attachUnreliable(answer);
  }
  // The snapshot of a big page can take seconds: past the deadline now, the job never starts.
  if (pastStart(request.requestId)) {
    done();
    return preparedTooLate(request);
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
  // Its after-snapshot would hold the next job's edits too: say so instead of listing ids.
  if (releasedJobs.isReleased(request.requestId)) return attachUnreliable(response);
  let record: Awaited<ReturnType<ChangeTracker["finish"]>>;
  try {
    record = await tracker.finish();
  } catch {
    return withoutRecord(response);
  }
  // Released while the last snapshot was taken: it may hold the next job's layers.
  if (releasedJobs.isReleased(request.requestId)) return attachUnreliable(response);
  return attachChanges(response, record, relayKeepsJob(request));
};

const handleRequest = async (
  request: ServerRequest,
  token?: CancelToken
): Promise<PluginResponse> => {
  try {
    // Refuses a tool the current editor cannot run — Dev Mode writes, design-only
    // APIs in FigJam or Slides, FigJam-only nodes elsewhere — before any of it
    // fails deep inside the Plugin API with a less useful message.
    // script_helpers' list only reads, so Dev Mode may run it; save and delete write.
    // file_notes' read action does the same.
    if (
      (request.type !== "script_helpers" && request.type !== "file_notes") ||
      isEditingRequest(request.type, request.params)
    ) {
      assertEditorSupports(request.type, figma.editorType as EditorType);
    }
    switch (request.type) {
      case "get_document": {
        // A cursor continues a paged read of its own page, whichever page is current now.
        const cursor = request.params?.cursor;
        if (cursor !== undefined) {
          const opened = await openCursor("get_document", cursor, readCursors);
          const options = readOptions(request, [opened.root], undefined, PART_PROGRESS_NODES);
          const data = await continueRead(opened, pagedReadDeps(options), readCursors);
          postReadDone(request);
          return { type: request.type, requestId: request.requestId, data };
        }
        const page = figma.currentPage as ReadNode;
        const options = readOptions(request, [page]);
        // Parts only when the relay asks for them (R11): an older leader drops `pageable`, and a
        // read with fields is sent without it, so either gets the whole page as before.
        if (request.params?.pageable !== true) {
          return {
            type: request.type,
            requestId: request.requestId,
            data: await serializeNode(page, options),
          };
        }
        const read = await readFromStart(
          "get_document",
          page,
          undefined,
          pagedReadDeps(options),
          readCursors
        );
        // Under the budget, the page itself, exactly as before paged reads.
        if ("whole" in read) {
          return { type: request.type, requestId: request.requestId, data: read.whole };
        }
        postReadDone(request);
        return { type: request.type, requestId: request.requestId, data: read };
      }
      case "get_selection": {
        const selection = [...figma.currentPage.selection];
        const options = readOptions(request, selection);
        const data = await Promise.all(selection.map((node) => serializeNode(node, options)));
        postPanelEvent("selection-sent", request.requestId, selection);
        return { type: request.type, requestId: request.requestId, data };
      }
      case "get_layout_tree": {
        const rootId = request.nodeIds?.[0];
        if (!rootId) throw new Error("rootId is required");
        return {
          type: request.type,
          requestId: request.requestId,
          data: await getLayoutTree(rootId, Number(request.params?.maxNodes ?? 2000), {
            getNodeByIdAsync: (id) => figma.getNodeByIdAsync(id),
            fileKey: figma.fileKey,
            fileName: figma.root.name,
          }),
        };
      }
      case "get_node": {
        const nodeId = request.nodeIds && request.nodeIds[0];
        if (!nodeId) {
          throw new Error("nodeIds is required for get_node");
        }
        const node = await figma.getNodeByIdAsync(nodeId);
        if (!node || node.type === "DOCUMENT") {
          throw new Error(`Node not found: ${nodeId}`);
        }
        // The prototype scan is opt-in and has its own gate: plain get_node
        // runs in every editor, the scan only where prototypes exist.
        const includePrototype = request.params?.includePrototype === true;
        if (includePrototype) {
          assertEditorSupports("get_node_prototype", figma.editorType as EditorType);
        }
        if (node.type === "PAGE") {
          await node.loadAsync();
        }
        const data = await serializeNode(
          node as SceneNode,
          readOptions(request, [node as SceneNode | PageNode])
        );
        if (!includePrototype) {
          return { type: request.type, requestId: request.requestId, data };
        }
        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            ...data,
            prototype: await scanPrototype(
              node as PageNode | SceneNode,
              undefined,
              prototypeContext()
            ),
          },
        };
      }
      case "get_prototype_connections": {
        const nodeId = request.nodeIds?.[0];
        const root = nodeId ? await findPrototypeNode(nodeId) : figma.currentPage;
        return {
          type: request.type,
          requestId: request.requestId,
          data: await getPrototypeConnections(
            root as PageNode | SceneNode,
            {
              maxNodes: numberParam(request.params?.maxNodes),
              includeEmpty: request.params?.includeEmpty === true,
            },
            prototypeContext()
          ),
        };
      }
      case "trace_prototype_flow": {
        const nodeId = request.nodeIds?.[0];
        if (!nodeId) {
          throw new Error(
            "trace_prototype_flow requires a node id: pass the screen to start from."
          );
        }
        return {
          type: request.type,
          requestId: request.requestId,
          data: await tracePrototypeFlow(
            (await findPrototypeNode(nodeId)) as SceneNode,
            {
              maxScreens: numberParam(request.params?.maxScreens),
              maxNodesPerScreen: numberParam(request.params?.maxNodesPerScreen),
            },
            prototypeContext()
          ),
        };
      }
      case "get_styles": {
        // FigJam boards may lack some style APIs. There, return the categories
        // that work and name the ones that did not; a design file still fails
        // loudly, since a missing category there is a real error.
        const figjam = isFigJam();
        const notes: string[] = [];
        const readCategory = async <T>(label: string, load: () => Promise<T[]>): Promise<T[]> => {
          if (!figjam) return load();
          try {
            return await load();
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            notes.push(`${label} styles could not be read in this FigJam board: ${reason}`);
            return [];
          }
        };
        const [paintStyles, textStyles, effectStyles, gridStyles] = await Promise.all([
          readCategory("Paint", () => figma.getLocalPaintStylesAsync()),
          readCategory("Text", () => figma.getLocalTextStylesAsync()),
          readCategory("Effect", () => figma.getLocalEffectStylesAsync()),
          // FigJam has no layout grids, so their styles are not asked for.
          figjam ? Promise.resolve([] as GridStyle[]) : figma.getLocalGridStylesAsync(),
        ]);
        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            paints: paintStyles.map((style) => ({
              id: style.id,
              name: style.name,
              paints: style.paints,
            })),
            text: textStyles.map((style) => ({
              id: style.id,
              name: style.name,
              fontSize: style.fontSize,
              fontName: style.fontName,
              textDecoration: style.textDecoration,
              lineHeight: style.lineHeight,
              letterSpacing: style.letterSpacing,
            })),
            effects: effectStyles.map((style) => ({
              id: style.id,
              name: style.name,
              effects: style.effects,
            })),
            grids: gridStyles.map((style) => ({
              id: style.id,
              name: style.name,
              layoutGrids: style.layoutGrids,
            })),
            ...(notes.length > 0 ? { notes } : {}),
          },
        };
      }
      case "get_metadata": {
        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            fileName: figma.root.name,
            editorType: figma.editorType,
            currentPageId: figma.currentPage.id,
            currentPageName: figma.currentPage.name,
            pageCount: figma.root.children.length,
            pages: figma.root.children.map((page) => ({
              id: page.id,
              name: page.name,
            })),
          },
        };
      }
      case "get_design_context": {
        const header = () => ({
          fileName: figma.root.name,
          currentPage: { id: figma.currentPage.id, name: figma.currentPage.name },
          selectionCount: figma.currentPage.selection.length,
        });
        // A cursor names its root and depth; nodeId, depth and the selection are not read.
        const cursor = request.params?.cursor;
        if (cursor !== undefined) {
          const opened = await openCursor("get_design_context", cursor, readCursors);
          const options = readOptions(
            request,
            [opened.root],
            opened.cursor.depth,
            PART_PROGRESS_NODES
          );
          const part = await continueRead(opened, pagedReadDeps(options), readCursors);
          postReadDone(request);
          return {
            type: request.type,
            requestId: request.requestId,
            data: { ...header(), rootCount: 1, ...part },
          };
        }
        // Floored: a cursor carries the depth and accepts only a whole number of 0 or more.
        const asked = request.params?.depth;
        const depth =
          typeof asked === "number" && Number.isFinite(asked) ? Math.max(0, Math.floor(asked)) : 2;
        // One bounded walk. Serializing every subtree in full and then discarding
        // the levels past the limit multiplied the async lookups by the depth.

        const requestedId = request.nodeIds?.[0];
        let requested: BaseNode | null = null;
        if (typeof requestedId === "string") {
          // Figma surfaces an unknown id in an unsaved file as a network error;
          // say what the agent can act on instead.
          try {
            requested = await figma.getNodeByIdAsync(requestedId);
          } catch {
            requested = null;
          }
          if (!requested) {
            throw new Error(
              `Node ${requestedId} not found in this file. Check the id with get_document or get_selection, or omit nodeId to describe the selection.`
            );
          }
          if (requested.type === "DOCUMENT") {
            throw new Error(
              `${requestedId} is the document root. Pass a page id (see get_metadata) or a node id instead.`
            );
          }
          // Under dynamic-page access a page other than the current one has no
          // readable children until it is loaded.
          if (requested.type === "PAGE") {
            await (requested as PageNode).loadAsync();
          }
        }

        const selection = figma.currentPage.selection;
        const roots: readonly (SceneNode | PageNode)[] = requested
          ? [requested as SceneNode]
          : selection.length > 0
            ? selection
            : [figma.currentPage];
        const options = readOptions(request, roots, depth);
        // The server describes the first root; past the budget, only that root is read, in parts.
        let contextNodes: SerializedNode[] | undefined;
        let part: PagedRead | undefined;
        if (request.params?.pageable !== true) {
          // An older leader dropped `pageable` (R11): every root whole, as before paged reads.
          contextNodes = await Promise.all(roots.map((node) => serializeNode(node, options)));
        } else if (roots.length === 1) {
          const read = await readFromStart(
            "get_design_context",
            roots[0] as ReadNode,
            depth,
            pagedReadDeps(options),
            readCursors
          );
          if ("whole" in read) contextNodes = [read.whole];
          else part = read;
        } else {
          const budget = { spent: 0, limit: READ_PAGE_CHARS };
          try {
            contextNodes = await Promise.all(
              roots.map((node) => serializeNode(node, { ...options, budget }))
            );
          } catch (err) {
            if (!(err instanceof OverBudget)) throw err;
            const read = await readFromStart(
              "get_design_context",
              roots[0] as ReadNode,
              depth,
              pagedReadDeps(options),
              readCursors
            );
            part = "whole" in read ? wholeAsPaged("get_design_context", read.whole) : read;
          }
        }
        if (!requested) postPanelEvent("selection-sent", request.requestId, selection);
        if (part) {
          postReadDone(request);
          return {
            type: request.type,
            requestId: request.requestId,
            data: { ...header(), rootCount: roots.length, ...part },
          };
        }

        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            fileName: figma.root.name,
            currentPage: {
              id: figma.currentPage.id,
              name: figma.currentPage.name,
            },
            selectionCount: selection.length,
            context: contextNodes,
          },
        };
      }
      case "get_variable_defs": {
        const readCollections = async () => {
          const collections = await figma.variables.getLocalVariableCollectionsAsync();
          return Promise.all(
            collections.map(async (collection) => {
              const variables = await Promise.all(
                collection.variableIds.map((id) => figma.variables.getVariableByIdAsync(id))
              );
              return {
                id: collection.id,
                name: collection.name,
                modes: collection.modes.map((mode) => ({
                  modeId: mode.modeId,
                  name: mode.name,
                })),
                variables: variables
                  .filter((v): v is Variable => v !== null)
                  .map((variable) => ({
                    id: variable.id,
                    name: variable.name,
                    resolvedType: variable.resolvedType,
                    valuesByMode: Object.fromEntries(
                      Object.entries(variable.valuesByMode).map(([modeId, value]) => [
                        modeId,
                        serializeVariableValue(value),
                      ])
                    ),
                  })),
              };
            })
          );
        };
        let collections: Awaited<ReturnType<typeof readCollections>>;
        try {
          collections = await readCollections();
        } catch (err) {
          // FigJam may not offer the variables API at all: say so instead of
          // failing. In a design file the error stands.
          if (!isFigJam()) throw err;
          const reason = err instanceof Error ? err.message : String(err);
          return {
            type: request.type,
            requestId: request.requestId,
            data: {
              collections: [],
              note: `Variables could not be read in this FigJam board (${reason}). get_styles and get_document still work here.`,
            },
          };
        }
        return {
          type: request.type,
          requestId: request.requestId,
          data: { collections },
        };
      }
      case "get_screenshot": {
        const format =
          request.params?.format === "SVG" ||
          request.params?.format === "PDF" ||
          request.params?.format === "JPG" ||
          request.params?.format === "PNG"
            ? request.params.format
            : "PNG";
        const scale = typeof request.params?.scale === "number" ? request.params.scale : 2;
        const clip = request.params?.clip === true;
        // Budgeting is opt-in: save_screenshots and design context keep their full-size exports.
        const fit =
          request.params?.fit === "tiles" || request.params?.fit === "single"
            ? request.params.fit
            : undefined;

        // Determine which node(s) to export
        let targetNodes: SceneNode[];
        if (request.nodeIds && request.nodeIds.length > 0) {
          const nodes = await Promise.all(request.nodeIds.map((id) => figma.getNodeByIdAsync(id)));
          targetNodes = nodes.filter(
            (node): node is SceneNode =>
              node !== null && node.type !== "DOCUMENT" && node.type !== "PAGE"
          );
        } else {
          targetNodes = [...figma.currentPage.selection];
        }

        if (targetNodes.length === 0) {
          throw new Error("No nodes to export. Select nodes or provide nodeIds.");
        }

        // One at a time: every export travels in one socket message, so each export is checked
        // on its own first, then a running total of the bytes and of the reply decides when to
        // refuse.
        const countBytes = createTotalGuard(targetNodes.length);
        const countFullBytes = createTotalGuard(
          targetNodes.length,
          MAX_FULL_EXPORT_BYTES,
          format !== "SVG" && format !== "PDF"
        );
        const exports: Array<Record<string, unknown>> = [];
        for (const node of targetNodes) {
          exports.push(
            await (async () => {
              const commonSettings = clip ? { contentsOnly: true, useAbsoluteBounds: true } : {};
              const settings: ExportSettings =
                format === "SVG"
                  ? { format: "SVG", ...commonSettings }
                  : format === "PDF"
                    ? { format: "PDF", ...commonSettings }
                    : format === "JPG"
                      ? {
                          format: "JPG",
                          constraint: { type: "SCALE", value: scale },
                          ...commonSettings,
                        }
                      : {
                          format: "PNG",
                          constraint: { type: "SCALE", value: scale },
                          ...commonSettings,
                        };

              if (fit && (format === "PNG" || format === "JPG")) {
                const bounds = node as Partial<
                  Pick<FrameNode, "absoluteBoundingBox" | "absoluteRenderBounds">
                >;
                const box = clip
                  ? bounds.absoluteBoundingBox
                  : (bounds.absoluteRenderBounds ?? bounds.absoluteBoundingBox);
                const fitted = await exportFitted({
                  width: box?.width ?? node.width,
                  height: box?.height ?? node.height,
                  requested: scale,
                  format,
                  fit,
                  budget: DEFAULT_BUDGET,
                  subject: `"${node.name}" (${node.id})`,
                  hasChildren: hasChildLayers(node),
                  exportAt: (exportScale) =>
                    node.exportAsync({
                      format,
                      constraint: { type: "SCALE", value: exportScale },
                      ...commonSettings,
                    }),
                });
                const entry = {
                  nodeId: node.id,
                  nodeName: node.name,
                  format,
                  scaleUsed: fitted.scaleUsed,
                  width: fitted.width,
                  height: fitted.height,
                  ...(fitted.tiles && fitted.tiles.length > 1 ? { tiles: fitted.tiles } : {}),
                };
                // The reply carries the base64 and these fields, so both count toward its size.
                countBytes(fitted.bytes.length, entrySize(entry), node.id, hasChildLayers(node));
                return { ...entry, base64: figma.base64Encode(fitted.bytes) };
              }

              const bytes = await node.exportAsync(settings);
              const entry = {
                nodeId: node.id,
                nodeName: node.name,
                format,
                width: node.width,
                height: node.height,
              };
              countFullBytes(bytes.length, entrySize(entry), node.id, hasChildLayers(node));
              return { ...entry, base64: figma.base64Encode(bytes) };
            })()
          );
        }

        if (!request.nodeIds || request.nodeIds.length === 0) {
          postPanelEvent("selection-sent", request.requestId, targetNodes);
        }
        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            exports,
          },
        };
      }
      case "set_node_visibility": {
        const rawItems = request.params?.items;
        if (!Array.isArray(rawItems) || rawItems.length === 0) {
          throw new Error("items is required for set_node_visibility");
        }
        const items = rawItems as Array<{ nodeId: string; visible: boolean }>;
        const results: Array<
          | { nodeId: string; previousVisible: boolean; visible: boolean }
          | { nodeId: string; error: string }
        > = [];
        for (const { nodeId, visible } of items) {
          const node = await figma.getNodeByIdAsync(nodeId);
          if (!node || node.type === "DOCUMENT" || node.type === "PAGE") {
            results.push({ nodeId, error: `Node not found: ${nodeId}` });
            continue;
          }
          const sceneNode = node as SceneNode;
          const previousVisible = sceneNode.visible;
          sceneNode.visible = visible;
          results.push({ nodeId, previousVisible, visible });
        }
        return {
          type: request.type,
          requestId: request.requestId,
          data: { results },
        };
      }
      case "set_text_content": {
        const nodeId = request.nodeIds && request.nodeIds[0];
        const text = request.params?.text;
        if (!nodeId) {
          throw new Error("nodeIds is required for set_text_content");
        }
        if (typeof text !== "string") {
          throw new Error("text is required for set_text_content");
        }

        const target = await findTextTarget(nodeId, "set_text_content");
        await loadFontsForTextNode(target.text);

        const previousCharacters = target.text.characters;
        target.text.characters = text;

        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            nodeId: target.node.id,
            nodeName: target.node.name,
            previousCharacters,
            characters: target.text.characters,
          },
        };
      }
      case "set_text_properties": {
        const nodeId = request.nodeIds && request.nodeIds[0];
        if (!nodeId) {
          throw new Error("nodeIds is required for set_text_properties");
        }

        const target = await findTextTarget(nodeId, "set_text_properties");
        const text = target.text;
        const params = request.params ?? {};
        const applied: Record<string, unknown> = {};
        // Refuse what the target cannot take before the first write.
        assertTextPropertiesSupported(target, params);

        await loadFontsForTextNode(text);

        if (typeof params.fontFamily === "string" || typeof params.fontStyle === "string") {
          const currentFontName = typeof text.fontName === "symbol" ? null : text.fontName;
          const nextFamily =
            typeof params.fontFamily === "string" ? params.fontFamily : currentFontName?.family;
          const nextStyle =
            typeof params.fontStyle === "string" ? params.fontStyle : currentFontName?.style;

          if (!nextFamily || !nextStyle) {
            throw new Error(
              "fontFamily and fontStyle must resolve to a concrete font for set_text_properties"
            );
          }

          text.fontName = await ensureFont(nextFamily, nextStyle);
          applied.fontName = text.fontName;
        }

        if (typeof params.fontSize === "number") {
          text.fontSize = params.fontSize;
          applied.fontSize = text.fontSize;
        }

        if (
          params.textAlignHorizontal !== undefined ||
          params.textAlignVertical !== undefined ||
          params.textAutoResize !== undefined
        ) {
          if (target.kind !== "text") {
            throw new Error(
              "textAlignHorizontal/textAlignVertical/textAutoResize are only supported on TEXT nodes — they do not exist on STICKY/SHAPE_WITH_TEXT text"
            );
          }
          const node = target.node;
          if (
            params.textAlignHorizontal === "LEFT" ||
            params.textAlignHorizontal === "CENTER" ||
            params.textAlignHorizontal === "RIGHT" ||
            params.textAlignHorizontal === "JUSTIFIED"
          ) {
            node.textAlignHorizontal = params.textAlignHorizontal;
            applied.textAlignHorizontal = node.textAlignHorizontal;
          }

          if (
            params.textAlignVertical === "TOP" ||
            params.textAlignVertical === "CENTER" ||
            params.textAlignVertical === "BOTTOM"
          ) {
            node.textAlignVertical = params.textAlignVertical;
            applied.textAlignVertical = node.textAlignVertical;
          }

          if (
            params.textAutoResize === "NONE" ||
            params.textAutoResize === "WIDTH_AND_HEIGHT" ||
            params.textAutoResize === "HEIGHT" ||
            params.textAutoResize === "TRUNCATE"
          ) {
            node.textAutoResize = params.textAutoResize;
            applied.textAutoResize = node.textAutoResize;
          }
        }

        if (typeof params.lineHeightPx === "number") {
          text.lineHeight = {
            unit: "PIXELS",
            value: params.lineHeightPx,
          };
          applied.lineHeight = text.lineHeight;
        }

        if (typeof params.letterSpacingPx === "number") {
          text.letterSpacing = {
            unit: "PIXELS",
            value: params.letterSpacingPx,
          };
          applied.letterSpacing = text.letterSpacing;
        }

        if (typeof params.fillHex === "string") {
          const fillOpacity =
            typeof params.fillOpacity === "number" ? params.fillOpacity : undefined;
          applyTextFill(text, params.fillHex, fillOpacity);
          applied.fillHex = params.fillHex;
          applied.fillOpacity = fillOpacity ?? 1;
        }

        const node = target.node;
        if (typeof params.x === "number" || typeof params.y === "number") {
          positionNode(node, params.x, params.y);
          applied.x = node.x;
          applied.y = node.y;
        }

        resizeNodeIfSupported(node, params.width, params.height);
        if (typeof params.width === "number" || typeof params.height === "number") {
          applied.width = node.width;
          applied.height = node.height;
        }

        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            nodeId: node.id,
            nodeName: node.name,
            applied,
          },
        };
      }
      case "set_node_properties": {
        // Each id once, in the order first given.
        const nodeIds = [...new Set(request.nodeIds ?? [])];
        if (nodeIds.length === 0) {
          throw new Error("set_node_properties requires nodeId or nodeIds.");
        }
        const patch = readNodePropertyPatch(request.params ?? {});
        if (Object.keys(patch).length === 0) {
          throw new Error("At least one property is required for set_node_properties");
        }

        // Resolve and check every node before writing to any, so a missing id
        // or an unsupported property cannot leave part of the batch applied.
        const nodes: SceneNode[] = [];
        for (const id of nodeIds) nodes.push(await getSceneNodeById(id));
        for (const node of nodes) preflightNodeProperties(node, patch);

        const results = nodes.map((node) => {
          const applied = applyNodeProperties(node, patch);
          return { nodeId: node.id, nodeName: node.name, applied };
        });
        return {
          type: request.type,
          requestId: request.requestId,
          data: results.length === 1 ? results[0] : { updatedCount: results.length, results },
        };
      }
      case "set_solid_fill": {
        const nodeId = request.nodeIds && request.nodeIds[0];
        if (!nodeId) {
          throw new Error("nodeIds is required for set_solid_fill");
        }

        const node = await getSceneNodeById(nodeId);
        const params = request.params ?? {};

        if (typeof params.hex !== "string") {
          throw new Error("hex is required");
        }
        const target = params.target === "stroke" ? "stroke" : "fill";
        const opacity = typeof params.opacity === "number" ? params.opacity : undefined;

        setSolidFill(node, params.hex, opacity, target);

        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            nodeId: node.id,
            nodeName: node.name,
            applied: {
              target,
              hex: params.hex,
              opacity: opacity ?? 1,
            },
          },
        };
      }
      case "set_gradient_fill": {
        const nodeId = request.nodeIds && request.nodeIds[0];
        if (!nodeId) {
          throw new Error("nodeIds is required for set_gradient_fill");
        }

        const node = await getSceneNodeById(nodeId);
        const params = request.params ?? {};

        const target = params.target === "stroke" ? "stroke" : "fill";
        if (target === "fill" && !("fills" in node)) {
          throw new Error(`Node does not support fills: ${node.id}`);
        }
        if (target === "stroke" && !("strokes" in node)) {
          throw new Error(`Node does not support strokes: ${node.id}`);
        }

        const gradientType =
          typeof params.gradientType === "string" ? (params.gradientType as string) : "LINEAR";
        const paintType = `GRADIENT_${gradientType}` as GradientPaintType;
        if (
          paintType !== "GRADIENT_LINEAR" &&
          paintType !== "GRADIENT_RADIAL" &&
          paintType !== "GRADIENT_ANGULAR" &&
          paintType !== "GRADIENT_DIAMOND"
        ) {
          throw new Error(`Unsupported gradient type: ${gradientType}`);
        }

        if (!Array.isArray(params.gradientStops) || params.gradientStops.length < 2) {
          throw new Error("gradientStops must have at least 2 entries");
        }
        const stops = params.gradientStops as GradientStopInput[];

        const transform =
          Array.isArray(params.gradientTransform) && params.gradientTransform.length === 2
            ? (params.gradientTransform as Transform)
            : undefined;

        const opacity = typeof params.opacity === "number" ? params.opacity : undefined;

        const paint = buildGradientPaint(paintType, stops, transform, opacity);

        if (target === "fill") {
          (node as GeometryMixin & { fills: ReadonlyArray<Paint> }).fills = [paint];
        } else {
          (node as GeometryMixin & { strokes: ReadonlyArray<Paint> }).strokes = [paint];
        }

        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            nodeId: node.id,
            nodeName: node.name,
            applied: {
              target,
              gradientType: paintType,
              stops: paint.gradientStops.length,
            },
          },
        };
      }
      case "set_effects": {
        const nodeId = request.nodeIds && request.nodeIds[0];
        if (!nodeId) {
          throw new Error("nodeIds is required for set_effects");
        }

        const node = await getSceneNodeById(nodeId);
        if (!("effects" in node)) {
          throw new Error(`Node does not support effects: ${node.id}`);
        }

        const params = request.params ?? {};
        if (!Array.isArray(params.effects)) {
          throw new Error("effects must be an array (pass [] to clear)");
        }

        const built = (params.effects as Array<Record<string, unknown>>).map((raw, i): Effect => {
          const type = raw.type;
          if (type === "DROP_SHADOW" || type === "INNER_SHADOW") {
            if (typeof raw.color !== "string") {
              throw new Error(`effects[${i}].color must be a hex string`);
            }
            const offset = raw.offset as { x?: unknown; y?: unknown } | undefined;
            if (!offset || typeof offset.x !== "number" || typeof offset.y !== "number") {
              throw new Error(`effects[${i}].offset must be {x,y} numbers`);
            }
            if (typeof raw.radius !== "number") {
              throw new Error(`effects[${i}].radius must be a number`);
            }
            const rgb = parseHexColor(raw.color);
            const alpha = typeof raw.opacity === "number" ? raw.opacity : 1;
            return {
              type,
              color: { r: rgb.r, g: rgb.g, b: rgb.b, a: alpha },
              offset: { x: offset.x, y: offset.y },
              radius: raw.radius,
              spread: typeof raw.spread === "number" ? raw.spread : 0,
              visible: raw.visible === undefined ? true : Boolean(raw.visible),
              blendMode:
                typeof raw.blendMode === "string" ? (raw.blendMode as BlendMode) : "NORMAL",
            };
          }
          if (type === "LAYER_BLUR" || type === "BACKGROUND_BLUR") {
            if (typeof raw.radius !== "number") {
              throw new Error(`effects[${i}].radius must be a number`);
            }
            return {
              type,
              radius: raw.radius,
              visible: raw.visible === undefined ? true : Boolean(raw.visible),
            } as Effect;
          }
          throw new Error(`Unsupported effect type at effects[${i}]: ${String(type)}`);
        });

        (node as BlendMixin & { effects: ReadonlyArray<Effect> }).effects = built;

        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            nodeId: node.id,
            nodeName: node.name,
            applied: { count: built.length },
          },
        };
      }
      case "set_stroke_properties": {
        const nodeId = request.nodeIds && request.nodeIds[0];
        if (!nodeId) {
          throw new Error("nodeIds is required for set_stroke_properties");
        }

        const node = await getSceneNodeById(nodeId);
        const params = request.params ?? {};
        const applied: Record<string, unknown> = {};

        if (typeof params.strokeWeight === "number") {
          if (!("strokeWeight" in node)) {
            throw new Error(`Node does not support strokeWeight: ${node.id}`);
          }
          (node as MinimalStrokesMixin).strokeWeight = params.strokeWeight;
          applied.strokeWeight = params.strokeWeight;
        }

        if (
          params.strokeAlign === "INSIDE" ||
          params.strokeAlign === "OUTSIDE" ||
          params.strokeAlign === "CENTER"
        ) {
          if (!("strokeAlign" in node)) {
            throw new Error(`Node does not support strokeAlign: ${node.id}`);
          }
          (node as MinimalStrokesMixin).strokeAlign = params.strokeAlign;
          applied.strokeAlign = params.strokeAlign;
        }

        if (Array.isArray(params.dashPattern)) {
          if (!("dashPattern" in node)) {
            throw new Error(`Node does not support dashPattern: ${node.id}`);
          }
          const pattern = (params.dashPattern as unknown[]).map((n, i) => {
            if (typeof n !== "number" || n < 0) {
              throw new Error(`dashPattern[${i}] must be a non-negative number`);
            }
            return n;
          });
          (node as MinimalStrokesMixin).dashPattern = pattern;
          applied.dashPattern = pattern;
        }

        if (typeof params.strokeCap === "string") {
          if (!("strokeCap" in node)) {
            throw new Error(`Node does not support strokeCap: ${node.id}`);
          }
          (node as SceneNode & { strokeCap: StrokeCap }).strokeCap = params.strokeCap as StrokeCap;
          applied.strokeCap = params.strokeCap;
        }

        if (typeof params.strokeJoin === "string") {
          if (!("strokeJoin" in node)) {
            throw new Error(`Node does not support strokeJoin: ${node.id}`);
          }
          (node as SceneNode & { strokeJoin: StrokeJoin }).strokeJoin =
            params.strokeJoin as StrokeJoin;
          applied.strokeJoin = params.strokeJoin;
        }

        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            nodeId: node.id,
            nodeName: node.name,
            applied,
          },
        };
      }
      case "set_auto_layout": {
        const nodeId = request.nodeIds && request.nodeIds[0];
        if (!nodeId) {
          throw new Error("nodeIds is required for set_auto_layout");
        }

        const node = await getSceneNodeById(nodeId);
        if (node.type === "SECTION") {
          throw new Error(`Auto-layout is not supported on sections in Figma's API: ${node.id}`);
        }
        if (!("layoutMode" in node)) {
          throw new Error(`Node does not support auto-layout: ${node.id}`);
        }
        const frame = node as FrameNode;
        const params = request.params ?? {};
        const applied: Record<string, unknown> = {};

        if (
          params.layoutMode === "NONE" ||
          params.layoutMode === "HORIZONTAL" ||
          params.layoutMode === "VERTICAL"
        ) {
          frame.layoutMode = params.layoutMode;
          applied.layoutMode = params.layoutMode;
        }

        if (typeof params.itemSpacing === "number") {
          frame.itemSpacing = params.itemSpacing;
          applied.itemSpacing = params.itemSpacing;
        }
        if (typeof params.counterAxisSpacing === "number") {
          (frame as FrameNode & { counterAxisSpacing: number }).counterAxisSpacing =
            params.counterAxisSpacing;
          applied.counterAxisSpacing = params.counterAxisSpacing;
        }

        if (typeof params.paddingTop === "number") {
          frame.paddingTop = params.paddingTop;
          applied.paddingTop = params.paddingTop;
        }
        if (typeof params.paddingRight === "number") {
          frame.paddingRight = params.paddingRight;
          applied.paddingRight = params.paddingRight;
        }
        if (typeof params.paddingBottom === "number") {
          frame.paddingBottom = params.paddingBottom;
          applied.paddingBottom = params.paddingBottom;
        }
        if (typeof params.paddingLeft === "number") {
          frame.paddingLeft = params.paddingLeft;
          applied.paddingLeft = params.paddingLeft;
        }

        if (
          params.primaryAxisAlignItems === "MIN" ||
          params.primaryAxisAlignItems === "MAX" ||
          params.primaryAxisAlignItems === "CENTER" ||
          params.primaryAxisAlignItems === "SPACE_BETWEEN"
        ) {
          frame.primaryAxisAlignItems = params.primaryAxisAlignItems;
          applied.primaryAxisAlignItems = params.primaryAxisAlignItems;
        }
        if (
          params.counterAxisAlignItems === "MIN" ||
          params.counterAxisAlignItems === "MAX" ||
          params.counterAxisAlignItems === "CENTER" ||
          params.counterAxisAlignItems === "BASELINE"
        ) {
          frame.counterAxisAlignItems = params.counterAxisAlignItems;
          applied.counterAxisAlignItems = params.counterAxisAlignItems;
        }

        if (params.primaryAxisSizingMode === "FIXED" || params.primaryAxisSizingMode === "AUTO") {
          frame.primaryAxisSizingMode = params.primaryAxisSizingMode;
          applied.primaryAxisSizingMode = params.primaryAxisSizingMode;
        }
        if (params.counterAxisSizingMode === "FIXED" || params.counterAxisSizingMode === "AUTO") {
          frame.counterAxisSizingMode = params.counterAxisSizingMode;
          applied.counterAxisSizingMode = params.counterAxisSizingMode;
        }

        if (params.layoutWrap === "NO_WRAP" || params.layoutWrap === "WRAP") {
          (frame as FrameNode & { layoutWrap: "NO_WRAP" | "WRAP" }).layoutWrap = params.layoutWrap;
          applied.layoutWrap = params.layoutWrap;
        }

        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            nodeId: node.id,
            nodeName: node.name,
            applied,
          },
        };
      }
      case "create_page": {
        const params = request.params ?? {};
        const page = figma.createPage();

        if (typeof params.name === "string") {
          page.name = params.name;
        }

        // The document is loaded with `documentAccess: "dynamic-page"`, so the
        // page must be switched with the async setter — assigning
        // `figma.currentPage` directly throws there.
        if (params.setAsCurrent === true) {
          await figma.setCurrentPageAsync(page);
        }

        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            pageId: page.id,
            pageName: page.name,
            index: figma.root.children.indexOf(page),
            isCurrentPage: figma.currentPage.id === page.id,
          },
        };
      }
      case "create_frame": {
        const params = request.params ?? {};
        const frame = figma.createFrame();

        if (typeof params.name === "string") {
          frame.name = params.name;
        }

        const width = typeof params.width === "number" ? params.width : 100;
        const height = typeof params.height === "number" ? params.height : 100;
        frame.resize(width, height);

        if (typeof params.fillHex === "string") {
          const fillOpacity =
            typeof params.fillOpacity === "number" ? params.fillOpacity : undefined;
          setSolidFill(frame, params.fillHex, fillOpacity);
        }

        await appendToParentIfProvided(frame, params.parentId);
        positionNode(frame, params.x, params.y);

        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            nodeId: frame.id,
            nodeName: frame.name,
            parentId: frame.parent?.id,
            x: frame.x,
            y: frame.y,
            width: frame.width,
            height: frame.height,
          },
        };
      }
      case "create_text": {
        const params = request.params ?? {};
        const text = figma.createText();

        const fontFamily = typeof params.fontFamily === "string" ? params.fontFamily : "Inter";
        const fontStyle = typeof params.fontStyle === "string" ? params.fontStyle : "Regular";
        text.fontName = await ensureFont(fontFamily, fontStyle);

        if (typeof params.name === "string") {
          text.name = params.name;
        }
        if (typeof params.characters === "string") {
          text.characters = params.characters;
        }
        if (typeof params.fontSize === "number") {
          text.fontSize = params.fontSize;
        }
        if (typeof params.fillHex === "string") {
          const fillOpacity =
            typeof params.fillOpacity === "number" ? params.fillOpacity : undefined;
          applyTextFill(text, params.fillHex, fillOpacity);
        }

        if (
          params.textAlignHorizontal === "LEFT" ||
          params.textAlignHorizontal === "CENTER" ||
          params.textAlignHorizontal === "RIGHT" ||
          params.textAlignHorizontal === "JUSTIFIED"
        ) {
          text.textAlignHorizontal = params.textAlignHorizontal;
        }

        if (
          params.textAutoResize === "NONE" ||
          params.textAutoResize === "WIDTH_AND_HEIGHT" ||
          params.textAutoResize === "HEIGHT" ||
          params.textAutoResize === "TRUNCATE"
        ) {
          text.textAutoResize = params.textAutoResize;
        }

        resizeNodeIfSupported(text, params.width, params.height);
        await appendToParentIfProvided(text, params.parentId);
        positionNode(text, params.x, params.y);

        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            nodeId: text.id,
            nodeName: text.name,
            parentId: text.parent?.id,
            characters: text.characters,
            x: text.x,
            y: text.y,
            width: text.width,
            height: text.height,
          },
        };
      }
      case "create_shape": {
        const params = request.params ?? {};
        const shapeType = params.shapeType;
        let node: SceneNode;

        if (shapeType === "ELLIPSE") {
          node = figma.createEllipse();
        } else if (shapeType === "LINE") {
          node = figma.createLine();
        } else {
          node = figma.createRectangle();
        }

        if (typeof params.name === "string") {
          node.name = params.name;
        }

        resizeNodeIfSupported(node, params.width, params.height);

        if (typeof params.rotation === "number" && "rotation" in node) {
          node.rotation = params.rotation;
        }

        if (shapeType === "LINE" && typeof params.fillHex === "string") {
          throw new Error("LINE shapes do not support fillHex — use strokeHex instead");
        }

        if (typeof params.fillHex === "string") {
          const fillOpacity =
            typeof params.fillOpacity === "number" ? params.fillOpacity : undefined;
          setSolidFill(node, params.fillHex, fillOpacity);
        }

        if (shapeType === "LINE" && typeof params.strokeHex !== "string") {
          throw new Error(
            "LINE shapes require strokeHex (lines have no fill, so without a stroke they are invisible)"
          );
        }

        if (typeof params.strokeHex === "string") {
          // No `"strokes" in node` guard here: `node` is one of the ellipse,
          // line, or rectangle created above, and all three have strokes.
          const strokeOpacity =
            typeof params.strokeOpacity === "number" ? params.strokeOpacity : undefined;
          setSolidFill(node, params.strokeHex, strokeOpacity, "stroke");
        }

        if ("strokeWeight" in node && typeof params.strokeWeight === "number") {
          node.strokeWeight = params.strokeWeight;
        }

        if (typeof params.cornerRadius === "number" && "cornerRadius" in node) {
          node.cornerRadius = params.cornerRadius;
        }

        await appendToParentIfProvided(node, params.parentId);
        positionNode(node, params.x, params.y);

        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            nodeId: node.id,
            nodeName: node.name,
            shapeType,
            parentId: node.parent?.id,
            x: "x" in node ? node.x : undefined,
            y: "y" in node ? node.y : undefined,
            width: "width" in node ? node.width : undefined,
            height: "height" in node ? node.height : undefined,
          },
        };
      }
      case "create_image": {
        const params = request.params ?? {};
        const hasBytes = typeof params.imageBase64 === "string" && params.imageBase64.length > 0;
        const hasHash = typeof params.imageHash === "string" && params.imageHash.length > 0;
        if (hasBytes === hasHash) {
          throw new Error("create_image needs exactly one of imageBase64 and imageHash");
        }

        const scaleMode = params.scaleMode === "FIT" ? "FIT" : "FILL";
        let retries = 0;
        let knownSize: { width: number; height: number } | undefined;
        // Bytes are uploaded (with retries) and a hash is looked up; either gives the image.
        const getImage = async (): Promise<Image> => {
          if (!hasBytes) {
            return imageFromHash((h) => figma.getImageByHash(h), params.imageHash as string);
          }
          const imageBytes = decodeBase64ToBytes(params.imageBase64 as string);
          // A failed upload still says what its retries cost (withSpentRetries).
          const spend = newRetrySpend();
          const uploaded = await retryTransient(
            () => uploadImage((b) => figma.createImage(b), imageBytes),
            { spend }
          ).catch((error: unknown) => {
            throw withSpentRetries(error, spend);
          });
          knownSize = uploaded.value.imageSize;
          retries = uploaded.retries;
          return uploaded.value.image;
        };

        if (typeof params.targetNodeId === "string") {
          const target = await figma.getNodeByIdAsync(params.targetNodeId);
          if (!target) throw new Error(targetNotFound(params.targetNodeId));
          // A bad target is refused before the upload, so it leaves no orphan image.
          const { image, fills } = await prepareImageFill(
            target as unknown as FillTarget,
            params.replaceFills === true,
            figma.mixed,
            scaleMode,
            getImage
          );
          (target as unknown as { fills: Paint[] }).fills = fills as Paint[];
          return {
            type: request.type,
            requestId: request.requestId,
            data: {
              nodeId: target.id,
              nodeType: target.type,
              nodeName: target.name,
              imageHash: image.hash,
              ...(retries > 0 ? { retries } : {}),
            },
          };
        }

        const image = await getImage();
        const imageSize = knownSize ?? (await retryTransient(() => image.getSizeAsync())).value;
        // Find the parent first: a bad one then leaves no stray rectangle (and a resend no second).
        const parent =
          typeof params.parentId === "string" ? await getParentNodeById(params.parentId) : null;
        const node = figma.createRectangle();

        if (typeof params.name === "string") {
          node.name = params.name;
        }

        const aspectRatio = imageSize.width / imageSize.height;
        const width =
          typeof params.width === "number"
            ? params.width
            : typeof params.height === "number"
              ? params.height * aspectRatio
              : imageSize.width;
        const height =
          typeof params.height === "number"
            ? params.height
            : typeof params.width === "number"
              ? params.width / aspectRatio
              : imageSize.height;

        node.resize(width, height);
        node.fills = [
          {
            type: "IMAGE",
            imageHash: image.hash,
            scaleMode: params.scaleMode === "FIT" ? "FIT" : "FILL",
          },
        ];

        if (typeof params.cornerRadius === "number") {
          node.cornerRadius = params.cornerRadius;
        }

        if (parent) parent.appendChild(node);
        positionNode(node, params.x, params.y);

        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            nodeId: node.id,
            nodeName: node.name,
            parentId: node.parent?.id,
            x: node.x,
            y: node.y,
            width: node.width,
            height: node.height,
            imageHash: image.hash,
            ...(retries > 0 ? { retries } : {}),
          },
        };
      }
      case "create_svg": {
        const params = request.params ?? {};
        return {
          type: request.type,
          requestId: request.requestId,
          data: await createSvg(params.svgText as string, params as SvgPlacement, {
            createNodeFromSvg: (svg) => figma.createNodeFromSvg(svg),
            getParentNodeById,
          }),
        };
      }
      case "import_html_layers": {
        // The import's deadline and retry budget start now, as the request arrives and before
        // any await: a slow parent lookup counts against the deadline too. A relay from before
        // jobs stops waiting 180 s after it sent the call, time in the queue included.
        const tally: RetryTally = newImportTally(
          Date.now,
          relayKeepsJob(request)
            ? undefined
            : dispatchDeadline(request, Date.now()) - (LEGACY_WAIT_MS - HTML_IMPORT_DEADLINE_MS)
        );
        const params = request.params ?? {};
        const root = params.layers as
          { type?: unknown; width?: unknown; height?: unknown } | undefined;
        if (!root || typeof root !== "object" || typeof root.type !== "string") {
          throw new Error(
            "layers (an html-figma LayerNode tree) is required for import_html_layers"
          );
        }
        // The relay's keys on the root are data, not node properties: take them off before
        // the renderer assigns the root. relaySkipped feeds the result's `skipped`.
        const { relayImages, relaySkipped } = takeRelayFields(root as Record<string, unknown>);
        tally.relayImages = relayImages;

        const depth = htmlLayerDepth(root);
        if (depth > MAX_HTML_LAYER_DEPTH) {
          throw new Error(htmlDepthRefusal(depth));
        }

        // Same contract as the create_* tools: when parentId is given the wrapper is appended
        // into it and x/y are relative to that parent. The parent is found first, and the
        // wrapper is created only if the deadline has not passed meanwhile.
        const wrapper = await placeImportWrapper(
          tally,
          // The node lookup and a page's load are each raced against the deadline, and a page
          // found late is never loaded (findImportParent).
          async () =>
            typeof params.parentId === "string"
              ? await findImportParent<BaseNode & ChildrenMixin & ImportParent>(
                  params.parentId,
                  {
                    getNodeByIdAsync: (id) => figma.getNodeByIdAsync(id),
                    supportsChildren: (node: BaseNode) => supportsChildren(node),
                    visitPage: (page) =>
                      activeTracker?.visit(page as PageNode, { untouched: true }),
                  },
                  tally
                )
              : undefined,
          () => {
            const frame = figma.createFrame();
            frame.name =
              typeof params.name === "string" && params.name.length > 0
                ? params.name
                : "imported layers";
            const rootWidth = typeof root.width === "number" ? root.width : 100;
            const rootHeight = typeof root.height === "number" ? root.height : 100;
            frame.resize(Math.max(rootWidth, 1), Math.max(rootHeight, 1));
            frame.fills = [];
            frame.clipsContent = true;
            return frame;
          },
          // Positioned in the same deadline-checked step that creates and appends it.
          (frame) => positionNode(frame, params.x, params.y),
          // The lookup may have outlasted the job's own start deadline, which is the relay's.
          () => !pastStart(request.requestId)
        );

        // html-figma catches per-layer render errors internally and keeps
        // going, so a failed layer would otherwise be silent. Count the tree
        // up front and compare with how many layers actually rendered.
        const expectedLayerCount = countLayers(root);

        let layerCount = 0;
        const progress = toolProgress(request);
        // html-figma renderer: walks the tree, creates frames/text/rects/SVG
        // vectors, matches installed fonts (including weights carried by the
        // serialization), and resolves image fills.
        await addLayersToFrame(
          [root as never],
          wrapper,
          () => {
            layerCount += 1;
            progress(layerCount, expectedLayerCount, "layers imported");
          },
          tally
        );

        const report = buildImportReport(
          relaySkipped,
          tally.imagesDropped,
          params.relayReport,
          tally.firstUploadError
        );
        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            nodeId: wrapper.id,
            nodeName: wrapper.name,
            parentId: wrapper.parent?.id,
            x: wrapper.x,
            y: wrapper.y,
            width: wrapper.width,
            height: wrapper.height,
            layerCount,
            expectedLayerCount,
            ...(tally.imageRetries > 0 ? { imageRetries: tally.imageRetries } : {}),
            ...report,
            ...(layerCount < expectedLayerCount
              ? {
                  warning: partialImportWarning(
                    expectedLayerCount - layerCount,
                    expectedLayerCount,
                    wrapper.id,
                    tally
                  ),
                }
              : {}),
          },
        };
      }
      case "duplicate_nodes": {
        if (!request.nodeIds || request.nodeIds.length === 0) {
          throw new Error("nodeIds is required for duplicate_nodes");
        }

        // Check every node before the first clone, so a refusal copies nothing.
        const originals: SceneNode[] = [];
        for (const nodeId of request.nodeIds) {
          const node = await getSceneNodeById(nodeId);
          if (!("clone" in node) || typeof node.clone !== "function") {
            throw new Error(`Node does not support duplication: ${node.id}`);
          }
          assertDuplicableInPlace("duplicate_nodes", node);
          originals.push(node);
        }

        const created: SceneNode[] = [];
        const duplicates = await removeOnFailure(created, async () =>
          originals.map((node) => {
            const clone = node.clone();
            created.push(clone);
            // Figma puts the clone of an off-page node on the current page.
            keepBesideOriginal(node, clone);
            return {
              sourceNodeId: node.id,
              nodeId: clone.id,
              nodeName: clone.name,
              parentId: clone.parent?.id,
            };
          })
        );

        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            duplicatedCount: duplicates.length,
            duplicates,
          },
        };
      }
      case "fit_to_content":
      case "distribute_horizontally":
      case "distribute_vertically":
      case "align_to_grid":
      case "place_below":
      case "place_right_of":
      case "duplicate_with_offset":
        return {
          type: request.type,
          requestId: request.requestId,
          data: await executeLayoutAction(
            request.type,
            request.nodeIds ?? [],
            (request.params ?? {}) as LayoutParams,
            { getSceneNodeById }
          ),
        };
      case "reparent_nodes": {
        if (!request.nodeIds || request.nodeIds.length === 0) {
          throw new Error("nodeIds is required for reparent_nodes");
        }
        const parentId = request.params?.parentId;
        if (typeof parentId !== "string") {
          throw new Error("parentId is required for reparent_nodes");
        }

        const parent = await getParentNodeById(parentId);
        const moved = [];

        for (const nodeId of request.nodeIds) {
          const node = await getSceneNodeById(nodeId);
          parent.appendChild(node);
          moved.push({
            nodeId: node.id,
            nodeName: node.name,
            parentId: node.parent?.id,
          });
        }

        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            movedCount: moved.length,
            moved,
          },
        };
      }
      case "group_nodes": {
        if (!request.nodeIds || request.nodeIds.length === 0) {
          throw new Error("nodeIds is required for group_nodes");
        }

        const nodes = await Promise.all(request.nodeIds.map((nodeId) => getSceneNodeById(nodeId)));

        const explicitParentId = request.params?.parentId;
        let parent: BaseNode & ChildrenMixin;
        if (typeof explicitParentId === "string") {
          parent = await getParentNodeById(explicitParentId);
        } else {
          const parents = new Set(nodes.map((n) => n.parent?.id));
          if (parents.size !== 1 || parents.has(undefined)) {
            throw new Error(
              "group_nodes requires all nodes to share a parent, or pass parentId explicitly"
            );
          }
          const sharedParent = nodes[0].parent;
          if (!sharedParent || !supportsChildren(sharedParent)) {
            throw new Error("Shared parent does not support children");
          }
          parent = sharedParent;
        }

        const group = figma.group(nodes, parent);
        const name = request.params?.name;
        if (typeof name === "string") {
          group.name = name;
        }

        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            nodeId: group.id,
            nodeName: group.name,
            parentId: group.parent?.id,
            childIds: group.children.map((c) => c.id),
          },
        };
      }
      case "ungroup_node": {
        const nodeId = request.nodeIds && request.nodeIds[0];
        if (!nodeId) {
          throw new Error("nodeIds is required for ungroup_node");
        }

        const node = await getSceneNodeById(nodeId);
        if (node.type !== "GROUP" && node.type !== "FRAME") {
          throw new Error(`ungroup_node only works on GROUP or FRAME nodes, got ${node.type}`);
        }

        const parentId = node.parent?.id;
        const orphans = figma.ungroup(node as GroupNode | FrameNode);

        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            parentId,
            orphanIds: orphans.map((o) => o.id),
          },
        };
      }
      case "set_selection": {
        const ids = request.nodeIds ?? [];
        const nodes: SceneNode[] = [];
        for (const id of ids) {
          nodes.push(await getSceneNodeById(id));
        }
        figma.currentPage.selection = nodes;

        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            selectedCount: nodes.length,
            selectedIds: nodes.map((n) => n.id),
          },
        };
      }
      case "scroll_and_zoom_into_view": {
        if (!request.nodeIds || request.nodeIds.length === 0) {
          throw new Error("nodeIds is required for scroll_and_zoom_into_view");
        }

        const nodes = await Promise.all(request.nodeIds.map((nodeId) => getSceneNodeById(nodeId)));
        figma.viewport.scrollAndZoomIntoView(nodes);

        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            framedCount: nodes.length,
            framedIds: nodes.map((n) => n.id),
          },
        };
      }
      case "delete_nodes": {
        if (request.params?.confirm !== true) {
          throw new Error("delete_nodes requires confirm: true");
        }
        if (!request.nodeIds || request.nodeIds.length === 0) {
          throw new Error("nodeIds is required for delete_nodes");
        }

        const nodes = await Promise.all(request.nodeIds.map((nodeId) => getSceneNodeById(nodeId)));
        const deletions = nodes.map((node) => ({
          nodeId: node.id,
          nodeName: node.name,
          parentId: node.parent?.id,
        }));

        for (const node of nodes) {
          node.remove();
        }

        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            deletedCount: deletions.length,
            deletions,
          },
        };
      }
      case "get_motion_styles": {
        const motion = figma.motion;
        if (!motion || typeof motion.figmaAnimationStyles !== "function") {
          throw new Error(
            "figma.motion.figmaAnimationStyles is not available in this Figma version"
          );
        }
        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            styles: motion.figmaAnimationStyles(),
          },
        };
      }
      case "get_node_motion": {
        const nodeId = request.nodeIds && request.nodeIds[0];
        if (!nodeId) throw new Error("nodeIds is required for get_node_motion");
        const node = await getSceneNodeById(nodeId);
        if (!isMotionNode(node)) {
          throw new Error(`Node does not support animations: ${nodeId}`);
        }
        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            animationStyles: node.animationStyles,
            animations: node.animations,
            manualKeyframeTracks: node.manualKeyframeTracks,
            timelines: node.timelines,
          },
        };
      }
      case "apply_animation_style": {
        const nodeId = request.nodeIds && request.nodeIds[0];
        if (!nodeId) throw new Error("nodeIds is required for apply_animation_style");
        const styleId = request.params?.styleId;
        if (typeof styleId !== "string")
          throw new Error("styleId is required for apply_animation_style");
        const node = await getSceneNodeById(nodeId);
        if (!isMotionNode(node)) {
          throw new Error(`Node does not support applyAnimationStyle: ${nodeId}`);
        }
        const animationStyleData = request.params?.animationStyleData as
          AnimationStyleConfiguration | undefined;
        node.applyAnimationStyle(styleId, animationStyleData);
        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            nodeId: node.id,
            animationStyles: node.animationStyles,
          },
        };
      }
      case "remove_animation_style": {
        const nodeId = request.nodeIds && request.nodeIds[0];
        if (!nodeId) throw new Error("nodeIds is required for remove_animation_style");
        const node = await getSceneNodeById(nodeId);
        if (!isMotionNode(node)) {
          throw new Error(`Node does not support removeAnimationStyle: ${nodeId}`);
        }
        const animationStyleId = request.params?.animationStyleId;
        if (typeof animationStyleId === "string") {
          node.removeAnimationStyle(animationStyleId);
        } else {
          const appliedStyles = node.animationStyles || [];
          for (const style of appliedStyles) {
            node.removeAnimationStyle(style.id);
          }
        }
        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            nodeId: node.id,
            animationStyles: node.animationStyles,
          },
        };
      }

      case "apply_manual_keyframe_track": {
        const nodeId = request.nodeIds && request.nodeIds[0];
        if (!nodeId) throw new Error("nodeIds is required for apply_manual_keyframe_track");
        const field = request.params?.field;
        const track = request.params?.track;
        if (!field || !track)
          throw new Error("field and track are required for apply_manual_keyframe_track");

        const node = await getSceneNodeById(nodeId);
        if (!isMotionNode(node)) {
          throw new Error(`Node does not support applyManualKeyframeTrack: ${nodeId}`);
        }
        node.applyManualKeyframeTrack(field as KeyframeField, track as ManualKeyframeTrackInput);
        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            nodeId: node.id,
            manualKeyframeTracks: node.manualKeyframeTracks,
          },
        };
      }

      case "remove_manual_keyframe_track": {
        const nodeId = request.nodeIds && request.nodeIds[0];
        if (!nodeId) throw new Error("nodeIds is required for remove_manual_keyframe_track");
        const field = request.params?.field;
        if (!field) throw new Error("field is required for remove_manual_keyframe_track");

        const node = await getSceneNodeById(nodeId);
        if (!isMotionNode(node)) {
          throw new Error(`Node does not support removeManualKeyframeTrack: ${nodeId}`);
        }
        node.removeManualKeyframeTrack(field as KeyframeField);
        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            nodeId: node.id,
            manualKeyframeTracks: node.manualKeyframeTracks,
          },
        };
      }

      case "set_timeline_duration": {
        const nodeId = request.nodeIds && request.nodeIds[0];
        if (!nodeId) throw new Error("nodeIds is required for set_timeline_duration");
        const timelineId = request.params?.timelineId;
        const duration = request.params?.duration;
        if (typeof timelineId !== "string" || typeof duration !== "number") {
          throw new Error("timelineId and duration are required for set_timeline_duration");
        }

        const node = await getSceneNodeById(nodeId);
        if (!isMotionNode(node)) {
          throw new Error(`Node does not support setTimelineDuration: ${nodeId}`);
        }
        node.setTimelineDuration(timelineId, duration);
        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            nodeId: node.id,
            timelines: node.timelines,
          },
        };
      }
      // run_script_fonts is run_script with fonts to preload. The relay sends a font-bearing
      // script under that type so a plugin that predates font preloading refuses it ("Unknown
      // request type") instead of running it without the fonts.
      case "run_script":
      case "run_script_fonts": {
        const code = request.params?.code;
        if (typeof code !== "string") {
          throw new Error("run_script requires a `code` string parameter.");
        }
        const fontParams = request.params?.fonts;
        const use = request.params?.use;
        if (Array.isArray(use) && use.length > 0 && !token) {
          throw new Error("run_script's use needs a tracked job, and this call has none.");
        }
        // An unknown helper fails before any font loads or the script runs.
        const helpers =
          Array.isArray(use) && use.length > 0
            ? loadHelpers(
                figma.root,
                use.filter((name): name is string => typeof name === "string")
              )
            : undefined;
        const outcome = await runScriptWithFonts(
          code,
          Array.isArray(fontParams) ? (fontParams as FontName[]) : undefined,
          request.params?.fontsOptional === true,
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
                      progress: scriptProgress((progress) =>
                        figma.ui.postMessage({
                          type: "job-progress",
                          jobId: request.requestId,
                          progress,
                        })
                      ),
                      cancelled: () => token.cancelled,
                    },
                    // Declared its own figma: no guard, so no cancel and no early queue release.
                    onUnguarded: () => pluginJobs.markUnguarded(request.requestId),
                    helpers,
                    // Checked after its fonts loaded, just before the body runs.
                    mayStart: () => !pastStart(request.requestId),
                    tooLate: PREPARED_TOO_LATE_MESSAGE,
                  })
                : runScript(source),
          }
        );
        // Surface failures on the response's `error` channel so the MCP layer
        // marks the tool result as an error instead of a successful payload
        // that happens to contain a failure.
        if (!outcome.ok) {
          throw outcome.notStarted
            ? new NotStartedError(outcome.error)
            : outcome.cancelled
              ? new CancelledError(outcome.error)
              : new Error(outcome.error);
        }
        return {
          type: request.type,
          requestId: request.requestId,
          data: outcome,
        };
      }
      case "script_helpers": {
        const action = request.params?.action;
        const data =
          action === "save"
            ? saveHelper(figma.root, request.params?.name, request.params?.code)
            : action === "delete"
              ? deleteHelper(figma.root, request.params?.name)
              : action === "list"
                ? { helpers: listHelpers(figma.root) }
                : (() => {
                    throw new Error("script_helpers action must be save, list or delete.");
                  })();
        return { type: request.type, requestId: request.requestId, data };
      }
      case "file_notes": {
        const action = request.params?.action;
        const agent = request.agent;
        const data =
          action === "read"
            ? readNotes(figma.root)
            : action === "append"
              ? appendNote(figma.root, request.params?.text, agent)
              : action === "replace"
                ? replaceNotes(figma.root, request.params?.text, agent)
                : (() => {
                    throw new Error("file_notes action must be read, append or replace.");
                  })();
        return { type: request.type, requestId: request.requestId, data };
      }
      case "get_context_for_code_connect": {
        // The id rides on nodeIds: validateRpc strips `nodeId` from params on
        // the follower → leader hop.
        const nodeId = request.nodeIds?.[0];
        if (!nodeId) {
          throw new Error("get_context_for_code_connect requires a node id.");
        }
        const node = await figma.getNodeByIdAsync(nodeId);
        if (!node) {
          throw new Error(`Node ${nodeId} not found in this file. Check the id and the fileKey.`);
        }
        const main = node.type === "INSTANCE" ? await node.getMainComponentAsync() : null;
        return {
          type: request.type,
          requestId: request.requestId,
          data: describeForCodeConnect(node as unknown as NodeLike, main?.id),
        };
      }
      case "create_sticky": {
        const params = request.params ?? {};
        // A bad parent is found before anything is created.
        const parent = await optionalParent(params.parentId);
        const created: SceneNode[] = [];
        const sticky = await removeOnFailure(created, async () => {
          const sticky = figma.createSticky();
          created.push(sticky);
          if (typeof params.name === "string") sticky.name = params.name;
          if (typeof params.isWideWidth === "boolean") sticky.isWideWidth = params.isWideWidth;
          // FigJam text needs its font loaded before characters change, exactly
          // as design text does.
          await figma.loadFontAsync(sticky.text.fontName as FontName);
          if (typeof params.text === "string") sticky.text.characters = params.text;
          parent?.appendChild(sticky);
          positionNode(sticky, params.x, params.y);
          return sticky;
        });
        return {
          type: request.type,
          requestId: request.requestId,
          data: { ...describeCreated(sticky), parentId: sticky.parent?.id },
        };
      }
      case "create_shape_with_text": {
        const params = request.params ?? {};
        const parent = await optionalParent(params.parentId);
        const created: SceneNode[] = [];
        const shape = await removeOnFailure(created, async () => {
          const shape = figma.createShapeWithText();
          created.push(shape);
          // A new shape takes the one last picked in the toolbar; the tool
          // promises SQUARE when none is asked for.
          shape.shapeType =
            typeof params.shapeType === "string"
              ? (params.shapeType as ShapeWithTextNode["shapeType"])
              : "SQUARE";
          if (typeof params.name === "string") shape.name = params.name;
          // The label's current font must be loaded before its text changes,
          // and a new font before it is assigned.
          await figma.loadFontAsync(shape.text.fontName as FontName);
          if (typeof params.fontFamily === "string" || typeof params.fontStyle === "string") {
            const current = shape.text.fontName as FontName;
            shape.text.fontName = await ensureFont(
              typeof params.fontFamily === "string" ? params.fontFamily : current.family,
              typeof params.fontStyle === "string" ? params.fontStyle : current.style
            );
          }
          if (typeof params.text === "string") shape.text.characters = params.text;
          if (typeof params.fontSize === "number") shape.text.fontSize = params.fontSize;
          if (typeof params.textFillHex === "string") {
            applyTextFill(shape.text, params.textFillHex, numberParam(params.textFillOpacity));
          }
          if (typeof params.fillHex === "string") {
            setSolidFill(shape, params.fillHex, numberParam(params.fillOpacity));
          }
          if (typeof params.strokeHex === "string") {
            setSolidFill(shape, params.strokeHex, numberParam(params.strokeOpacity), "stroke");
          }
          if (typeof params.strokeWeight === "number") shape.strokeWeight = params.strokeWeight;
          if (typeof params.width === "number" && typeof params.height === "number") {
            shape.resize(params.width, params.height);
          }
          if (typeof params.rotation === "number") shape.rotation = params.rotation;
          parent?.appendChild(shape);
          positionNode(shape, params.x, params.y);
          return shape;
        });
        return {
          type: request.type,
          requestId: request.requestId,
          data: { ...describeCreated(shape), parentId: shape.parent?.id },
        };
      }
      case "create_connector": {
        const params = request.params ?? {};
        const ends = (["start", "end"] as const).map((end): ConnectorEnd => {
          const nodeId = params[`${end}NodeId`];
          const x = params[`${end}X`];
          const y = params[`${end}Y`];
          if (typeof nodeId === "string") {
            return {
              kind: "node",
              nodeId,
              anchor: params[`${end}Anchor`] as ConnectorAnchor | undefined,
            };
          }
          if (typeof x === "number" && typeof y === "number") {
            return { kind: "point", position: { x, y } };
          }
          throw new Error(
            `create_connector needs ${end}NodeId, or both ${end}X and ${end}Y, for its ${end}.`
          );
        });
        const parent = await optionalParent(params.parentId);
        // Everything a connector joins must be on the page it is drawn on;
        // check before creating so a failure leaves nothing behind.
        const targetPage = parent ? pageOf(parent) : figma.currentPage;
        for (const end of ends) {
          if (end.kind !== "node") continue;
          const endpoint = await figma.getNodeByIdAsync(end.nodeId);
          if (!endpoint || endpoint.type === "DOCUMENT" || endpoint.type === "PAGE") {
            throw new Error(
              `Connector endpoint ${end.nodeId} is not a node on this board. Check the id with get_document and the fileKey with list_files.`
            );
          }
          const endpointPage = pageOf(endpoint);
          if (targetPage && endpointPage && endpointPage.id !== targetPage.id) {
            throw new Error(
              `Connector endpoint ${end.nodeId} is on another page (${endpointPage.name}). Draw the connector on that page, or move the node first.`
            );
          }
        }
        const [start, end] = ends;
        const created: SceneNode[] = [];
        const connector = await removeOnFailure(created, async () => {
          const connector = figma.createConnector();
          created.push(connector);
          if (typeof params.name === "string") connector.name = params.name;
          // Join the parent first, so node ends attach in their final parent.
          parent?.appendChild(connector);
          if (start.kind === "node" && end.kind === "node") {
            attachConnector(connector, start.nodeId, end.nodeId, {
              start: start.anchor,
              end: end.anchor,
            });
          } else {
            // A connector takes the toolbar's line type, and a straight one
            // refuses side magnets: set it before any node end.
            connector.connectorLineType = "ELBOWED";
            const mixed = start.kind !== end.kind;
            const endpoint = (connectorEnd: ConnectorEnd): ConnectorEndpoint => {
              if (connectorEnd.kind === "node") {
                return {
                  endpointNodeId: connectorEnd.nodeId,
                  magnet: magnetFor(connectorEnd.anchor),
                };
              }
              return mixed
                ? freeEndBesideNode(parent, connectorEnd.position)
                : { position: toCanvasPoint(parent, connectorEnd.position) };
            };
            connector.connectorStart = endpoint(start);
            connector.connectorEnd = endpoint(end);
          }
          if (typeof params.strokeHex === "string") {
            setSolidFill(connector, params.strokeHex, undefined, "stroke");
          }
          if (typeof params.strokeWeight === "number") connector.strokeWeight = params.strokeWeight;
          if (typeof params.text === "string" && params.text !== "") {
            await figma.loadFontAsync(labelFont(connector.text.fontName as FontName));
            connector.text.characters = params.text;
          }
          // Figma moves a connector with a node end into the closest container
          // its ends share; one that ended up elsewhere is removed, not
          // returned under a parent nobody asked for.
          const placed = connector.parent;
          if (parent && placed?.id !== parent.id) {
            throw new Error(
              `Figma put the connector in ${placed?.name} (${placed?.id}), not in ${parent.name} (${parent.id}): a connector stays in the closest container its node ends share. Pass parentId ${placed?.id}, or move the endpoint nodes so ${parent.id} is the closest container they share.`
            );
          }
          return connector;
        });
        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            nodeId: connector.id,
            nodeName: connector.name,
            type: connector.type,
            parentId: connector.parent?.id,
            startNodeId: start.kind === "node" ? start.nodeId : undefined,
            endNodeId: end.kind === "node" ? end.nodeId : undefined,
          },
        };
      }
      case "create_section": {
        const params = request.params ?? {};
        const parent = await optionalParent(params.parentId);
        const created: SceneNode[] = [];
        const section = await removeOnFailure(created, async () => {
          const section = figma.createSection();
          created.push(section);
          if (typeof params.name === "string") section.name = params.name;
          if (typeof params.width === "number" && typeof params.height === "number") {
            section.resizeWithoutConstraints(params.width, params.height);
          }
          if (typeof params.fillHex === "string") {
            setSolidFill(section, params.fillHex, numberParam(params.fillOpacity));
          }
          if (typeof params.sectionContentsHidden === "boolean") {
            section.sectionContentsHidden = params.sectionContentsHidden;
          }
          parent?.appendChild(section);
          positionNode(section, params.x, params.y);
          return section;
        });
        return {
          type: request.type,
          requestId: request.requestId,
          data: { ...describeCreated(section), parentId: section.parent?.id },
        };
      }
      case "render_diagram": {
        // Parsed and laid out server-side; readDiagramPayload refuses anything
        // this case could not draw exactly, before anything is created.
        const diagram = readDiagramPayload(request.params?.diagram);
        const origin = placementOrigin(
          figma.currentPage.children
            .map((child) => child.absoluteBoundingBox)
            .filter((box): box is Box => box !== null)
        );
        const created: SceneNode[] = [];
        const shapes = new Map<string, ShapeWithTextNode>();
        // Every new shape and connector starts in the same default font.
        const loadFont = fontLoader((font) => figma.loadFontAsync(font));
        const progress = toolProgress(request);
        const steps = diagram.nodes.length + diagram.edges.length + diagram.segments.length;
        const drawn = (): void => progress(created.length, steps, "shapes and connectors drawn");
        try {
          // Scripts are not atomic, but this tool can be: take back everything
          // it drew so a failure never leaves half a diagram on the board.
          await removeOnFailure(created, async () => {
            for (const item of diagram.nodes) {
              const shape = figma.createShapeWithText();
              created.push(shape);
              shape.shapeType = shapeFor(item.shape);
              await loadFont(shape.text.fontName as FontName);
              shape.text.characters = item.label;
              shape.resize(item.width, item.height);
              shape.x = origin.x + item.x;
              shape.y = origin.y + item.y;
              if (item.shape === "start" || item.shape === "end") {
                shape.fills = [{ type: "SOLID", color: { r: 0.12, g: 0.12, b: 0.12 } }];
              }
              shapes.set(item.id, shape);
              drawn();
            }

            for (const edge of diagram.edges) {
              const connector = figma.createConnector();
              created.push(connector);
              const start = (shapes.get(edge.from) as ShapeWithTextNode).id;
              const end = (shapes.get(edge.to) as ShapeWithTextNode).id;
              attachConnector(connector, start, end);
              await styleConnector(connector, edge, loadFont);
              drawn();
            }

            for (const segment of diagram.segments) {
              const connector = figma.createConnector();
              created.push(connector);
              connector.connectorLineType = "STRAIGHT";
              connector.connectorStart = {
                position: { x: origin.x + segment.start.x, y: origin.y + segment.start.y },
              };
              connector.connectorEnd = {
                position: { x: origin.x + segment.end.x, y: origin.y + segment.end.y },
              };
              await styleConnector(connector, segment, loadFont);
              drawn();
            }
          });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Drawing the diagram failed, and nothing was left on the board: ${reason}`
          );
        }

        figma.currentPage.selection = created;
        figma.viewport.scrollAndZoomIntoView(created);
        postPanelEvent("diagram-drawn", request.requestId, created);
        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            kind: diagram.kind,
            createdNodeIds: created.map((node) => node.id),
            nodeCount: diagram.nodes.length,
            connectorCount: diagram.edges.length + diagram.segments.length,
            origin,
          },
        };
      }
      case "list_fonts":
        // A read, so absent from CAPABILITIES: it works in every editor.
        return {
          type: request.type,
          requestId: request.requestId,
          data: await listFonts(fontCatalogue, {
            family: typeof request.params?.family === "string" ? request.params.family : undefined,
            refresh: request.params?.refresh === true,
          }),
        };
      case "find_free_space": {
        // A read, so absent from CAPABILITIES: it works in every editor, Dev Mode included.
        const params = request.params ?? {};
        const width = numberParam(params.width);
        const height = numberParam(params.height);
        if (width === undefined || height === undefined) {
          throw new Error("find_free_space needs width and height.");
        }
        const strOf = (value: unknown) => (typeof value === "string" ? value : undefined);
        return {
          type: request.type,
          requestId: request.requestId,
          data: await findFreeSpaceInFile(
            {
              pageId: strOf(params.pageId),
              sectionId: strOf(params.sectionId),
              nearNodeId: strOf(params.nearNodeId),
              prefer:
                params.prefer === "below" || params.prefer === "right" ? params.prefer : undefined,
              gap: numberParam(params.gap),
              width,
              height,
            },
            figma as unknown as FreeSpaceApi
          ),
        };
      }
      case "check_layout": {
        // A read, so absent from CAPABILITIES: it works in every editor.
        const nodeId = request.nodeIds?.[0];
        let roots: (SceneNode | PageNode)[];
        if (nodeId) {
          const found = await figma.getNodeByIdAsync(nodeId);
          if (!found || found.type === "DOCUMENT") {
            throw new Error(
              `Node not found: ${nodeId}. Check the id with get_selection or get_metadata.`
            );
          }
          roots = [found as SceneNode | PageNode];
        } else {
          roots = figma.currentPage.selection.length
            ? [...figma.currentPage.selection]
            : [figma.currentPage];
        }
        for (const root of roots) await loadOwningPage(root as unknown as PageLinked);
        const deep = request.params?.deep === true;
        const colours = deep
          ? await loadColourSources({
              variables: (figma as { variables?: ColourSourceEnv["variables"] }).variables,
              getLocalPaintStylesAsync: (
                figma as { getLocalPaintStylesAsync?: () => Promise<PaintStyle[]> }
              ).getLocalPaintStylesAsync?.bind(figma),
            })
          : undefined;
        return {
          type: request.type,
          requestId: request.requestId,
          data: await runLayoutCheck(roots as unknown as SourceNode[], {
            deep,
            maxFindings: numberParam(request.params?.maxFindings),
            fonts: fontCatalogue,
            variables: colours?.variables,
            paintStyles: colours?.paintStyles,
            notes: colours?.notes,
            // No tick: the walk is bounded and short, and in a background tab every pause waits
            // on a throttled timer (about 30 s), so pausing for progress only slows it.
          }),
        };
      }
      case "cancel_job": {
        // Not an editing request (no CAPABILITIES entry), so it opens no undo step and never
        // waits behind the job it stops: each request runs on its own. A job still waiting in
        // the edit queue is simply removed; it never starts.
        const jobId = request.params?.jobId;
        const removed =
          typeof jobId === "string" && editQueue.remove(jobId)
            ? {
                jobId,
                outcome: "cancelled" as const,
                message: "Removed from the queue before it started. Nothing was changed.",
              }
            : undefined;
        const answer = removed ?? cancelJob(pluginJobs, jobId);
        // A running script that ignores the cancel (stuck before its next figma call) must not
        // hold the file's queue: 10 s on, the next editing call starts anyway.
        if (!removed && answer.outcome === "cancelled") {
          const id = answer.jobId;
          // The script may compile into the unguarded form after the cancel: check at release.
          editQueue.cancelRequested(id, () => !pluginJobs.unguarded(id));
        }
        return {
          type: request.type,
          requestId: request.requestId,
          data: answer,
        };
      }
      case "whoami":
        // A read, so absent from CAPABILITIES: it works in every editor.
        return {
          type: request.type,
          requestId: request.requestId,
          data: withLimits(
            await whoami(() => figma.currentUser),
            await (async () => {
              await planLimits.load();
              return planLimits.get();
            })()
          ),
        };
      case "get_libraries": {
        const collectionKey = request.params?.collectionKey;
        return {
          type: request.type,
          requestId: request.requestId,
          data: await getLibraries(
            () => figma.teamLibrary,
            typeof collectionKey === "string" ? collectionKey : undefined
          ),
        };
      }
      case "import_library_asset":
        return {
          type: request.type,
          requestId: request.requestId,
          data: await importLibraryAsset(
            {
              component: (key) => figma.importComponentByKeyAsync(key),
              componentSet: (key) => figma.importComponentSetByKeyAsync(key),
              style: (key) => figma.importStyleByKeyAsync(key),
              variable: (key) => figma.variables.importVariableByKeyAsync(key),
            },
            request.params?.kind,
            request.params?.key
          ),
        };
      case "search_design_system": {
        const allPages = request.params?.allPages === true;
        const progress = toolProgress(request);
        // Loading every page can take minutes on a large file: say it has begun.
        if (allPages) progress(0, undefined, "loading every page");
        const nodes = await findSearchableNodes(figma as unknown as SearchRoots, allPages);
        return {
          type: request.type,
          requestId: request.requestId,
          data: await searchDesignSystem(
            request.params?.query,
            {
              nodes,
              allPages,
              readTeamLibrary: () => figma.teamLibrary,
              onProgress: (done, total) => progress(done, total, "instances resolved"),
            },
            request.params?.limit
          ),
        };
      }
      default:
        throw new UnknownRequestType(request.type);
    }
  } catch (error) {
    // Every Figma error, a run_script failure included, is thrown into this catch. Learn from it
    // before the hint, so the hint can name the remembered limit.
    const message = error instanceof Error ? error.message : String(error);
    await planLimits.load();
    planLimits.learn(message);
    return {
      type: request.type,
      requestId: request.requestId,
      error: withHint(message, planLimits.get()),
      // The relay trusts this code, not the message, to tell this plugin's own refusal of a
      // request type (it is older than the relay) from a tool error that uses the same words.
      code:
        error instanceof UnknownRequestType
          ? "unknown-request-type"
          : error instanceof NotStartedError
            ? NOT_STARTED_CODE
            : error instanceof CancelledError
              ? "cancelled"
              : (errorCode(error) ?? "tool-error"),
    };
  }
};

/**
 * Set only in a dev slot's build (mainDefine, dev-slot.ts). Its panel has an extra Theme row, and
 * only it reads, posts or stores a theme override.
 */
const DEV_BUILD = Boolean(import.meta.env.VITE_FIGMA_DESIGN_RELAY_SLOT);
const UI_EXPANDED_HEIGHT = uiExpandedHeight(DEV_BUILD);
const UI_COLLAPSED_KEY = "ui-collapsed";

let uiCollapsed = false;

const applyUiSize = () => {
  figma.ui.resize(UI_WIDTH, uiCollapsed ? UI_COLLAPSED_HEIGHT : UI_EXPANDED_HEIGHT);
};

const postUiCollapseState = () => {
  figma.ui.postMessage({ type: "ui-collapse-state", payload: { collapsed: uiCollapsed } });
};

/** A dev build's theme override (theme-override.ts); always null in a stable build. */
let themeOverride: ThemeOverride = null;
/** Stores the panel's clicks one at a time, in click order. */
const saveThemeOverride = createThemeOverrideSaver(DEV_BUILD, (key, value) =>
  figma.clientStorage.setAsync(key, value)
);

const postUiThemeOverride = () => {
  if (!DEV_BUILD) return;
  figma.ui.postMessage({ type: "ui-theme-override", payload: { override: themeOverride } });
};

// Start hidden so the window never flashes at full height before the stored
// collapsed state is restored. The iframe still loads and runs while hidden. themeColors puts
// figma-light or figma-dark on the iframe's <html>, which the panel's CSS follows.
figma.showUI(__html__, {
  width: UI_WIDTH,
  height: UI_EXPANDED_HEIGHT,
  visible: false,
  themeColors: true,
});

// Each read falls back on its own, so a failed one never keeps the window hidden.
Promise.all([
  figma.clientStorage
    .getAsync(UI_COLLAPSED_KEY)
    .then((stored) => {
      uiCollapsed = stored === true;
    })
    .catch(() => {
      uiCollapsed = false;
    }),
  loadThemeOverride(DEV_BUILD, (key) => figma.clientStorage.getAsync(key)).then((stored) => {
    themeOverride = stored;
  }),
]).then(() => {
  applyUiSize();
  postUiCollapseState();
  postUiThemeOverride();
  figma.ui.show();
});
sendStatus();

figma.on("selectionchange", () => {
  sendStatus();
});

/**
 * The panel's Show in canvas (zoom only) and Select it (select, then zoom). Goes to the nodes'
 * page first; nodes deleted since are skipped.
 */
const showNodes = async (nodeIds: unknown, select: boolean) => {
  const ids = Array.isArray(nodeIds) ? nodeIds.filter((id) => typeof id === "string") : [];
  const found = await Promise.all(ids.map((id) => figma.getNodeByIdAsync(id).catch(() => null)));
  const nodes = found.filter(
    (node): node is SceneNode => node !== null && node.type !== "DOCUMENT" && node.type !== "PAGE"
  );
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

figma.ui.onmessage = async (message) => {
  if (message.type === "ui-ready") {
    sendStatus();
    return;
  }

  if (message.type === "relay-rekey") {
    // The relay found another live copy of this file under our key: take a session key.
    fileIdentity.rekey();
    sendStatus();
    return;
  }

  if (message.type === "relay-socket-gone") {
    // Every call the panel passed on before this came on that socket. The relay has already told
    // their callers "Plugin disconnected", so an edit still in line would double a retry.
    editQueue.dropOrphans();
    return;
  }

  if (message.type === "request-ui-state") {
    postUiCollapseState();
    postUiThemeOverride();
    sendStatus();
    return;
  }

  if (message.type === "set-theme-override") {
    themeOverride = saveThemeOverride(message.override);
    return;
  }

  if (message.type === "set-ui-collapsed") {
    uiCollapsed = message.collapsed === true;
    applyUiSize();
    figma.clientStorage.setAsync(UI_COLLAPSED_KEY, uiCollapsed).catch(() => {
      // Persisting the preference is best-effort; the window is already resized.
    });
    return;
  }

  if (message.type === "show-nodes") {
    await showNodes(message.nodeIds, message.select === true);
    return;
  }

  if (message.type === "server-request") {
    const request = message.payload as ServerRequest;
    // Read first: the relay's deadline can already be near if Figma was busy when it arrived.
    const deadlineAt = dispatchDeadline(request, Date.now());
    const token = TRACKED_TOOLS.has(request.type)
      ? pluginJobs.start(request.requestId, request.type)
      : undefined;
    if (token) sendStatus();
    // Neither starts past its deadline, whether it waited in line or arrived late. An
    // untracked call's is when the relay stops waiting. A tracked job outlives that on a
    // relay with jobs, so its own is that relay's 60-minute cap (startBy). An older relay
    // sends no startBy and times the call out like any other, so it gets the same deadline
    // as an untracked call; the plugin still keeps it as a job (cancel, progress).
    const callDeadline =
      token && typeof request.startBy === "number" && Number.isFinite(request.startBy)
        ? request.startBy
        : deadlineAt;
    // Checked again after the queue, once the call is prepared (snapshot, fonts).
    const startBefore = { at: startDeadline(callDeadline) };
    startDeadlines.set(request.requestId, startBefore);
    const relayJob = token !== undefined && relayKeepsJob(request);
    let response: PluginResponse;
    try {
      response = await editQueue.run(
        request.requestId,
        request.type,
        () =>
          whileEditing(request, () =>
            withUndoStep(
              request.type,
              figma.editorType as EditorType,
              () => withChangeRecord(request, () => handleRequest(request, token)),
              // A released job's late end must not close the next job's undo step.
              safeCommit(figma.editorType, () => {
                if (!releasedJobs.isReleased(request.requestId)) figma.commitUndo();
              }),
              undefined,
              request.params
            )
          ),
        {
          params: request.params,
          deadlineAt: callDeadline,
          ...(token ? { tracked: true, relayJob } : {}),
        }
      );
    } catch (err) {
      // A task removed from the queue, or an error handleRequest did not answer itself.
      const message = err instanceof Error ? err.message : String(err);
      planLimits.learn(message);
      response = {
        type: request.type,
        requestId: request.requestId,
        error: message,
        // A call the queue refused to start says so in a code the relay trusts.
        ...(err instanceof NotStartedError ? { code: NOT_STARTED_CODE } : {}),
      };
    } finally {
      if (token) pluginJobs.finish(request.requestId, token);
      releasedJobs.forget(request.requestId);
      // A newer call under the same id has set its own.
      if (startDeadlines.get(request.requestId) === startBefore) {
        startDeadlines.delete(request.requestId);
      }
    }
    // Posted after the finish and before the response, so the panel's list never names a job
    // whose answer it already holds.
    if (token || request.type === "file_notes") sendStatus();
    // The panel's own tag for the request: it sends the answer only on the socket that brought
    // the request (a reused requestId from a restarted leader must not get it).
    // With it, whether the relay marked it tracked: a tracked answer goes on any socket.
    const seq = {
      ...(request.panelSeq === undefined ? {} : { panelSeq: request.panelSeq }),
      ...(request.panelTracked === true ? { panelTracked: true } : {}),
    };
    try {
      figma.ui.postMessage({ ...response, ...seq });
    } catch (err) {
      figma.ui.postMessage({
        type: response.type,
        requestId: response.requestId,
        ...seq,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
};
