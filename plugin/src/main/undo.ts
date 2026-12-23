import { CAPABILITIES, type EditorType } from "./capabilities";

/** The two tools whose action decides: these only read, so they run beside edits everywhere. */
const READ_ACTIONS: Record<string, string> = { script_helpers: "list", file_notes: "read" };

/** An editing request has a capability entry that does not run in Dev Mode. */
export function isEditingRequest(type: string, params?: Record<string, unknown>): boolean {
  if (params?.action !== undefined && READ_ACTIONS[type] === params.action) return false;
  const capability = CAPABILITIES[type];
  return capability !== undefined && !capability.editors.includes("dev");
}

/**
 * Runs one request so Figma records its edits as a single undo step: commit before (closing
 * anything earlier) and again after. A read, or a request the editor refuses, never commits: that
 * would split the undo step of another call still running. A commit that throws is only logged.
 */
export async function withUndoStep<T>(
  type: string,
  params: Record<string, unknown> | undefined,
  editor: EditorType,
  run: () => Promise<T>,
  commit: () => void
): Promise<T> {
  if (!isEditingRequest(type, params) || !CAPABILITIES[type].editors.includes(editor)) return run();
  const tryCommit = () => {
    try {
      commit();
    } catch (error) {
      console.error("commitUndo failed", error);
    }
  };
  tryCommit();
  try {
    return await run();
  } finally {
    tryCommit();
  }
}
