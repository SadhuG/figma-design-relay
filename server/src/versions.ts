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
