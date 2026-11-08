/**
 * Main thread to panel requests. Image work needs a canvas, which only the panel's iframe has.
 * Takes `post` as a parameter so this module never names the `figma` global.
 */

export type UiTaskKind = "image-info" | "resize-image" | "crop-image" | "crop-tiles";

export interface UiTaskResult {
  type: "ui-task-result";
  taskId: string;
  result?: unknown;
  error?: string;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<string, Pending>();
let nextId = 1;

export function requestUiTask<T>(
  kind: UiTaskKind,
  payload: unknown,
  post: (msg: unknown) => void,
  timeoutMs = 30_000
): Promise<T> {
  const taskId = `uit-${nextId++}`;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(taskId);
      reject(
        new Error(
          `The plugin panel did not answer the ${kind} request within ${Math.round(timeoutMs / 1000)} s. Reopen the plugin and retry.`
        )
      );
    }, timeoutMs);
    pending.set(taskId, { resolve: resolve as (value: unknown) => void, reject, timer });
    post({ type: "ui-task", taskId, kind, payload });
  });
}

/** Settles the matching request; false when the id is unknown (already timed out or never sent). */
export function settleUiTask(msg: UiTaskResult): boolean {
  const entry = pending.get(msg.taskId);
  if (!entry) return false;
  pending.delete(msg.taskId);
  clearTimeout(entry.timer);
  if (msg.error !== undefined) entry.reject(new Error(msg.error));
  else entry.resolve(msg.result);
  return true;
}
