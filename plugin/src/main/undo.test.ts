import { describe, expect, test } from "bun:test";
import { isEditingRequest, withUndoStep } from "./undo";

describe("isEditingRequest", () => {
  test("run_script and create_frame are editing", () => {
    expect(isEditingRequest("run_script")).toBe(true);
    expect(isEditingRequest("create_frame")).toBe(true);
  });

  test("get_node and get_prototype_connections are not", () => {
    expect(isEditingRequest("get_node")).toBe(false);
    expect(isEditingRequest("get_prototype_connections")).toBe(false);
  });
});

describe("withUndoStep", () => {
  test("editing call commits before and after", async () => {
    const log: string[] = [];
    const result = await withUndoStep(
      "run_script",
      async () => {
        log.push("run");
        return 42;
      },
      () => log.push("commit")
    );
    expect(result).toBe(42);
    expect(log).toEqual(["commit", "run", "commit"]);
  });

  test("failed call still commits after", async () => {
    const log: string[] = [];
    await expect(
      withUndoStep(
        "create_frame",
        async () => {
          log.push("run");
          throw new Error("boom");
        },
        () => log.push("commit")
      )
    ).rejects.toThrow("boom");
    expect(log).toEqual(["commit", "run", "commit"]);
  });

  test("read call never commits", async () => {
    let commits = 0;
    const result = await withUndoStep(
      "get_node",
      async () => "ok",
      () => commits++
    );
    expect(result).toBe("ok");
    expect(commits).toBe(0);
  });
});
