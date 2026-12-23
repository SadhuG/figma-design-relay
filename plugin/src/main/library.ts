/**
 * The identity and team-library tools. The permission-gated surfaces come in as getters, because
 * reading the property is itself what throws without the permission.
 */
import { compact, fail, messageOf, nameAndMessage, pick } from "./util";

const MANIFEST_PERMISSION = { teamLibrary: "teamlibrary", currentUser: "currentuser" };

/** The permission-gated API surfaces this plugin touches. */
type GatedApi = keyof typeof MANIFEST_PERMISSION;

/** Whether Figma refused a call for a manifest permission, for the account's plan, or for neither. */
export const classifyApiError = (error: unknown): "permission" | "plan" | null => {
  const text = messageOf(error);
  // Figma's refusal names the manifest and the permission. Requiring that keeps out "you do not
  // have permission to access this library", a sharing problem the manifest cannot fix.
  if (/permission/i.test(text) && /manifest|currentuser|teamlibrary/i.test(text)) {
    return "permission";
  }
  return /\b(organization|enterprise|plans?)\b/i.test(text) ? "plan" : null;
};

/**
 * A thrown value as a message an agent can act on: a raw "Missing permission" gets the same call
 * retried; naming the permission, the plan and the next step stops that. An unrelated error keeps
 * its own words, with `nextStep` appended.
 */
export const describeApiError = (error: unknown, api: GatedApi, nextStep?: string): string => {
  const permission = MANIFEST_PERMISSION[api];
  switch (classifyApiError(error)) {
    case "permission":
      return `Figma refused the ${api} call because the plugin does not have the "${permission}" permission. Add it to the "permissions" array in plugin/manifest.json, rebuild the plugin, and relaunch it from Figma's Development menu.`;
    case "plan":
      return `Figma refused the ${api} call because it is not available on this account's plan (Figma said: "${messageOf(error)}"). Team library APIs need the "${permission}" permission and a Figma plan that includes team libraries. Every other relay tool still works; open the library file itself with the plugin to read its contents.`;
  }
  const text =
    error instanceof Error && error.name !== "Error" ? nameAndMessage(error) : messageOf(error);
  return nextStep ? `${text.replace(/[.\s]+$/, "")}. ${nextStep}` : text;
};

/** Runs a permission-gated call and rethrows with an actionable message. */
const gated = async <T>(
  api: GatedApi,
  call: () => T | Promise<T>,
  nextStep?: string
): Promise<T> => {
  try {
    return await call();
  } catch (error) {
    return fail(describeApiError(error, api, nextStep));
  }
};

export const whoami = async (readUser: () => User | null) => {
  const user = await gated("currentUser", readUser);
  if (user) return { user: pick(user, "id", "name", "photoUrl") };
  return {
    user: null,
    note: `No current user is available. This happens when the plugin runs without the "currentuser" permission, or in a context where Figma does not expose one. Relaunch the plugin from this checkout's manifest and retry.`,
  };
};

/** Published libraries by their variable collections or, given a collection key, its variables. */
export const getLibraries = async (
  readTeamLibrary: () => TeamLibraryAPI,
  collectionKey?: string
): Promise<object> => {
  if (collectionKey) {
    const variables = await gated(
      "teamLibrary",
      () => readTeamLibrary().getVariablesInLibraryCollectionAsync(collectionKey),
      "Pass a collection key returned by get_libraries without a collectionKey, for this file — collection keys are not node ids or variable keys."
    );
    return {
      collectionKey,
      variables: variables.map((variable) => pick(variable, "key", "name", "resolvedType")),
      note: 'Pass a variable key to import_library_asset with kind "variable" to use it in this file.',
    };
  }

  const collections = await gated("teamLibrary", () =>
    readTeamLibrary().getAvailableLibraryVariableCollectionsAsync()
  );
  const names = [...new Set(collections.map(({ libraryName }) => libraryName))];
  return {
    libraries: names.map((name) => ({
      name,
      collections: collections
        .filter(({ libraryName }) => libraryName === name)
        .map((collection) => pick(collection, "key", "name")),
    })),
    note: "The Plugin API exposes published variable collections per library, not a full component catalogue. Libraries that publish no variables do not appear here. Pass a collection key back as collectionKey to list its variables; use search_design_system for components.",
  };
};

/** Imports a published asset by key; its id is what a later call can place or bind. */
export const importLibraryAsset = async (host: PluginAPI, kind: unknown, key: unknown) => {
  const importers: Record<string, (key: string) => Promise<BaseNode | BaseStyle | Variable>> = {
    component: (k) => host.importComponentByKeyAsync(k),
    componentSet: (k) => host.importComponentSetByKeyAsync(k),
    style: (k) => host.importStyleByKeyAsync(k),
    variable: (k) => host.variables.importVariableByKeyAsync(k),
  };
  const known = Object.keys(importers).find((candidate) => candidate === kind);
  if (!known) {
    const kinds = Object.keys(importers).join(", ");
    return fail(`Unknown kind "${String(kind)}". Use one of: ${kinds}.`);
  }
  if (typeof key !== "string" || key === "") {
    return fail("import_library_asset requires a non-empty `key` string parameter.");
  }
  const asset = await gated(
    "teamLibrary",
    () => importers[known](key),
    `The key must belong to a ${known} published in a library that is enabled for this file (Assets → Libraries). A component that only exists locally in this file is not importable — use its node id directly instead.`
  );
  // A variable has no type.
  return compact({ kind: known, ...pick(asset, "id", "name", "type") });
};

interface Candidate {
  id: string;
  name: string;
  kind: "component" | "componentSet" | "variableCollection";
  /** The published key, which is what `import_library_asset` takes. */
  key?: string;
  /** True when the component comes from a library rather than this file. */
  remote?: boolean;
  libraryName?: string;
}

// Whitespace and ASCII punctuation, so a query in any script still has something to match. The
// sandbox is not promised to support Unicode property escapes such as `\p{L}`.
const SEPARATORS = /[\s!-/:-@[-`{-~]+/g;

const normalise = (value: string): string =>
  value.normalize("NFC").toLowerCase().replace(SEPARATORS, "");

const parts = (name: string, separator: string | RegExp): string[] =>
  name.split(separator).map(normalise).filter(Boolean);

/** 1 for the whole name or one `/` segment, then a whole word, a prefix, a word's prefix, the rest. */
const scoreName = (needle: string, name: string): number => {
  const whole = normalise(name);
  if (whole === needle || parts(name, "/").includes(needle)) return 1;
  const words = parts(name, SEPARATORS);
  if (words.includes(needle)) return 0.9;
  if (whole.startsWith(needle)) return 0.8;
  return words.some((word) => word.startsWith(needle)) ? 0.7 : 0.5;
};

/** The candidates whose name contains the query, ignoring case and separators, strongest first. */
export const rankResults = <C extends { name: string }>(query: string, candidates: C[]) => {
  const needle = normalise(query);
  return candidates
    .filter(({ name }) => needle !== "" && normalise(name).includes(needle))
    .map((candidate) => ({ ...candidate, score: scoreName(needle, candidate.name) }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
};

const DEFAULT_SEARCH_LIMIT = 50;
const MAIN_COMPONENT_BATCH = 64;

/** A variant's own name is its property string; its set is what gets searched for and imported. */
const toCandidate = (node: ComponentNode | ComponentSetNode): Candidate => {
  const { id, name, type, key, remote } = (
    node.type === "COMPONENT" && node.parent?.type === "COMPONENT_SET" ? node.parent : node
  ) as ComponentNode | ComponentSetNode;
  const kind = type === "COMPONENT_SET" ? "componentSet" : "component";
  return compact({ id, name, kind, key: key || undefined, remote: remote || undefined });
};

/**
 * Searches what the plugin can reach: components, the main components of instances (which is how
 * library components are found), and published variable collections. Loading every page is slow on
 * a large file, so that happens only when the caller asks for it.
 * @param onProgress - Hears how many instances have been resolved, after each batch.
 */
export const searchDesignSystem = async (
  { query, limit, allPages }: { query?: unknown; limit?: unknown; allPages: boolean },
  host: Pick<PluginAPI, "currentPage" | "root" | "loadAllPagesAsync" | "teamLibrary">,
  onProgress?: (done: number, total: number) => void
) => {
  if (allPages) await host.loadAllPagesAsync();
  const nodes = (allPages ? host.root : host.currentPage).findAllWithCriteria({
    types: ["COMPONENT", "COMPONENT_SET", "INSTANCE"],
  });
  if (typeof query !== "string" || query.trim() === "") {
    return fail("search_design_system requires a non-empty `query` string parameter.");
  }
  const byId = new Map<string, Candidate>();
  const add = (candidate: Candidate) => {
    if (!byId.has(candidate.id)) byId.set(candidate.id, candidate);
  };
  const instances: InstanceNode[] = [];
  for (const node of nodes) {
    if (node.type === "INSTANCE") instances.push(node);
    else add(toCandidate(node));
  }

  // A batch at a time: a large page holds thousands, too many main components to load at once.
  let instanceError: string | undefined;
  for (let start = 0; start < instances.length; start += MAIN_COMPONENT_BATCH) {
    const batch = instances.slice(start, start + MAIN_COMPONENT_BATCH);
    const mains = await Promise.all(
      batch.map((node) => node.getMainComponentAsync().catch(() => null))
    );
    for (const main of mains) if (main) add(toCandidate(main));
    onProgress?.(start + batch.length, instances.length);
    // A whole batch failing is a sandbox that cannot load main components, where each lookup takes
    // seconds and throws. The rest would only fail the same way, slowly.
    if (batch.length === MAIN_COMPONENT_BATCH && mains.every((main) => main === null)) {
      instanceError = `The main components of ${MAIN_COMPONENT_BATCH} instances in a row could not be read, so the remaining ${instances.length - start - batch.length} instances were skipped. If the plugin was hot-reloaded after a rebuild, close it and run it again from Figma's Development menu, then retry.`;
      break;
    }
  }

  const searched = [
    `components and component instances on ${allPages ? "every page" : "the current page"}`,
  ];
  let libraryError: string | undefined;
  try {
    const collections = await host.teamLibrary.getAvailableLibraryVariableCollectionsAsync();
    for (const { key, name, libraryName } of collections) {
      add({ id: key, key, name, kind: "variableCollection", libraryName });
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
    !allPages &&
      "Only the current page was searched; pass allPages: true to search every page of this file (slower on a large file).",
    cut &&
      `Only the ${cap} strongest of ${hits.length} hits are returned; narrow the query or raise limit to see more.`,
  ];
  return compact({
    results: hits.slice(0, cap),
    searched,
    note: notes.filter(Boolean).join(" "),
    // How many matched, only when the results were cut to the limit.
    total: cut ? hits.length : undefined,
    libraryError,
    instanceError,
  });
};
