import { CAPABILITIES } from "./capabilities";

/** An editing request has a capability entry that does not run in Dev Mode. */
export function isEditingRequest(type: string): boolean {
  const capability = CAPABILITIES[type];
  return capability !== undefined && !capability.editors.includes("dev");
}

/**
 * Runs one request so Figma records its edits as a single undo step: commit
 * before (closing anything earlier), and again after, even if `run` fails.
 * Read-only requests never commit.
 */
export async function withUndoStep<T>(
  type: string,
  run: () => Promise<T>,
  commit: () => void
): Promise<T> {
  if (!isEditingRequest(type)) return run();
  commit();
  try {
    return await run();
  } finally {
    commit();
  }
}
