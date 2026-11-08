import { CAPABILITIES } from "./capabilities";

/** An editing request has a capability entry that does not run in Dev Mode. */
export function isEditingRequest(type: string): boolean {
  const capability = CAPABILITIES[type];
  return capability !== undefined && !capability.editors.includes("dev");
}

/** The commit for an editor: Dev Mode is read-only, so it never commits. */
export function safeCommit(editor: string, commit: () => void): () => void {
  return editor === "dev" ? () => {} : commit;
}

/**
 * Runs one request so Figma records its edits as a single undo step: commit
 * before (closing anything earlier), and again after, even if `run` fails.
 * Read-only requests never commit. A commit that throws is logged and ignored:
 * it must never replace the result, or hang the call by rejecting.
 */
export async function withUndoStep<T>(
  type: string,
  run: () => Promise<T>,
  commit: () => void,
  log: (err: unknown) => void = (err) => console.error("commitUndo failed", err)
): Promise<T> {
  if (!isEditingRequest(type)) return run();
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
