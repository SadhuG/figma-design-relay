import { matchFileName } from "../connections.js";
import { isRelayMadeKey, isReservedRelayKey } from "../types.js";
import type { BridgeResponse, ConnectedFile } from "../types.js";
import type { Mapping } from "./parse.js";

// Which Figma file key a lookup may use. Node ids like 1:2 recur in every file, so a wrong or
// missing key would claim a component for the wrong design. Only the key in a file's URL counts:
// the relay's own keys (relay-…, …-w…, unsaved-…) name a connection, and all carry a dash.

type Mappings = { mappings: readonly Pick<Mapping, "fileKey">[] };

const FIGMA_KEY = /^[A-Za-z0-9]{20,}$/;

/** A key this workspace's own mappings use, however short. */
const usedLocally = (key: string, { mappings }: Mappings): boolean =>
  /^[A-Za-z0-9]+$/.test(key) && mappings.some(({ fileKey }) => fileKey === key);

const realKey = (key: string | undefined, index: Mappings): string | undefined =>
  key && (FIGMA_KEY.test(key) || usedLocally(key, index)) ? key : undefined;

export interface CodeConnectFilter {
  key?: string;
  /** Why the filter scopes nothing. It must not widen to every mapping. */
  status?: "no-match" | "needs-url-key" | "unknown-session";
  /** With `needs-url-key`: the open file the relay knows only by a key of its own. */
  file?: ConnectedFile;
}

/**
 * What get_code_connect_map's `fileKey` means. An exact key always comes before a name, and a
 * relay-made key is never read as one: another open file can be displayed under any text.
 * @param departed - Keys the bridge saw disconnect.
 */
export function codeConnectFilter(
  asked: string | undefined,
  files: readonly ConnectedFile[],
  index: Mappings,
  departed: ReadonlySet<string> = new Set()
): CodeConnectFilter {
  const ofFile = (file: ConnectedFile): CodeConnectFilter => {
    const key = realKey(file.fileKey, index);
    return key ? { key } : { status: "needs-url-key", file };
  };
  if (asked === undefined) {
    return { key: files.length === 1 ? realKey(files[0].fileKey, index) : undefined };
  }
  const key = asked.trim();
  if (usedLocally(key, index)) return { key };
  const open = files.find(({ fileKey }) => fileKey === key);
  if (open) return ofFile(open);
  if (departed.has(key)) return FIGMA_KEY.test(key) ? { key } : { status: "needs-url-key" };
  if (isReservedRelayKey(key)) return { status: "unknown-session" };
  const named = matchFileName(files, asked);
  if (named === "ambiguous") return { status: "no-match" };
  if (named) return ofFile(named);
  if (isRelayMadeKey(key)) return { status: "unknown-session" };
  if (FIGMA_KEY.test(key)) return { key };
  return files.length === 1 ? ofFile(files[0]) : { status: "no-match" };
}

/**
 * The key for nodes a plugin just returned: the answering file's, else the caller's own when the
 * relay knows that file only by a relay key. With `isName` the caller's text was the file's name:
 * skip the lookup, since by node id alone it could claim another file's mapping.
 */
export function answeringScope(
  answer: Pick<BridgeResponse, "fileKey" | "fileName" | "matchedBy"> | undefined,
  asked: string | undefined,
  index: Mappings
): { key?: string; isName?: true } {
  const { fileKey, fileName, matchedBy } = answer ?? {};
  const real = realKey(fileKey, index);
  if (real) return { key: real };
  const plain = (text: string | undefined) => text?.trim().toLowerCase();
  const isName = fileName !== undefined && plain(asked) === plain(fileName);
  if (matchedBy === "name" || isName) return { isName: true };
  return { key: realKey(asked?.trim(), index) };
}
