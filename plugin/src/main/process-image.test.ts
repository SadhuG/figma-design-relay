import { expect, test } from "bun:test";
import { processImage } from "./process-image";
import { settleUiTask } from "./ui-tasks";

interface Task {
  kind: string;
  payload: any;
}

/** A fake panel: records each ui-task and answers it from `answer`. */
function fakePanel(answer: (task: Task) => unknown) {
  const tasks: Task[] = [];
  const post = (msg: any) => {
    const task = { kind: msg.kind, payload: msg.payload };
    tasks.push(task);
    queueMicrotask(() =>
      settleUiTask({ type: "ui-task-result", taskId: msg.taskId, result: answer(task) })
    );
  };
  return {
    tasks,
    deps: {
      post,
      decodeBase64: (s: string) => Uint8Array.from(Buffer.from(s, "base64")),
      encodeBase64: (b: Uint8Array) => Buffer.from(b).toString("base64"),
    },
  };
}

const b64 = (n: number) => Buffer.alloc(n, 1).toString("base64");
const info = { width: 400, height: 200, format: "png" };
const out = (width: number, height: number, format: string, n = 5) => ({
  bytes: new Uint8Array(n),
  width,
  height,
  format,
});

test("info asks the panel only for image-info and returns no image", async () => {
  const panel = fakePanel(() => info);
  const result = await processImage({ base64: b64(10), op: { info: true } }, panel.deps);
  expect(panel.tasks.map((t) => t.kind)).toEqual(["image-info"]);
  expect(result).toEqual({
    ...info,
    bytes: 10,
    original: { ...info, bytes: 10 },
  });
});

test("no requested work behaves as info", async () => {
  const panel = fakePanel(() => info);
  const result = await processImage({ base64: b64(10), op: {} }, panel.deps);
  expect(panel.tasks.length).toBe(1);
  expect(result.base64).toBeUndefined();
});

/** A source that sniffs as PNG; the panel's own result carries the decoded size. */
const PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]).toString("base64");
const GIF_B64 = Buffer.from([0x47, 0x49, 0x46, 0x38, 1, 2]).toString("base64");
const withSource = (o: ReturnType<typeof out>, w = 400, h = 200) => ({
  ...o,
  sourceWidth: w,
  sourceHeight: h,
});

test("resize is one resize-image task, with the original built from its result", async () => {
  const panel = fakePanel(() => withSource(out(100, 50, "png", 7)));
  const result = await processImage({ base64: PNG_B64, op: { maxSidePx: 100 } }, panel.deps);
  expect(panel.tasks.map((t) => t.kind)).toEqual(["resize-image"]);
  expect(panel.tasks[0].payload.opts).toMatchObject({ maxSidePx: 100, format: "png" });
  expect(result).toMatchObject({ width: 100, height: 50, format: "png", bytes: 7 });
  expect(result.base64).toBe(Buffer.alloc(7).toString("base64"));
  expect(result.original).toEqual({ width: 400, height: 200, format: "png", bytes: 8 });
});

test("a GIF source resizes to PNG unless a format is given, and original says gif", async () => {
  const panel = fakePanel(() => withSource(out(10, 5, "png")));
  const result = await processImage({ base64: GIF_B64, op: { width: 10 } }, panel.deps);
  expect(panel.tasks[0].payload.opts.format).toBe("png");
  expect(result.original.format).toBe("gif");
});

test("convert-only is one resize-image with just format and quality", async () => {
  const panel = fakePanel(() => withSource(out(400, 200, "webp")));
  await processImage({ base64: PNG_B64, op: { format: "webp", quality: 0.7 } }, panel.deps);
  expect(panel.tasks.map((t) => t.kind)).toEqual(["resize-image"]);
  expect(panel.tasks[0].payload.opts).toMatchObject({ format: "webp", quality: 0.7 });
});

test("crop alone is one crop-image call carrying the requested format", async () => {
  const panel = fakePanel(() => withSource(out(50, 40, "jpeg")));
  const crop = { x: 1, y: 2, width: 50, height: 40 };
  await processImage({ base64: PNG_B64, op: { crop, format: "jpeg" } }, panel.deps);
  expect(panel.tasks.map((t) => t.kind)).toEqual(["crop-image"]);
  expect(panel.tasks[0].payload).toMatchObject({ rect: crop, format: "jpeg" });
});

test("crop + resize is one resize-image task carrying the crop", async () => {
  const panel = fakePanel(() => withSource(out(25, 20, "jpeg")));
  const crop = { x: 0, y: 0, width: 50, height: 40 };
  await processImage({ base64: PNG_B64, op: { crop, maxSidePx: 25, quality: 0.8 } }, panel.deps);
  expect(panel.tasks.map((t) => t.kind)).toEqual(["resize-image"]);
  expect(panel.tasks[0].payload.opts).toMatchObject({
    crop,
    maxSidePx: 25,
    quality: 0.8,
    format: "png",
  });
});

test("a result over 64 MB is refused with the next step", async () => {
  const panel = fakePanel(() =>
    withSource({ ...out(400, 200, "png", 0), bytes: new Uint8Array(65 * 1024 * 1024) })
  );
  await expect(processImage({ base64: b64(4), op: { format: "png" } }, panel.deps)).rejects.toThrow(
    "Result is 65.0 MB, over the 64 MB limit. Use format jpeg or webp, or a smaller size."
  );
});

test("a panel error reaches the caller", async () => {
  const post = (msg: any) =>
    queueMicrotask(() =>
      settleUiTask({
        type: "ui-task-result",
        taskId: msg.taskId,
        error: "The image could not be decoded.",
      })
    );
  await expect(
    processImage(
      { base64: b64(4), op: { info: true } },
      { post, decodeBase64: () => new Uint8Array(1), encodeBase64: () => "" }
    )
  ).rejects.toThrow("could not be decoded");
});

test("a panel that never answers fails with the shared deadline message", async () => {
  await expect(
    processImage(
      { base64: b64(4), op: { info: true } },
      {
        post: () => {},
        decodeBase64: () => new Uint8Array(1),
        encodeBase64: () => "",
        deadlineMs: 20,
      }
    )
  ).rejects.toThrow(/took longer than .* smaller size/);
});

test("a step that starts after the deadline is not sent", async () => {
  let clock = 0;
  const panel = fakePanel(() => info);
  await expect(
    processImage(
      { base64: b64(4), op: { info: true } },
      { ...panel.deps, deadlineMs: 1000, now: () => (clock += 2000) }
    )
  ).rejects.toThrow(/took longer/);
  expect(panel.tasks).toEqual([]);
});
