/**
 * The identity and team-library tools. Figma's surfaces come in as parameters, and the gated ones
 * as getters, because reading the property is itself what throws without the permission.
 */
import { describeApiError, withPermissionContext } from "./permissions";
import { rankResults, type SearchCandidate, type SearchHit } from "./search";
import { compact, fail } from "./util";

/** The fields of Figma's `User` this module reads. */
export interface CurrentUserLike {
  id: string | null;
  name: string;
  photoUrl: string | null;
}

export interface WhoamiResult {
  user: CurrentUserLike | null;
  note?: string;
  /** Plan limits learned from Figma's refusals in this file; absent until one is learned. */
  limits?: { variableModesPerCollection?: number; learnedFrom: string; learnedAt?: string };
}

export const whoami = async (readUser: () => CurrentUserLike | null): Promise<WhoamiResult> => {
  const user = await withPermissionContext("currentUser", async () => readUser());
  if (user) return { user: { id: user.id, name: user.name, photoUrl: user.photoUrl } };
  return {
    user: null,
    note: `No current user is available. This happens when the plugin runs without the "currentuser" permission, or in a context where Figma does not expose one. Relaunch the plugin from this checkout's manifest and retry.`,
  };
};

/** The fields of Figma's `figma.teamLibrary` this module calls. */
export interface TeamLibraryLike {
  getAvailableLibraryVariableCollectionsAsync(): Promise<
    Array<{ key: string; name: string; libraryName: string }>
  >;
  getVariablesInLibraryCollectionAsync(
    collectionKey: string
  ): Promise<Array<{ key: string; name: string; resolvedType: string }>>;
}

export interface LibrariesResult {
  libraries?: Array<{ name: string; collections: Array<{ key: string; name: string }> }>;
  collectionKey?: string;
  variables?: Array<{ key: string; name: string; resolvedType: string }>;
  note: string;
}

/** Published libraries by their variable collections or, given a collection key, its variables. */
export const getLibraries = async (
  readTeamLibrary: () => TeamLibraryLike,
  collectionKey?: string
): Promise<LibrariesResult> => {
  if (collectionKey) {
    const variables = await withPermissionContext(
      "teamLibrary",
      () => readTeamLibrary().getVariablesInLibraryCollectionAsync(collectionKey),
      "Pass a collection key returned by get_libraries without a collectionKey, for this file — collection keys are not node ids or variable keys."
    );
    return {
      collectionKey,
      variables: variables.map(({ key, name, resolvedType }) => ({ key, name, resolvedType })),
      note: 'Pass a variable key to import_library_asset with kind "variable" to use it in this file.',
    };
  }

  const collections = await withPermissionContext("teamLibrary", () =>
    readTeamLibrary().getAvailableLibraryVariableCollectionsAsync()
  );
  const names = [...new Set(collections.map(({ libraryName }) => libraryName))];
  return {
    libraries: names.map((name) => ({
      name,
      collections: collections
        .filter(({ libraryName }) => libraryName === name)
        .map(({ key, name }) => ({ key, name })),
    })),
    note: "The Plugin API exposes published variable collections per library, not a full component catalogue. Libraries that publish no variables do not appear here. Pass a collection key back as collectionKey to list its variables; use search_design_system for components.",
  };
};

const IMPORTABLE_KINDS = ["component", "componentSet", "style", "variable"] as const;
export type ImportableKind = (typeof IMPORTABLE_KINDS)[number];

/** Figma's four import-by-key calls, one per kind. A variable has no type. */
export type LibraryImporters = Record<
  ImportableKind,
  (key: string) => Promise<{ id: string; name: string; type?: string }>
>;

/** Imports a published asset by key; its id is what a later call can place or bind. */
export const importLibraryAsset = async (
  importers: LibraryImporters,
  kind: unknown,
  key: unknown
) => {
  const known = IMPORTABLE_KINDS.find((candidate) => candidate === kind);
  if (!known) {
    return fail(`Unknown kind "${String(kind)}". Use one of: ${IMPORTABLE_KINDS.join(", ")}.`);
  }
  if (typeof key !== "string" || key === "") {
    return fail("import_library_asset requires a non-empty `key` string parameter.");
  }
  const { id, name, type } = await withPermissionContext(
    "teamLibrary",
    () => importers[known](key),
    `The key must belong to a ${known} published in a library that is enabled for this file (Assets → Libraries). A component that only exists locally in this file is not importable — use its node id directly instead.`
  );
  return compact({ kind: known, id, name, type });
};

/** The fields of a COMPONENT, COMPONENT_SET or INSTANCE node the search reads. */
export interface SearchableNode {
  id: string;
  name: string;
  type: string;
  key?: string;
  remote?: boolean;
  parent?: SearchableNode | null;
  getMainComponentAsync?: () => Promise<SearchableNode | null>;
}

export interface SearchSources {
  nodes: readonly SearchableNode[];
  /** True when `nodes` came from every page rather than the current one. */
  allPages?: boolean;
  readTeamLibrary: () => TeamLibraryLike;
  /** Hears how many instances have been resolved, after each batch. */
  onProgress?: (done: number, total: number) => void;
}

export interface SearchResult {
  results: SearchHit[];
  searched: string[];
  note: string;
  /** How many hits matched, present only when `results` was cut to the limit. */
  total?: number;
  /** Why published variable collections were not searched. */
  libraryError?: string;
  /** Why instances were skipped. */
  instanceError?: string;
}

type SearchRoot = {
  findAllWithCriteria: (criteria: { types: string[] }) => readonly unknown[];
};

/**
 * The nodes `search_design_system` ranks. Loading every page is slow on a large file, so that
 * happens only when the caller asks for it.
 * @param roots - `figma`, or a stub of it.
 */
export const findSearchableNodes = async (
  roots: { currentPage: SearchRoot; root: SearchRoot; loadAllPagesAsync: () => Promise<void> },
  allPages: boolean
): Promise<SearchableNode[]> => {
  if (allPages) await roots.loadAllPagesAsync();
  const types = ["COMPONENT", "COMPONENT_SET", "INSTANCE"];
  const root = allPages ? roots.root : roots.currentPage;
  return root.findAllWithCriteria({ types }) as SearchableNode[];
};

export const DEFAULT_SEARCH_LIMIT = 50;
const MAIN_COMPONENT_BATCH = 64;

/** A variant's own name is its property string; its set is what gets searched for and imported. */
const toCandidate = (node: SearchableNode): SearchCandidate[] => {
  const inSet = node.type === "COMPONENT" && node.parent?.type === "COMPONENT_SET";
  const { id, name, type, key, remote } = inSet ? node.parent! : node;
  if (type !== "COMPONENT" && type !== "COMPONENT_SET") return [];
  const kind = type === "COMPONENT_SET" ? "componentSet" : "component";
  return [compact({ id, name, kind, key: key || undefined, remote: remote || undefined })];
};

/**
 * Searches what the plugin can reach: the given components, the main components of the given
 * instances (which is how library components are found), and published variable collections.
 */
export const searchDesignSystem = async (
  query: unknown,
  sources: SearchSources,
  limit?: unknown
): Promise<SearchResult> => {
  if (typeof query !== "string" || query.trim() === "") {
    return fail("search_design_system requires a non-empty `query` string parameter.");
  }
  const byId = new Map<string, SearchCandidate>();
  const add = (candidates: SearchCandidate[]) => {
    for (const candidate of candidates) {
      if (!byId.has(candidate.id)) byId.set(candidate.id, candidate);
    }
  };
  const resolves = (node: SearchableNode) =>
    node.type === "INSTANCE" && node.getMainComponentAsync !== undefined;
  const instances = sources.nodes.filter(resolves);
  add(sources.nodes.filter((node) => !resolves(node)).flatMap(toCandidate));

  // A batch at a time: a large page holds thousands, too many main components to load at once.
  let instanceError: string | undefined;
  for (let start = 0; start < instances.length; start += MAIN_COMPONENT_BATCH) {
    const batch = instances.slice(start, start + MAIN_COMPONENT_BATCH);
    const mains = await Promise.all(
      batch.map((node) => node.getMainComponentAsync!().catch(() => null))
    );
    add(mains.flatMap((main) => (main ? toCandidate(main) : [])));
    sources.onProgress?.(start + batch.length, instances.length);
    // A whole batch failing is a sandbox that cannot load main components, where each lookup takes
    // seconds and throws. The rest would only fail the same way, slowly.
    if (batch.length === MAIN_COMPONENT_BATCH && mains.every((main) => main === null)) {
      instanceError = `The main components of ${MAIN_COMPONENT_BATCH} instances in a row could not be read, so the remaining ${instances.length - start - batch.length} instances were skipped. If the plugin was hot-reloaded after a rebuild, close it and run it again from Figma's Development menu, then retry.`;
      break;
    }
  }

  const searched = [
    `components and component instances on ${sources.allPages ? "every page" : "the current page"}`,
  ];
  let libraryError: string | undefined;
  try {
    const library = sources.readTeamLibrary();
    for (const {
      key,
      name,
      libraryName,
    } of await library.getAvailableLibraryVariableCollectionsAsync()) {
      add([{ id: key, key, name, kind: "variableCollection", libraryName }]);
    }
    searched.push("published variable collections");
  } catch (error) {
    // Library reach is optional: local results are still worth returning.
    libraryError = describeApiError(error, "teamLibrary") || undefined;
  }

  const hits = rankResults(query, [...byId.values()]);
  const cap = typeof limit === "number" && limit >= 1 ? Math.floor(limit) : DEFAULT_SEARCH_LIMIT;
  const cut = hits.length > cap;
  const notes = [
    "This search covers only what is listed under `searched`. The Figma Plugin API cannot full-text search an organisation's published component libraries, so an empty result does not mean the component does not exist — ask the user to open the library file with the plugin and search again there.",
    !sources.allPages &&
      "Only the current page was searched; pass allPages: true to search every page of this file (slower on a large file).",
    cut &&
      `Only the ${cap} strongest of ${hits.length} hits are returned; narrow the query or raise limit to see more.`,
  ];
  return compact({
    results: hits.slice(0, cap),
    searched,
    note: notes.filter(Boolean).join(" "),
    total: cut ? hits.length : undefined,
    libraryError,
    instanceError,
  });
};
