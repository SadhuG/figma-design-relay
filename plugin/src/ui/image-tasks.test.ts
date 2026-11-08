import { expect, test } from "bun:test";
import { createTaskQueue } from "./image-tasks";

test("the second task starts only after the first settles", async () => {
  const log: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const queue = createTaskQueue(async (kind: string) => {
    log.push(`start ${kind}`);
    if (kind === "a") await gate;
    log.push(`end ${kind}`);
    return kind;
  });
  const a = queue("a", {});
  const b = queue("b", {});
  await Bun.sleep(5);
  expect(log).toEqual(["start a"]);
  release();
  expect(await a).toBe("a");
  expect(await b).toBe("b");
  expect(log).toEqual(["start a", "end a", "start b", "end b"]);
});

test("a rejected task does not stop the next one", async () => {
  const queue = createTaskQueue(async (kind: string) => {
    if (kind === "bad") throw new Error("boom");
    return kind;
  });
  const bad = queue("bad", {});
  const good = queue("good", {});
  await expect(bad).rejects.toThrow("boom");
  expect(await good).toBe("good");
});
