import type { ConnectedFile } from "./types.js";

/** The first release whose panel reports its version and build when it connects. */
const FIRST_REPORTING_VERSION = "0.12.0";

/** One warning per file whose plugin is not the same version as the relay server. */
export function versionWarnings(serverVersion: string, files: ConnectedFile[]): string[] {
  const warnings: string[] = [];
  for (const file of files) {
    if (!file.pluginVersion) {
      warnings.push(
        `"${file.fileName}" (${file.fileKey}): the plugin is older than ${FIRST_REPORTING_VERSION} and does not report its version. Update the plugin: re-import it from the current build in Figma, then reopen it.`
      );
    } else if (file.pluginVersion !== serverVersion) {
      warnings.push(
        `"${file.fileName}" (${file.fileKey}): plugin v${file.pluginVersion} but relay server v${serverVersion}. Rebuild and re-import the plugin (or restart the relay) so both run the same version.`
      );
    }
  }
  return warnings;
}
