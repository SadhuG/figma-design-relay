import { readFile } from "node:fs/promises";
import path from "node:path";
import { discoverCodeConnectFiles } from "./discover.js";
import type { SerializedNode } from "../codegen/tokens.js";
import { matchFile, matchFileName } from "../connections.js";
import { isRelayMadeKey, isReservedRelayKey } from "../types.js";
import type { ConnectedFile, MatchedBy } from "../types.js";
import { parseCodeConnect, type Mapping } from "./parse.js";

export interface CodeConnectIndex {
  mappings: Mapping[];
  errors: string[];
  filesScanned: number;
  /**
   * Finds the mapping for a node.
   * @param nodeId - Colon-form node id.
   * @param fileKey - The file the node lives in. When known, only that file's
   * mappings match: node ids like `1:2` recur in every Figma file, so a match on
   * the id alone would claim a component for the wrong design.
   */
  lookup: (nodeId: string, fileKey?: string) => Mapping | undefined;
}

/**
 * Builds the Code Connect index for a workspace.
 *
 * Rebuilt on every call rather than cached: an agent may have written a mapping
 * seconds ago, and a stale index is worse than a directory walk.
 * @param root - The MCP server's working directory.
 */
export const buildCodeConnectIndex = async (root: string): Promise<CodeConnectIndex> => {
  const files = await discoverCodeConnectFiles(root);
  const mappings: Mapping[] = [];
  const errors: string[] = [];

  for (const file of files) {
    let source: string;
    try {
      source = await readFile(path.join(root, file), "utf8");
    } catch (err) {
      errors.push(
        `${file} — could not be read: ${err instanceof Error ? err.message : String(err)}`
      );
      continue;
    }
    const result = parseCodeConnect(source, file);
    mappings.push(...result.mappings);
    errors.push(...result.errors);
  }

  const lookup = (nodeId: string, fileKey?: string): Mapping | undefined => {
    const candidates = mappings.filter((mapping) => mapping.nodeId === nodeId);
    if (fileKey) return candidates.find((mapping) => mapping.fileKey === fileKey);
    return candidates.length === 1 ? candidates[0] : undefined;
  };

  return { mappings, errors, filesScanned: files.length, lookup };
};

/**
 * Finds the mapping behind every node in a serialized design tree.
 *
 * A mapping targets a COMPONENT or COMPONENT_SET, but a design is made of
 * instances with ids of their own — so an instance is matched through its
 * main component's set first (where Code Connect mappings usually point), then
 * through the main component itself.
 * @param tree - The serialized root.
 * @param index - The workspace's Code Connect index.
 * @param fileKey - The file the tree came from, when known.
 * @returns Design node id → mapping, for mapped nodes only.
 */
export const mappingsForTree = (
  tree: SerializedNode,
  index: Pick<CodeConnectIndex, "lookup">,
  fileKey?: string
): Record<string, Mapping> => {
  const found: Record<string, Mapping> = {};
  const visit = (node: SerializedNode): void => {
    const main = node.design?.mainComponent;
    const mapping =
      node.type === "INSTANCE" && main
        ? ((main.setId ? index.lookup(main.setId, fileKey) : undefined) ??
          index.lookup(main.id, fileKey))
        : node.type === "COMPONENT" || node.type === "COMPONENT_SET"
          ? index.lookup(node.id, fileKey)
          : undefined;
    if (mapping) found[node.id] = mapping;
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
  return found;
};

export interface MappingSelection {
  mappings: Mapping[];
  unmapped: string[];
  /**
   * Ids mapped in more than one Figma file, when no real file key says which.
   * Present only when non-empty. Distinct from `unmapped`: a mapping does exist,
   * so the caller must not write a new component for it.
   */
  ambiguous?: Record<string, Mapping[]>;
}

/**
 * Looks up a list of node ids, as `get_code_connect_map` does when given some.
 * @param index - The workspace's Code Connect index.
 * @param nodeIds - Colon-form node ids.
 * @param fileKey - A real Figma file key, when known (see `pickFigmaFileKey`).
 */
export const selectMappings = (
  index: Pick<CodeConnectIndex, "mappings" | "lookup">,
  nodeIds: string[],
  fileKey?: string
): MappingSelection => {
  const mappings: Mapping[] = [];
  const unmapped: string[] = [];
  const ambiguous: Record<string, Mapping[]> = {};
  for (const id of nodeIds) {
    const mapping = index.lookup(id, fileKey);
    if (mapping) {
      mappings.push(mapping);
      continue;
    }
    const candidates = fileKey ? [] : index.mappings.filter((m) => m.nodeId === id);
    if (candidates.length > 1) ambiguous[id] = candidates;
    else unmapped.push(id);
  }
  return Object.keys(ambiguous).length > 0
    ? { mappings, unmapped, ambiguous }
    : { mappings, unmapped };
};

/**
 * The mappings for one Figma file, as `get_code_connect_map` lists them.
 * @param index - The workspace's Code Connect index.
 * @param fileKey - The resolved key. A relay-made key names a relay connection
 * rather than a Figma file, so it filters nothing out — filtering on it would
 * return no mappings at all. A short key the mappings themselves use filters.
 */
export const mappingsForFile = (
  index: Pick<CodeConnectIndex, "mappings">,
  fileKey?: string
): Mapping[] => {
  const figmaKey = realKey(fileKey, index);
  return figmaKey
    ? index.mappings.filter((mapping) => mapping.fileKey === figmaKey)
    : index.mappings;
};

/**
 * The Figma file key a Code Connect lookup should match against.
 *
 * The plugin reports `figma.fileKey` when Figma exposes it — only to private
 * plugins — and otherwise a relay key: the document's own `relay-…` id, a
 * second window's `…-w1a2b` session key, or an older plugin's `unsaved-…` key.
 * A relay key names a relay file, not a figma.com file, so only a key shaped
 * like Figma's own (see `FIGMA_KEY`) is trusted.
 * @param explicit - The key the caller passed, if any.
 * @param connected - The keys of the connected files.
 * @returns The key, or undefined when none is known — lookups then fall back
 * to node ids that are unique across every mapping.
 */
export const pickFigmaFileKey = (
  explicit: string | undefined,
  connected: string[]
): string | undefined => {
  const real = (key: string | undefined): string | undefined =>
    key && FIGMA_KEY.test(key) ? key : undefined;
  if (explicit) return real(explicit);
  return connected.length === 1 ? real(connected[0]) : undefined;
};

/**
 * A Figma file key is a 20+ character alphanumeric token. A file name, a relay
 * key (`relay-…`, `…-w1a2b`) and an `unsaved-…` key never pass: they carry a dash.
 */
const FIGMA_KEY = /^[A-Za-z0-9]{20,}$/;

/**
 * The Figma file key a Code Connect call should use, given the `fileKey` argument and the
 * connected files. A name or stale key is resolved the way the relay resolves it (the call
 * ran in that file), so its URL carries the connected file's key, never the caller's text.
 * When that file reports only a relay-made key (`relay-…`, `…-w1a2b`, `unsaved-…`), a real key
 * the caller passed (the part after /design/ in the file's URL) is used instead: relay routing
 * is resolved separately, and a node id mapped in two files needs the real key to pick one.
 * A relay-made key itself is never returned. Undefined when no real key is known, e.g. the
 * file is filed under a relay key and the caller passed none.
 */
export const pickCodeConnectKey = (
  explicit: string | undefined,
  files: readonly ConnectedFile[],
  index?: Pick<CodeConnectIndex, "mappings">
): string | undefined => {
  if (!explicit) return files.length === 1 ? realKey(files[0].fileKey, index) : undefined;
  // Key comparisons use the trimmed text; the name match below keeps the caller's own.
  const trimmed = explicit.trim();
  const callerKey = realKey(trimmed, index);
  if (files.some((file) => file.fileKey === trimmed)) return callerKey;
  const { file, by } = matchFile([...files], explicit);
  // Text that matched the file's name is a name, even when shaped like a key.
  if (file) return realKey(file.fileKey, index) ?? (by === "name" ? undefined : callerKey);
  return callerKey;
};

/** Letters and digits only: a name, `unsaved-…`, `relay-…` and `…-w…` keys all fail. */
const PLAIN_KEY = /^[A-Za-z0-9]+$/;

/**
 * The key when it is a real Figma file key: one shaped like a Figma key, or one the workspace's
 * own mappings use (however short). A relay-made key (`relay-…`, `…-w…`, `unsaved-…`) never
 * is, even if a mapping were written with it. Else undefined.
 */
const realKey = (
  key: string | undefined,
  index?: Pick<CodeConnectIndex, "mappings">
): string | undefined =>
  key &&
  PLAIN_KEY.test(key) &&
  (FIGMA_KEY.test(key) || index?.mappings.some((mapping) => mapping.fileKey === key))
    ? key
    : undefined;

/**
 * What a `fileKey` filter on a local Code Connect lookup resolves to: a real `key`, no filter at
 * all (omitted, or omitted with only a relay-keyed file open), `session` when an explicit filter
 * reached a file known only by a relay-made key (`relay-…`, `…-w…`, `unsaved-…`), or
 * `unmatched` when it matched no file. Neither of the last two may widen to every mapping: the
 * caller asked to scope the lookup.
 */
type NoFilterState = {
  unmatched?: undefined;
  session?: undefined;
  goneSession?: undefined;
  unknownSession?: undefined;
};
export type CodeConnectFilter =
  | ({ key?: string } & NoFilterState)
  | ({ key?: undefined } & Omit<NoFilterState, "unmatched"> & { unmatched: true })
  | ({ key?: undefined } & Omit<NoFilterState, "session"> & { session: ConnectedFile })
  /** A session key the relay saw disconnect: only the file's URL key can scope the lookup. */
  | ({ key?: undefined } & Omit<NoFilterState, "goneSession"> & { goneSession: string })
  /**
   * Shaped like a session key, but neither an open file's key or name nor a departure the relay
   * knows: a closed session or a file that is not open, and the relay cannot tell which.
   */
  | ({ key?: undefined } & Omit<NoFilterState, "unknownSession"> & { unknownSession: string });

/** The filter for one connected file: its real key, or `session` when it has only a relay-made one. */
const fileFilter = (
  file: ConnectedFile,
  index?: Pick<CodeConnectIndex, "mappings">
): CodeConnectFilter => {
  const key = realKey(file.fileKey, index);
  return key ? { key } : { session: file };
};

/** Whether the workspace's own mappings use this key; never true for a relay-made key. */
const usedLocally = (
  key: string | undefined,
  index?: Pick<CodeConnectIndex, "mappings">
): boolean =>
  key !== undefined &&
  PLAIN_KEY.test(key) &&
  (index?.mappings.some((mapping) => mapping.fileKey === key) ?? false);

/**
 * Resolves a local lookup's `fileKey` filter (`get_code_connect_map`), in this order:
 * 1. a key the workspace's own mappings use, however short;
 * 2. the key of a connected file, exactly;
 * 3. any key the bridge saw disconnect (the record it refuses with), before any name, so a
 *    different open file displayed under that exact string never takes its place: a real key
 *    scopes to its own mappings; any other (a session, `relay-…` or `…-w…` key) is `goneSession`;
 * 4. a reserved relay key (`isReservedRelayKey`: `relay-…` or `…-w…`), never read as a name,
 *    so once its departure record expires another file displayed under it can't take its place:
 *    `unknownSession`;
 * 5. the name of one connected file, by the bridge's precedence (`matchFileName`: exactly as
 *    displayed first, then trimmed and in any case; a tie matches nothing), before any guess
 *    from the key's shape: a long one-word name such as `MarketingDesignSystem` looks like a
 *    key, and an open file may be named like a session key ("unsaved-template-v2");
 * 6. any other relay-made key (`isRelayMadeKey`: an `unsaved-` session key): `unknownSession`,
 *    never forgiven onto another file;
 * 7. a string shaped like a Figma file key, used as-is;
 * 8. a stale key with one file open: that file, as a read would be routed.
 * Anything else is `unmatched`.
 * @param explicit - The filter the caller passed, if any.
 * @param files - The connected files.
 * @param index - The workspace's mappings, whose keys are known to be real.
 * @param departed - The keys the bridge saw disconnect (`Bridge.departedKeys`).
 */
export const codeConnectFilter = (
  explicit: string | undefined,
  files: readonly ConnectedFile[],
  index?: Pick<CodeConnectIndex, "mappings">,
  departed: ReadonlySet<string> = new Set()
): CodeConnectFilter => {
  // Every key returned passes realKey: a relay-made key (`relay-…`, `…-w…`, `unsaved-…`) is
  // never a mapping key. A matched name yields the file's key, never the caller's text.
  if (explicit === undefined) {
    const key = files.length === 1 ? realKey(files[0].fileKey, index) : undefined;
    return key ? { key } : {};
  }
  // Every key lookup and classification uses the trimmed key, as the bridge does: padding must
  // not slip a mapping key, an open key, a departed or a relay-made key past these checks to the
  // only-file fallback. Only the name match below keeps the caller's text, so an exact
  // displayed name still comes first.
  const trimmed = explicit.trim();
  if (usedLocally(trimmed, index)) return { key: trimmed };
  const connected = files.find((file) => file.fileKey === trimmed);
  if (connected) return fileFilter(connected, index);
  // A key the relay recorded disconnecting is its own fact about that key, so it comes before
  // any name: a different open file displayed under that exact string is not that file. A real
  // key scopes to its own mappings, which may be none. Any other departed key (an `unsaved-`
  // session key, a `relay-…` or `…-w…` key) cannot scope a lookup: ask for the URL key.
  if (departed.has(trimmed)) {
    return realKey(trimmed, index) ? { key: trimmed } : { goneSession: trimmed };
  }
  // A reserved relay key (`relay-…`, `…-w…`) is never a name, as in the bridge: once its
  // departure record has expired, another file may be displayed under exactly that text.
  if (isReservedRelayKey(trimmed)) return { unknownSession: trimmed };
  // The bridge's own name precedence (matchFileName), so a read and a mapping lookup agree on
  // which file a name means; two files that tie match nothing.
  const named = matchFileName(files, explicit);
  if (named === "ambiguous") return { unmatched: true };
  if (named) return fileFilter(named, index);
  // A key the relay made (an `unsaved-` session key, a `relay-…` id or a `…-w…` window key),
  // not a recorded departure, and neither an open key nor an open name: a closed session or
  // window, or a file that is not open. It is never forgiven onto the only open file below:
  // that file is another one.
  if (isRelayMadeKey(trimmed)) return { unknownSession: trimmed };
  if (FIGMA_KEY.test(trimmed)) return { key: trimmed };
  if (files.length === 1) return fileFilter(files[0], index);
  return { unmatched: true };
};

/**
 * The key for a lookup that reads only the local index: `codeConnectFilter`'s key, or
 * undefined when it has none or matched nothing.
 */
export const localCodeConnectKey = (
  explicit: string | undefined,
  files: readonly ConnectedFile[],
  index?: Pick<CodeConnectIndex, "mappings">
): string | undefined => {
  const filter = codeConnectFilter(explicit, files, index);
  return filter.unmatched || filter.session || filter.goneSession || filter.unknownSession
    ? undefined
    : filter.key;
};

/**
 * The key for a lookup about nodes a plugin just returned: the key of the file that answered
 * (`BridgeResponse.fileKey`), or, when that file reports only a relay-made key (`relay-…`, a
 * second window's `…-w…`, or `unsaved-…`), the real key the caller passed. A relay-made key is
 * never returned. Never a connection list read separately, which can name another file than
 * the one that answered. The caller's text is never a key when the bridge found the file by it
 * as a name (`matchedBy`), or when it equals the answering file's name: checked before the
 * mappings, since a mapping's key can happen to equal an open file's name.
 * @param answered - The answering file's key.
 * @param explicit - The key the caller passed, if any.
 * @param index - The workspace's mappings, whose keys are known to be real.
 * @param answeredName - The answering file's name.
 * @param matchedBy - How the bridge found the answering file for `explicit`.
 */
export const answeringCodeConnectKey = (
  answered: string | undefined,
  explicit: string | undefined,
  index?: Pick<CodeConnectIndex, "mappings">,
  answeredName?: string,
  matchedBy?: MatchedBy
): string | undefined =>
  answeringCodeConnectScope(answered, explicit, index, answeredName, matchedBy).key;

/**
 * The scope of a lookup about nodes a plugin just returned (see `answeringCodeConnectKey`):
 * a real `key`; no key, so node ids unique across every mapping may match; or `rejected:
 * "name"` when the caller's text was the file's name. A rejected name skips the lookup
 * entirely: without a key the lookup would fall back to ids alone, and the one mapping for an
 * id, keyed to some other file, would be claimed for this one. A relay-made key is never the
 * scope's key.
 */
export const answeringCodeConnectScope = (
  answered: string | undefined,
  explicit: string | undefined,
  index?: Pick<CodeConnectIndex, "mappings">,
  answeredName?: string,
  matchedBy?: MatchedBy
): { key?: string; rejected?: "name" } => {
  const real = realKey(answered, index);
  if (real) return { key: real };
  const isName =
    matchedBy === "name" ||
    (explicit !== undefined &&
      answeredName !== undefined &&
      explicit.trim().toLowerCase() === answeredName.trim().toLowerCase());
  if (isName) return { rejected: "name" };
  // Compared as a key, the caller's text is trimmed, as the bridge and codeConnectFilter do: a
  // padded URL key must scope like the bare one, never fall back to node ids alone.
  const trimmed = explicit?.trim();
  const key = usedLocally(trimmed, index) ? trimmed : realKey(trimmed, index);
  return key ? { key } : {};
};
