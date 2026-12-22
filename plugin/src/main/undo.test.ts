import { describe, expect, test } from "bun:test";
import { isEditingRequest, safeCommit, withUndoStep } from "./undo";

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
      "figma",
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
        "figma",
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
      "figma",
      async () => "ok",
      () => commits++
    );
    expect(result).toBe("ok");
    expect(commits).toBe(0);
  });

  // A refused call has nothing to record, and a commit from it would split
  // another call's undo step if one were running.
  test("a call the editor refuses never commits", async () => {
    let commits = 0;
    const result = await withUndoStep(
      "create_sticky",
      "figma",
      async () => "refused",
      () => commits++
    );
    expect(result).toBe("refused");
    expect(commits).toBe(0);
  });

  test("an editing call in Dev Mode never commits", async () => {
    let commits = 0;
    await withUndoStep(
      "create_frame",
      "dev",
      async () => "refused",
      () => commits++
    );
    expect(commits).toBe(0);
  });

  test("the same call commits in the editor that runs it", async () => {
    let commits = 0;
    await withUndoStep(
      "create_sticky",
      "figjam",
      async () => "ok",
      () => commits++
    );
    expect(commits).toBe(2);
  });
});

describe("withUndoStep when commit throws", () => {
  const boom = () => {
    throw new Error("commit failed");
  };
  const quiet = () => {};

  test("commits that throw do not replace the result", async () => {
    const result = await withUndoStep("run_script", "figma", async () => 42, boom, quiet);
    expect(result).toBe(42);
  });

  test("commits that throw do not replace run's own error", async () => {
    await expect(
      withUndoStep(
        "run_script",
        "figma",
        async () => {
          throw new Error("own");
        },
        boom,
        quiet
      )
    ).rejects.toThrow("own");
  });
});

describe("safeCommit", () => {
  test("Dev Mode makes no commit", () => {
    let commits = 0;
    safeCommit("dev", () => commits++)();
    expect(commits).toBe(0);
  });

  test("other editors commit", () => {
    let commits = 0;
    safeCommit("figma", () => commits++)();
    expect(commits).toBe(1);
  });
});

describe("isEditingRequest with params", () => {
  test("script_helpers list is a read; save and delete edit", () => {
    expect(isEditingRequest("script_helpers", { action: "list" })).toBe(false);
    expect(isEditingRequest("script_helpers", { action: "save" })).toBe(true);
    expect(isEditingRequest("script_helpers", { action: "delete" })).toBe(true);
    expect(isEditingRequest("script_helpers")).toBe(true);
  });

  test("file_notes read is not an edit; append and replace are", () => {
    expect(isEditingRequest("file_notes", { action: "read" })).toBe(false);
    expect(isEditingRequest("file_notes", { action: "append" })).toBe(true);
    expect(isEditingRequest("file_notes", { action: "replace" })).toBe(true);
    expect(isEditingRequest("file_notes")).toBe(true);
  });

  test("a list takes no undo step", async () => {
    const commits: string[] = [];
    await withUndoStep(
      "script_helpers",
      "figma",
      async () => 1,
      () => commits.push("c"),
      undefined,
      {
        action: "list",
      }
    );
    expect(commits).toEqual([]);
  });
});
