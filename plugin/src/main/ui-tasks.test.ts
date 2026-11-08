import { describe, expect, test } from "bun:test";
import { requestUiTask, settleUiTask } from "./ui-tasks";

describe("ui tasks", () => {
  test("resolves on its result", async () => {
    const posted: any[] = [];
    const p = requestUiTask<{ ok: number }>("image-info", { bytes: new Uint8Array(1) }, (m) =>
      posted.push(m)
    );
    expect(posted[0].type).toBe("ui-task");
    expect(posted[0].kind).toBe("image-info");
    expect(posted[0].taskId).toMatch(/^uit-\d+$/);
    expect(
      settleUiTask({ type: "ui-task-result", taskId: posted[0].taskId, result: { ok: 1 } })
    ).toBe(true);
    expect(await p).toEqual({ ok: 1 });
  });

  test("rejects on error with the panel's message", async () => {
    const posted: any[] = [];
    const p = requestUiTask("resize-image", {}, (m) => posted.push(m));
    settleUiTask({ type: "ui-task-result", taskId: posted[0].taskId, error: "Could not read" });
    await expect(p).rejects.toThrow("Could not read");
  });

  test("rejects after the timeout", async () => {
    const p = requestUiTask("crop-image", {}, () => {}, 10);
    await expect(p).rejects.toThrow(/Reopen the plugin/);
  });

  test("ignores an unknown task id", () => {
    expect(settleUiTask({ type: "ui-task-result", taskId: "uit-nope", result: 1 })).toBe(false);
  });
});
