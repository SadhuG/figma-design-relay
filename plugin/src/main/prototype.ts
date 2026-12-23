/**
 * Read-only inspection of prototype interactions. Reactions come back as Figma's own `Reaction`
 * data, with the destinations, variables and modes they reference by id resolved to names, and
 * destinations to their screen and page. A lookup that returns null or throws marks only the
 * reference it was resolving; the rest of the scan stands.
 */
import { fail, messageOf, pageOf, pick } from "./util";

const DEFAULT_MAX_NODES = 5000;
const DEFAULT_MAX_SCREENS = 25;

/** `figma`, or the part of it a scan or trace needs. */
export type PrototypeHost = Pick<PluginAPI, "getNodeByIdAsync" | "fileKey"> & {
  root: Pick<DocumentNode, "name">;
  variables: Pick<VariablesAPI, "getVariableByIdAsync" | "getVariableCollectionByIdAsync">;
};

export type ScanOptions = { maxNodes?: number; includeEmpty?: boolean };
export type TraceOptions = { maxScreens?: number; maxNodesPerScreen?: number };

type NodeRef = Pick<BaseNode, "id" | "name" | "type">;

/** An action, its nested blocks and its destination, as they go out. */
type Raw = Record<string, any>;

const toRef = ({ id, name, type }: BaseNode): NodeRef => ({ id, name, type });
const refOrNull = (node?: BaseNode | null): NodeRef | null => (node ? toRef(node) : null);

/** `node` and its ancestors below the nearest page or section, outermost (the screen) first. */
function screenChain(node: BaseNode): BaseNode[] {
  const chain: BaseNode[] = [];
  for (let current: BaseNode | null = node; current; current = current.parent) {
    if (["DOCUMENT", "PAGE", "SECTION"].includes(current.type)) break;
    chain.unshift(current);
  }
  return chain;
}

const EDGE_KINDS: Record<string, string> = {
  BACK: "back",
  CLOSE: "close",
  URL: "url",
  SET_VARIABLE: "variable",
  SET_VARIABLE_MODE: "variable",
  UPDATE_MEDIA_RUNTIME: "media",
};

/** An action's kind; scroll-to and variant changes are not screen navigation. */
const edgeKind = ({ type, navigation }: Raw): string => {
  if (type !== "NODE") return EDGE_KINDS[type] ?? "unsupported";
  return ["NAVIGATE", "SWAP", "OVERLAY"].includes(navigation) ? "screen" : "in-screen";
};

/**
 * Every non-conditional action, descending into CONDITIONAL blocks: where it sits (such as
 * `reactions[0].actions[1].conditionalBlocks[0].actions[0]`), and the branch conditions around
 * it, outermost first. A null condition is the else branch.
 */
const flattenActions = (
  actions: Raw[],
  path: string,
  conditions: unknown[] = []
): { action: Raw; actionPath: string; conditions: unknown[] }[] =>
  actions.flatMap((action, i) => {
    const actionPath = `${path}.actions[${i}]`;
    if (action.type !== "CONDITIONAL") return [{ action, actionPath, conditions }];
    return (action.conditionalBlocks as Raw[]).flatMap((block, b) =>
      flattenActions(block.actions, `${actionPath}.conditionalBlocks[${b}]`, [
        ...conditions,
        block.condition,
      ])
    );
  });

/** Runs each lookup once per id, turning a failure into an outcome. */
function memoize<T>(load: (id: string) => Promise<T | null>) {
  const cache = new Map<string, Promise<{ value: T | null; error?: string }>>();
  const run = async (id: string) => {
    try {
      return { value: (await load(id)) ?? null };
    } catch (error) {
      return { value: null, error: messageOf(error) };
    }
  };
  return (id: string) => {
    const result = cache.get(id) ?? run(id);
    cache.set(id, result);
    return result;
  };
}

/** Scans and traces for one request, resolving each id once however many reactions name it. */
function createReader(host: PrototypeHost) {
  const getNode = memoize((id) => host.getNodeByIdAsync(id));
  const getVariable = memoize((id) => host.variables.getVariableByIdAsync(id));
  const getCollection = memoize((id) => host.variables.getVariableCollectionByIdAsync(id));
  const pageLoads = new Map<string, Promise<void>>();

  const resolveDestination = async ({ destinationId: id, navigation }: Raw) => {
    if (!id) return null;
    const { value: node, error } = await getNode(id);
    // The lookup can throw, e.g. for a node the plugin cannot read.
    if (error !== undefined) return { status: "error", id, error };
    if (!node) return { status: "missing", id };
    const opensOverlay = navigation === "SWAP" || navigation === "OVERLAY";
    const overlay = ["overlayPositionType", "overlayBackground", "overlayBackgroundInteraction"];
    return {
      status: "resolved",
      ...toRef(node),
      screen: refOrNull(screenChain(node)[0]),
      page: refOrNull(pageOf(node)),
      ...(opensOverlay && overlay[0] in node ? { overlay: pick(node, ...overlay) } : {}),
    };
  };

  /** Names what an action references, without evaluating conditions or running anything. */
  const resolveAction = async (action: Action): Promise<Raw> => {
    switch (action.type) {
      case "NODE":
      case "UPDATE_MEDIA_RUNTIME":
        return { ...action, destination: await resolveDestination(action) };
      case "SET_VARIABLE": {
        const found = action.variableId ? (await getVariable(action.variableId)).value : null;
        return { ...action, variable: found && pick(found, "id", "name", "resolvedType") };
      }
      case "SET_VARIABLE_MODE": {
        const { variableCollectionId: id, variableModeId } = action;
        const collection = id ? (await getCollection(id)).value : null;
        const mode = collection?.modes.find(({ modeId }) => modeId === variableModeId);
        return {
          ...action,
          collectionName: collection?.name ?? null,
          modeName: mode?.name ?? null,
        };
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

  const describeNode = async (node: SceneNode & ReactionMixin) => {
    const chain = screenChain(node);
    return {
      ...toRef(node),
      /** Sublayers of an instance have ids of the form I<instance>;<child>. */
      instanceSublayer: node.id.startsWith("I"),
      /** Layer names from the screen down to this node. */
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
    const connections: Array<ReturnType<typeof describeNode>> = [];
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
      screens: [] as Raw[],
      edges: [] as Raw[],
      unresolved: [] as Raw[],
      truncated: false,
      /** Screens discovered but not expanded because `maxScreens` was reached. */
      pending: [] as NodeRef[],
    };
    const reached = new Set([startScreen.id]);
    const queue = [{ screen: startScreen, depth: 0, reachedVia: null as string | null }];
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
          const { destination, destinationId } = leaf.action;
          const edge: Raw = { fromScreen, source, ...leaf, kind: edgeKind(leaf.action) };
          const edgeIndex = result.edges.push(edge) - 1;
          if (edge.kind !== "screen") continue;
          const target =
            destination?.status === "resolved"
              ? (await getNode((destination.screen ?? destination).id)).value
              : null;
          // The destination's screen, or null when it cannot be resolved.
          edge.toScreen = refOrNull(target);
          if (!target) {
            result.unresolved.push({ edgeIndex, destinationId });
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
function describeFile(node: BaseNode, { fileKey, root }: PrototypeHost) {
  const page = pageOf(node);
  return {
    schemaVersion: 1,
    fileKey: fileKey ?? null,
    fileName: root.name,
    page: refOrNull(page),
    flowStartingPoints: page?.flowStartingPoints ?? [],
  };
}

/** Reactions on `root` and all its descendants, including instance sublayers. */
export async function scanPrototype(
  root: BaseNode,
  options: ScanOptions | undefined,
  host: PrototypeHost
) {
  if (root.type === "DOCUMENT") {
    fail(
      "The document root has no prototype of its own. Pass a page id (see get_metadata), a screen or a node id, or omit nodeId to scan the current page."
    );
  }
  return createReader(host).scan(root, options);
}

/** A bounded subtree scan together with its owning page and flow starting points. */
export const getPrototypeConnections = async (
  root: BaseNode,
  options: ScanOptions | undefined,
  host: PrototypeHost
) => ({ ...describeFile(root, host), ...(await scanPrototype(root, options, host)) });

/** Traces screen-to-screen navigation from the screen containing `start`. */
export async function tracePrototypeFlow(
  start: BaseNode,
  options: TraceOptions | undefined,
  host: PrototypeHost
) {
  const { type } = start;
  if (type === "PAGE" || type === "DOCUMENT" || type === "SECTION") {
    return fail(
      `trace_prototype_flow starts from a screen or a node inside one, not a ${type.toLowerCase()}. ${
        type === "SECTION"
          ? "Pass one of its screens (see get_metadata), or use get_prototype_connections to scan the whole section."
          : "Use get_prototype_connections to scan a whole page."
      }`
    );
  }
  const trace = await createReader(host).trace(start, options);
  return { ...describeFile(start, host), ...trace };
}
