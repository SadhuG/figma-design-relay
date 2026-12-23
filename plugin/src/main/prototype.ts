/**
 * Read-only inspection of prototype interactions. Reactions come back as Figma's own `Reaction`
 * data, with the destinations, variables and modes they reference by id resolved to names, and
 * destinations to their screen and page. A lookup that returns null or throws marks only the
 * reference it was resolving; the rest of the scan stands.
 */
import { fail, messageOf } from "./util";

const DEFAULT_MAX_NODES = 5000;
const DEFAULT_MAX_SCREENS = 25;

export type NodeRef = Pick<BaseNode, "id" | "name" | "type">;

/** The Figma lookups a scan or trace needs. */
export interface PrototypeContext {
  getNodeByIdAsync(id: string): Promise<BaseNode | null>;
  getVariableByIdAsync(id: string): Promise<Variable | null>;
  getVariableCollectionByIdAsync(id: string): Promise<VariableCollection | null>;
  fileName: string;
  /** The real file key; absent for the unsaved session files most plugins see. */
  fileKey?: string;
}

type Destination =
  | (NodeRef & {
      status: "resolved";
      screen: NodeRef | null;
      page: NodeRef | null;
      overlay?: Record<string, unknown>;
    })
  | { status: "missing"; id: string }
  /** The lookup threw, e.g. a node the plugin cannot read. */
  | { status: "error"; id: string; error: string };

/** One of Figma's actions, plus the names of whatever it references. */
type LeafAction = Exclude<Action, { type: "CONDITIONAL" }> & { destination?: Destination | null };

/** A null condition is the else branch. */
type Condition = VariableData | null;

type ResolvedAction =
  | LeafAction
  | {
      type: "CONDITIONAL";
      conditionalBlocks: Array<{ condition: Condition; actions: ResolvedAction[] }>;
    };

type NodeConnections = NodeRef & {
  /** True for sublayers of an instance (IDs of the form I<instance>;<child>). */
  instanceSublayer: boolean;
  /** Layer names from the screen down to this node. */
  path: string[];
  screen: NodeRef | null;
  reactions: Array<Pick<Reaction, "trigger"> & { actions: ResolvedAction[] }>;
};

export type ScanOptions = { maxNodes?: number; includeEmpty?: boolean };

type FlowEdge = {
  fromScreen: NodeRef;
  source: Omit<NodeConnections, "reactions" | "screen">;
  trigger: Reaction["trigger"];
  /** Where the action sits, e.g. `reactions[0].actions[1].conditionalBlocks[0].actions[0]`. */
  actionPath: string;
  /** Enclosing branch conditions, outermost first. */
  conditions: Condition[];
  action: LeafAction;
  kind: string;
  /** For screen navigations: the destination's screen, or null when it cannot be resolved. */
  toScreen?: NodeRef | null;
  /** True when `toScreen` was already reached earlier in the trace. */
  revisit?: boolean;
};

export type TraceOptions = { maxScreens?: number; maxNodesPerScreen?: number };

const toRef = ({ id, name, type }: BaseNode): NodeRef => ({ id, name, type });

/** `node` and its ancestors below the nearest page or section, outermost (the screen) first. */
function screenChain(node: BaseNode): BaseNode[] {
  const chain: BaseNode[] = [];
  for (let current: BaseNode | null = node; current; current = current.parent) {
    if (["DOCUMENT", "PAGE", "SECTION"].includes(current.type)) break;
    chain.unshift(current);
  }
  return chain;
}

/** The page a node is on: itself, when it is one. */
function pageOf(node: BaseNode): PageNode | null {
  let current: BaseNode | null = node;
  while (current && current.type !== "PAGE") current = current.parent;
  return current;
}

const refOrNull = (node?: BaseNode | null): NodeRef | null => (node ? toRef(node) : null);

/** A leaf action's kind; scroll-to and variant changes are not screen navigation. */
const edgeKind = (action: LeafAction): string => {
  if (action.type === "NODE") {
    return ["NAVIGATE", "SWAP", "OVERLAY"].includes(action.navigation) ? "screen" : "in-screen";
  }
  const kinds: Partial<Record<Action["type"], string>> = {
    BACK: "back",
    CLOSE: "close",
    URL: "url",
    SET_VARIABLE: "variable",
    SET_VARIABLE_MODE: "variable",
    UPDATE_MEDIA_RUNTIME: "media",
  };
  return kinds[action.type] ?? "unsupported";
};

/** Every non-conditional action, descending into CONDITIONAL blocks. */
const flattenActions = (
  actions: ResolvedAction[],
  path: string,
  conditions: Condition[] = []
): Pick<FlowEdge, "action" | "actionPath" | "conditions">[] =>
  actions.flatMap((action, i) => {
    const actionPath = `${path}.actions[${i}]`;
    if (action.type !== "CONDITIONAL") return [{ action, actionPath, conditions }];
    return action.conditionalBlocks.flatMap((block, b) =>
      flattenActions(block.actions, `${actionPath}.conditionalBlocks[${b}]`, [
        ...conditions,
        block.condition,
      ])
    );
  });

type Lookup<T> = { value: T | null; error?: string };

/** Runs each lookup once per id, turning a failure into an outcome. */
function memoize<T>(load: (id: string) => Promise<T | null>): (id: string) => Promise<Lookup<T>> {
  const cache = new Map<string, Promise<Lookup<T>>>();
  const run = async (id: string): Promise<Lookup<T>> => {
    try {
      return { value: (await load(id)) ?? null };
    } catch (error) {
      return { value: null, error: messageOf(error) };
    }
  };
  return (id) => {
    const result = cache.get(id) ?? run(id);
    cache.set(id, result);
    return result;
  };
}

/** Scans and traces for one request, resolving each id once however many reactions name it. */
function createReader(context: PrototypeContext) {
  const getNode = memoize((id) => context.getNodeByIdAsync(id));
  const getVariable = memoize((id) => context.getVariableByIdAsync(id));
  const getCollection = memoize((id) => context.getVariableCollectionByIdAsync(id));
  const pageLoads = new Map<string, Promise<void>>();

  const resolveDestination = async (
    id: string | null | undefined,
    navigation?: Navigation
  ): Promise<Destination | null> => {
    if (!id) return null;
    const { value: node, error } = await getNode(id);
    if (error !== undefined) return { status: "error", id, error };
    if (!node) return { status: "missing", id };
    const opensOverlay = navigation === "SWAP" || navigation === "OVERLAY";
    return {
      status: "resolved",
      ...toRef(node),
      screen: refOrNull(screenChain(node)[0]),
      page: refOrNull(pageOf(node)),
      ...(opensOverlay && "overlayPositionType" in node
        ? {
            overlay: {
              overlayPositionType: node.overlayPositionType,
              overlayBackground: node.overlayBackground,
              overlayBackgroundInteraction: node.overlayBackgroundInteraction,
            },
          }
        : {}),
    };
  };

  /** Names what an action references, without evaluating conditions or running anything. */
  const resolveAction = async (action: Action): Promise<ResolvedAction> => {
    switch (action.type) {
      case "NODE":
      case "UPDATE_MEDIA_RUNTIME": {
        const navigation = action.type === "NODE" ? action.navigation : undefined;
        const destination = await resolveDestination(action.destinationId, navigation);
        return { ...action, destination };
      }
      case "SET_VARIABLE": {
        const found = action.variableId ? (await getVariable(action.variableId)).value : null;
        const variable = found && {
          id: found.id,
          name: found.name,
          resolvedType: found.resolvedType,
        };
        return { ...action, variable } as LeafAction;
      }
      case "SET_VARIABLE_MODE": {
        const { variableCollectionId: id, variableModeId } = action;
        const collection = id ? (await getCollection(id)).value : null;
        const mode = collection?.modes.find(({ modeId }) => modeId === variableModeId);
        return {
          ...action,
          collectionName: collection?.name ?? null,
          modeName: mode?.name ?? null,
        } as LeafAction;
      }
      case "CONDITIONAL":
        return {
          type: "CONDITIONAL",
          conditionalBlocks: await Promise.all(
            action.conditionalBlocks.map(async ({ condition, actions }) => ({
              condition: condition ?? null,
              actions: await Promise.all(actions.map(resolveAction)),
            }))
          ),
        };
      default:
        // Action types newer than the typings pass through unchanged.
        return action;
    }
  };

  const describeNode = async (node: SceneNode & ReactionMixin): Promise<NodeConnections> => {
    const chain = screenChain(node);
    return {
      ...toRef(node),
      instanceSublayer: node.id.startsWith("I"),
      path: chain.map(({ name }) => name),
      screen: refOrNull(chain[0]),
      reactions: await Promise.all(
        node.reactions.map(async ({ trigger, action, actions }) => ({
          trigger,
          // `action` is the deprecated single-action form of `actions`.
          actions: await Promise.all((actions ?? (action ? [action] : [])).map(resolveAction)),
        }))
      ),
    };
  };

  /** Scans in layer order, stopping before the node budget is exceeded. */
  const scan = async (
    root: BaseNode,
    { maxNodes = DEFAULT_MAX_NODES, includeEmpty = false }: ScanOptions = {}
  ) => {
    // Under dynamic-page access a page's children are unreadable until it is loaded.
    const page = pageOf(root);
    if (page) {
      const loading = pageLoads.get(page.id) ?? page.loadAsync();
      pageLoads.set(page.id, loading);
      await loading;
    }
    const connections: Array<Promise<NodeConnections>> = [];
    // One cursor per open container: `children` copies the array on every read, so each is read
    // once, and siblings past the budget are never touched.
    const stack: Array<{ nodes: readonly BaseNode[]; next: number }> = [{ nodes: [root], next: 0 }];
    let nodesScanned = 0;
    while (stack.length > 0 && nodesScanned < maxNodes) {
      const cursor = stack[stack.length - 1];
      if (cursor.next >= cursor.nodes.length) {
        stack.pop();
        continue;
      }
      const node = cursor.nodes[cursor.next++];
      nodesScanned++;
      if ("reactions" in node && (includeEmpty || node.reactions.length > 0)) {
        connections.push(describeNode(node));
      }
      if ("children" in node) stack.push({ nodes: node.children, next: 0 });
    }
    return {
      root: toRef(root),
      nodesScanned,
      /** True when `maxNodes` was reached before the whole subtree was inspected. */
      truncated: stack.some(({ nodes, next }) => next < nodes.length),
      connections: await Promise.all(connections),
    };
  };

  /** Expands screens breadth-first within both budgets; every conditional branch is followed. */
  const trace = async (
    start: SceneNode,
    { maxScreens = DEFAULT_MAX_SCREENS, maxNodesPerScreen = DEFAULT_MAX_NODES }: TraceOptions = {}
  ) => {
    const startScreen = screenChain(start)[0] ?? start;
    const result = {
      start: toRef(startScreen),
      /** Screens in the order first reached. */
      screens: [] as Array<NodeRef & { depth: number; reachedVia: string | null }>,
      edges: [] as FlowEdge[],
      unresolved: [] as Array<{ edgeIndex: number; destinationId: string | null }>,
      truncated: false,
      /** Screens discovered but not expanded because `maxScreens` was reached. */
      pending: [] as NodeRef[],
    };
    const reached = new Set([startScreen.id]);
    const queue = [
      { screen: startScreen as BaseNode, depth: 0, reachedVia: null as string | null },
    ];
    // The queue grows while it is walked.
    for (const [index, { screen, depth, reachedVia }] of queue.entries()) {
      if (index >= maxScreens) {
        result.truncated = true;
        result.pending = queue.slice(index).map((waiting) => toRef(waiting.screen));
        break;
      }
      const fromScreen = toRef(screen);
      result.screens.push({ ...fromScreen, depth, reachedVia });
      const { truncated, connections } = await scan(screen, { maxNodes: maxNodesPerScreen });
      result.truncated ||= truncated;

      for (const { reactions, screen: _screen, ...source } of connections) {
        const found = reactions.flatMap(({ trigger, actions }, r) =>
          flattenActions(actions, `reactions[${r}]`).map((leaf) => ({ trigger, ...leaf }))
        );
        for (const leaf of found) {
          const { action } = leaf;
          const edge: FlowEdge = { fromScreen, source, ...leaf, kind: edgeKind(action) };
          const edgeIndex = result.edges.push(edge) - 1;
          if (edge.kind !== "screen" || action.type !== "NODE") continue;

          const { destination } = action;
          const target =
            destination?.status === "resolved"
              ? (await getNode((destination.screen ?? destination).id)).value
              : null;
          edge.toScreen = refOrNull(target);
          if (!target) {
            result.unresolved.push({ edgeIndex, destinationId: action.destinationId });
            continue;
          }
          edge.revisit = reached.has(target.id);
          if (edge.revisit) continue;
          reached.add(target.id);
          queue.push({ screen: target, depth: depth + 1, reachedVia: source.id });
        }
      }
    }
    return result;
  };

  return { scan, trace };
}

/** The file and page details every prototype result starts with. */
function describeFile(node: BaseNode, { fileKey, fileName }: PrototypeContext) {
  const page = pageOf(node);
  return {
    schemaVersion: 1,
    fileKey: fileKey ?? null,
    fileName,
    page: refOrNull(page),
    flowStartingPoints: page?.flowStartingPoints ?? [],
  };
}

/** Reactions on `root` and all its descendants, including instance sublayers. */
export async function scanPrototype(
  root: BaseNode,
  options: ScanOptions | undefined,
  context: PrototypeContext
) {
  if (root.type === "DOCUMENT") {
    fail(
      "The document root has no prototype of its own. Pass a page id (see get_metadata), a screen or a node id, or omit nodeId to scan the current page."
    );
  }
  return createReader(context).scan(root, options);
}

/** A bounded subtree scan together with its owning page and flow starting points. */
export async function getPrototypeConnections(
  root: BaseNode,
  options: ScanOptions | undefined,
  context: PrototypeContext
) {
  const scan = await scanPrototype(root, options, context);
  return { ...describeFile(root, context), ...scan };
}

/** Traces screen-to-screen navigation from the screen containing `start`. */
export async function tracePrototypeFlow(
  start: SceneNode,
  options: TraceOptions | undefined,
  context: PrototypeContext
) {
  const { type } = start as BaseNode;
  if (type === "PAGE" || type === "DOCUMENT" || type === "SECTION") {
    fail(
      `trace_prototype_flow starts from a screen or a node inside one, not a ${type.toLowerCase()}. ${
        type === "SECTION"
          ? "Pass one of its screens (see get_metadata), or use get_prototype_connections to scan the whole section."
          : "Use get_prototype_connections to scan a whole page."
      }`
    );
  }
  const trace = await createReader(context).trace(start, options);
  return { ...describeFile(start, context), ...trace };
}
