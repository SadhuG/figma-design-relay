import { publicToolName } from "./types.js";
import type { ConnectedFile } from "./types.js";

/** The first release whose panel reports its version and build when it connects. */
const FIRST_REPORTING_VERSION = "0.12.0";

/** Cap and quote text from a plugin before it goes into a message. */
function label(value: string): string {
  return JSON.stringify(value.slice(0, 64));
}

/** One warning per file whose plugin is not the same version as the relay server. */
export function versionWarnings(serverVersion: string, files: ConnectedFile[]): string[] {
  const warnings: string[] = [];
  for (const file of files) {
    if (!file.pluginVersion) {
      warnings.push(
        `${label(file.fileName)} (${label(file.fileKey)}): the plugin is older than ${FIRST_REPORTING_VERSION} and does not report its version. Update the plugin: re-import it from the current build in Figma, then reopen it.`
      );
    } else if (file.pluginVersion !== serverVersion) {
      warnings.push(
        `${label(file.fileName)} (${label(file.fileKey)}): plugin v${file.pluginVersion} but relay server v${serverVersion}. Rebuild and re-import the plugin (or restart the relay) so both run the same version.`
      );
    }
  }
  return warnings;
}

/** Whether `version` (x.y.z; anything after is ignored) is `min` or newer. Unknown counts as older. */
export function atLeastVersion(version: string | undefined, min: string): boolean {
  const parse = (value: string | undefined) => {
    const match = /^(\d+)\.(\d+)\.(\d+)/.exec(value ?? "");
    return match ? match.slice(1, 4).map(Number) : undefined;
  };
  const have = parse(version);
  const need = parse(min);
  if (!have || !need) return false;
  for (let i = 0; i < 3; i++) {
    if (have[i] !== need[i]) return have[i] > need[i];
  }
  return true;
}

/**
 * Parameters an older plugin or leader would silently drop, and the first version that keeps
 * each. An older plugin ignores `targetNodeId` and makes a rectangle; an older leader strips
 * `run_script.use` and `create_image.targetNodeId` in validation, so the call edits before it
 * fails.
 */
export const RELAY_FEATURES = {
  targetNodeId: { since: "0.15.0", what: "fill an existing layer (create_image targetNodeId)" },
  imageHash: { since: "0.15.0", what: "reuse an uploaded image" },
  scriptUse: { since: "0.15.0", what: "load script helpers (run_script use)" },
  htmlImageTable: {
    since: "0.15.0",
    what: "place import_html_layers' images (the relay sends each image once, in a table an older plugin doesn't read, so its images would be dropped)",
  },
  // An older leader's schema drops `cursor` and an older plugin ignores it: the "next part"
  // would silently be the first part again.
  cursor: {
    since: "0.15.0",
    what: "continue a paged read from its cursor (it would read from the start instead)",
  },
  // An older plugin ignores the four side weights: it would answer success with nothing changed.
  sideStrokes: {
    since: "0.15.2",
    what: "set stroke weights per side (set_stroke_properties strokeTopWeight and the others)",
  },
  // Only a leader older than 0.15.2 drops it, from a batch sent to it whole: it would write the
  // new files and refuse the ones to replace. The plugin never sees it.
  screenshotOverwrite: {
    since: "0.15.2",
    what: "replace existing files (save_screenshots overwrite)",
  },
} as const;

/** The per-side weights set_stroke_properties takes from 0.15.2 on. */
const SIDE_WEIGHTS = [
  "strokeTopWeight",
  "strokeRightWeight",
  "strokeBottomWeight",
  "strokeLeftWeight",
] as const;

/** What an older plugin's refusal adds for a feature with a way round besides relaunching. */
const PLUGIN_ADVICE: Partial<Record<keyof typeof RELAY_FEATURES, string>> = {
  cursor: "Read again from the start without a cursor, or relaunch the relay plugin",
};

export type RelayFeature = keyof typeof RELAY_FEATURES;

/** The connection a call will reach: its file (when one matches) and the leader's version. */
export interface RelayTarget {
  file?: ConnectedFile;
  /** The leader's version; absent from a leader older than 0.12.0. */
  leaderVersion?: string;
  /** The listing failed, so nothing is known. */
  error?: string;
  /** The connected files the lookup saw, to list in a refusal. */
  files?: ConnectedFile[];
  /** The fileKey the caller supplied; a guarded call needs it to be an exact key. */
  requested?: string;
}

/** Whether an import_html_layers tree carries the relay's `relayImages` table (0.15.0 on). */
export function hasImageTable(layers: unknown): boolean {
  const table = (layers as { relayImages?: unknown } | null | undefined)?.relayImages;
  return !!table && typeof table === "object" && Object.keys(table).length > 0;
}

/** The newer parameter a plugin call carries that an older plugin would drop, if any. */
export function requiredFeature(
  requestType: string,
  params: Record<string, unknown> | undefined
): RelayFeature | undefined {
  if (requestType === "create_image") {
    if (params?.targetNodeId !== undefined) return "targetNodeId";
    if (params?.imageHash !== undefined) return "imageHash";
  }
  if (
    publicToolName(requestType) === "run_script" &&
    Array.isArray(params?.use) &&
    params.use.length > 0
  ) {
    return "scriptUse";
  }
  if (requestType === "import_html_layers" && hasImageTable(params?.layers)) {
    return "htmlImageTable";
  }
  if (
    (requestType === "get_document" || requestType === "get_design_context") &&
    typeof params?.cursor === "string"
  ) {
    return "cursor";
  }
  if (
    requestType === "set_stroke_properties" &&
    SIDE_WEIGHTS.some((side) => params?.[side] !== undefined)
  ) {
    return "sideStrokes";
  }
  if (
    requestType === "save_screenshots" &&
    Array.isArray(params?.items) &&
    params.items.some((item: { overwrite?: unknown } | null) => item?.overwrite === true)
  ) {
    return "screenshotOverwrite";
  }
  return undefined;
}

/**
 * The bridge's last check, on the socket a call is about to go to: its plugin must keep the
 * call's newer parameter. Undefined when it may be sent.
 */
export function socketRefusal(
  requestType: string,
  params: Record<string, unknown> | undefined,
  file: { fileName: string; pluginVersion?: string }
): string | undefined {
  const feature = requiredFeature(requestType, params);
  if (!feature) return undefined;
  return unsupportedRefusal(
    { file: { fileKey: "", ...file }, leaderVersion: since(feature) },
    feature
  );
}

const since = (feature: RelayFeature): string => RELAY_FEATURES[feature].since;

/**
 * The refusal a follower gives when the leader answers the 0.15 route with 404: a leader older
 * than 0.15 took over, and it would have dropped the call's newer parameter.
 */
export function olderLeaderRefusal(feature: RelayFeature): string {
  const { since, what } = RELAY_FEATURES[feature];
  return `The leader relay session is older than ${since} and can't ${what}, so it would drop that part of the call. Nothing was sent. Restart the other relay session (or the MCP client that started it) so both run the same relay version, then try again.`;
}

/** Whether both the leader and the target file's plugin keep `feature`'s parameter. */
export function supportsFeature(target: RelayTarget, feature: RelayFeature): boolean {
  const { since } = RELAY_FEATURES[feature];
  return (
    target.file !== undefined &&
    atLeastVersion(target.leaderVersion, since) &&
    atLeastVersion(target.file.pluginVersion, since)
  );
}

/**
 * The refusal for a call that needs `feature` but would reach a leader or plugin without it, so
 * nothing is sent; undefined when it is safe to send. A call that matches no single connected
 * file is refused too: with no file checked, nothing says its plugin keeps the parameter.
 */
export function unsupportedRefusal(target: RelayTarget, feature: RelayFeature): string | undefined {
  const { since, what } = RELAY_FEATURES[feature];
  const shown = (version: string | undefined) =>
    version ? `v${version.slice(0, 32)}` : `older than ${FIRST_REPORTING_VERSION}`;
  if (target.error !== undefined) {
    return `Couldn't check that the relay can ${what}: ${target.error}. Nothing was sent. Run list_files to check the connection, then try again.`;
  }
  if (!target.file) {
    const listed = (target.files ?? [])
      .map((f) => `${f.fileName.slice(0, 64)} (${f.fileKey.slice(0, 64)})`)
      .join(", ");
    const connected = `Connected files: ${listed || "none"}.`;
    if (target.requested !== undefined) {
      return `fileKey ${JSON.stringify(target.requested.slice(0, 64))} is not the exact key of a connected file, and a call that needs the relay to ${what} is never sent to another file in its place. Nothing was sent. ${connected} Pass one of these fileKeys exactly (list_files shows them).`;
    }
    return `Couldn't tell which connected file this call would reach, so the relay can't check that its plugin can ${what}. Nothing was sent. ${connected} Run list_files, then pass the fileKey of a connected file.`;
  }
  if (!atLeastVersion(target.leaderVersion, since)) {
    return `The leader relay session (${shown(target.leaderVersion)}) is older than ${since} and can't ${what}, so it would drop that part of the call. Nothing was sent. Restart the other relay session (or the MCP client that started it) so both run the same relay version, then try again.`;
  }
  if (!atLeastVersion(target.file.pluginVersion, since)) {
    const advice =
      PLUGIN_ADVICE[feature] ??
      "Relaunch the relay plugin in that file (or re-import it from the current build), then try again";
    return `The relay plugin in ${label(target.file.fileName)} (${shown(target.file.pluginVersion)}) is older than ${since} and can't ${what}. Nothing was sent. ${advice}.`;
  }
  return undefined;
}

/** One line per file whose key lasts only this plugin run. */
export function durabilityNotes(files: ConnectedFile[]): string[] {
  return files
    .filter((file) => file.durable === false)
    .map((file) => {
      const who = `${file.fileName.slice(0, 64)} (${file.fileKey.slice(0, 64)})`;
      return file.keyReason === "duplicate"
        ? `${who}: a second window or a duplicate of an open file; its key lasts this session.`
        : `${who}: key lasts only this session (the file is read-only or its id could not be saved).`;
    });
}

/**
 * The second `list_files` block: the relay server's version (the leader's, where plugins
 * connect), a note when this session's own relay differs, then one line per warning.
 */
export function versionSummary(
  ownVersion: string,
  leaderVersion: string | undefined,
  files: ConnectedFile[]
): string[] {
  if (!leaderVersion) {
    return [
      `Relay server version unknown: the leader predates version reporting. Restart the older relay, then call list_files again.`,
      ...durabilityNotes(files),
    ];
  }
  const lines = [`Relay server v${leaderVersion}`];
  if (leaderVersion !== ownVersion) {
    lines.push(
      `This session's relay is v${ownVersion}; the leader is v${leaderVersion}. Restart the older one so both match.`
    );
  }
  return [...lines, ...versionWarnings(leaderVersion, files), ...durabilityNotes(files)];
}
