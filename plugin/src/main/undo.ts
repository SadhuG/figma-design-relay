import { CAPABILITIES, type EditorType } from "./capabilities";

/** An editing request has a capability entry that does not run in Dev Mode. */
export function isEditingRequest(type: string): boolean {
  const capability = CAPABILITIES[type];
  return capability !== undefined && !capability.editors.includes("dev");
}

/** An editing request this editor will run, rather than refuse at the capability gate. */
function editsIn(type: string, editor: EditorType): boolean {
  return isEditingRequest(type) && CAPABILITIES[type].editors.includes(editor);
}

/** The commit for an editor: Dev Mode is read-only, so it never commits. */
export function safeCommit(editor: string, commit: () => void): () => void {
  return editor === "dev" ? () => {} : commit;
}

/**
 * Runs one request so Figma records its edits as a single undo step: commit
 * before (closing anything earlier), and again after, even if `run` fails.
 * Read-only requests never commit, and neither does a request the editor
 * refuses (the gate in `capabilities.ts`): it edits nothing, and a commit from
 * it would split the undo step of another call still running. A commit that
 * throws is logged and ignored: it must never replace the result, or hang the
 * call by rejecting.
 */
export async function withUndoStep<T>(
  type: string,
  editor: EditorType,
  run: () => Promise<T>,
  commit: () => void,
  log: (err: unknown) => void = (err) => console.error("commitUndo failed", err)
): Promise<T> {
  if (!editsIn(type, editor)) return run();
  const tryCommit = () => {
    try {
      commit();
    } catch (err) {
      log(err);
    }
  };
  tryCommit();
  try {
    return await run();
  } finally {
    tryCommit();
  }
}
