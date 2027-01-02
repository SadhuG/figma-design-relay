import { publicToolName } from "./types.js";
import type { ConnectedFile } from "./types.js";

/** The first release whose panel reports its version and build when it connects. */
const FIRST_REPORTING_VERSION = "0.12.0";

const quoted = (value: string): string => JSON.stringify(value.slice(0, 64));
const named = (file: ConnectedFile): string =>
  `${file.fileName.slice(0, 64)} (${file.fileKey.slice(0, 64)})`;

/** One warning per file whose plugin is not the same version as the relay server. */
export const versionWarnings = (serverVersion: string, files: ConnectedFile[]): string[] =>
  files
    .filter(({ pluginVersion }) => !pluginVersion || pluginVersion !== serverVersion)
    .map(({ fileName, fileKey, pluginVersion }) => {
      const who = `${quoted(fileName)} (${quoted(fileKey)})`;
      return pluginVersion
        ? `${who}: plugin v${pluginVersion} but relay server v${serverVersion}. Rebuild and re-import the plugin (or restart the relay) so both run the same version.`
        : `${who}: the plugin is older than ${FIRST_REPORTING_VERSION} and does not report its version. Update the plugin: re-import it from the current build in Figma, then reopen it.`;
    });

/** Whether `version` (x.y.z; anything after is ignored) is `min` or newer. Unknown counts as older. */
export function atLeastVersion(version: string | undefined, min: string): boolean {
  const parse = (value = "") => /^(\d+)\.(\d+)\.(\d+)/.exec(value)?.slice(1).map(Number);
  const [have, need] = [parse(version), parse(min)];
  if (!have || !need) return false;
  const differs = have.findIndex((part, i) => part !== need[i]);
  return differs === -1 || have[differs] > need[differs];
}

/**
 * Parameters an older plugin or leader would silently drop, with the first version that keeps
 * each: the call would do something else (make a rectangle, read the first part again).
 */
export const RELAY_FEATURES = {
  targetNodeId: { since: "0.15.0", what: "fill an existing layer (create_image targetNodeId)" },
  imageHash: { since: "0.15.0", what: "reuse an uploaded image" },
  scriptUse: { since: "0.15.0", what: "load script helpers (run_script use)" },
  htmlImageTable: {
    since: "0.15.0",
    what: "place import_html_layers' images (the relay sends each image once, in a table an older plugin doesn't read, so its images would be dropped)",
  },
  cursor: {
    since: "0.15.0",
    what: "continue a paged read from its cursor (it would read from the start instead)",
  },
  sideStrokes: {
    since: "0.15.2",
    what: "set stroke weights per side (set_stroke_properties strokeTopWeight and the others)",
  },
  // Dropped only by a leader sent the whole batch: it would write the new files and refuse the rest.
  screenshotOverwrite: {
    since: "0.15.2",
    what: "replace existing files (save_screenshots overwrite)",
  },
  // Nothing is dropped here: the list itself came from a read that left effects out.
  replaceEffects: {
    since: "0.19.0",
    what: "read every effect (its reads leave out glass, noise, texture and hidden effects, so a new list could delete them)",
  },
  newerEffects: {
    since: "0.19.0",
    what: "write glass, noise, texture, shader and progressive blur effects, variables inside an effect, or showShadowBehindNode",
  },
  gridLayout: {
    since: "0.20.0",
    what: "make or change grids, or set SPACE_EVENLY and SPACE_AROUND",
  },
} as const;

export type RelayFeature = keyof typeof RELAY_FEATURES;

/** The connection a call will reach: its file (when one matches) and the leader's version. */
export interface RelayTarget {
  file?: ConnectedFile;
  /** Absent from a leader older than 0.12.0. */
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

const OLDER_EFFECTS = ["DROP_SHADOW", "INNER_SHADOW", "LAYER_BLUR", "BACKGROUND_BLUR"];
/** Whether 0.18 would refuse an effect or, worse, write it without a part it doesn't know. */
const isNewerEffect = (effect: Record<string, unknown> | null): boolean =>
  !OLDER_EFFECTS.includes(String(effect?.type)) ||
  effect?.blurType === "PROGRESSIVE" ||
  effect?.boundVariables !== undefined ||
  effect?.showShadowBehindNode !== undefined;

/** The newer parameter a plugin call carries that an older plugin would drop, if any. */
export function requiredFeature(
  requestType: string,
  params: Record<string, unknown> = {}
): RelayFeature | undefined {
  switch (publicToolName(requestType)) {
    case "create_image":
      if (params.targetNodeId !== undefined) return "targetNodeId";
      return params.imageHash !== undefined ? "imageHash" : undefined;
    case "run_script":
      return Array.isArray(params.use) && params.use.length > 0 ? "scriptUse" : undefined;
    case "import_html_layers":
      return hasImageTable(params.layers) ? "htmlImageTable" : undefined;
    case "get_document":
    case "get_design_context":
      return typeof params.cursor === "string" ? "cursor" : undefined;
    case "set_stroke_properties":
      return ["Top", "Right", "Bottom", "Left"].some(
        (side) => params[`stroke${side}Weight`] !== undefined
      )
        ? "sideStrokes"
        : undefined;
    case "set_auto_layout":
      return params.layoutMode === "GRID" ||
        ["SPACE_EVENLY", "SPACE_AROUND"].includes(String(params.primaryAxisAlignItems)) ||
        Object.keys(params).some((key) => key.startsWith("grid") && params[key] !== undefined)
        ? "gridLayout"
        : undefined;
    case "set_effects":
    case "update_style":
      return params.effects !== undefined ? "replaceEffects" : undefined;
    case "create_effect_style":
      return Array.isArray(params.effects) && params.effects.some(isNewerEffect)
        ? "newerEffects"
        : undefined;
    case "save_screenshots":
      return Array.isArray(params.items) && params.items.some((item) => item?.overwrite === true)
        ? "screenshotOverwrite"
        : undefined;
  }
}

/** The bridge's last check, on the socket a call is about to go to. */
export function socketRefusal(
  requestType: string,
  params: Record<string, unknown> | undefined,
  file: { fileName: string; pluginVersion?: string }
): string | undefined {
  const feature = requiredFeature(requestType, params);
  const leaderVersion = feature && RELAY_FEATURES[feature].since;
  return feature && unsupportedRefusal({ file: { fileKey: "", ...file }, leaderVersion }, feature);
}

/** What to do once both sides are new enough. */
const thenRetry = (feature: RelayFeature): string =>
  feature === "replaceEffects"
    ? "Don't send this list again: it may lack effects. Afterwards, read the effects again and make the change in that new list"
    : "Then try again";

const olderLeader = (who: string, feature: RelayFeature): string => {
  const { since, what } = RELAY_FEATURES[feature];
  return `The leader relay session ${who}is older than ${since} and can't ${what}, so it would drop that part of the call. Nothing was sent. Restart the other relay session (or the MCP client that started it) so both run the same relay version. ${thenRetry(feature)}.`;
};

/** The refusal for a leader that answers the 0.15 route with 404. */
export const olderLeaderRefusal = (feature: RelayFeature): string => olderLeader("", feature);

/** Whether both the leader and the target file's plugin keep `feature`'s parameter. */
export const supportsFeature = (target: RelayTarget, feature: RelayFeature): boolean =>
  unsupportedRefusal({ ...target, error: undefined }, feature) === undefined;

/**
 * Why a call that needs `feature` must not be sent; undefined when it is safe. One that matches
 * no single connected file is refused too: nothing says its plugin keeps the parameter.
 */
export function unsupportedRefusal(target: RelayTarget, feature: RelayFeature): string | undefined {
  const { since, what } = RELAY_FEATURES[feature];
  const { file, leaderVersion, requested } = target;
  const shown = (version: string | undefined) =>
    version ? `v${version.slice(0, 32)}` : `older than ${FIRST_REPORTING_VERSION}`;
  if (target.error !== undefined) {
    return `Couldn't check that the relay can ${what}: ${target.error}. Nothing was sent. Run list_files to check the connection, then try again.`;
  }
  if (!file) {
    const connected = `Connected files: ${(target.files ?? []).map(named).join(", ") || "none"}.`;
    return requested !== undefined
      ? `fileKey ${quoted(requested)} is not the exact key of a connected file, and a call that needs the relay to ${what} is never sent to another file in its place. Nothing was sent. ${connected} Pass one of these fileKeys exactly (list_files shows them).`
      : `Couldn't tell which connected file this call would reach, so the relay can't check that its plugin can ${what}. Nothing was sent. ${connected} Run list_files, then pass the fileKey of a connected file.`;
  }
  if (!atLeastVersion(leaderVersion, since)) {
    return olderLeader(`(${shown(leaderVersion)}) `, feature);
  }
  if (!atLeastVersion(file.pluginVersion, since)) {
    const advice =
      feature === "cursor"
        ? "Read again from the start without a cursor, or relaunch the relay plugin"
        : `Relaunch the relay plugin in that file (or re-import it from the current build). ${thenRetry(feature)}`;
    return `The relay plugin in ${quoted(file.fileName)} (${shown(file.pluginVersion)}) is older than ${since} and can't ${what}. Nothing was sent. ${advice}.`;
  }
  return undefined;
}

/** One line per file whose key lasts only this plugin run. */
export const durabilityNotes = (files: ConnectedFile[]): string[] =>
  files
    .filter((file) => file.durable === false)
    .map((file) =>
      file.keyReason === "duplicate"
        ? `${named(file)}: a second window or a duplicate of an open file; its key lasts this session.`
        : `${named(file)}: key lasts only this session (the file is read-only or its id could not be saved).`
    );

/** The second `list_files` block: the leader's version, then one line per warning. */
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
