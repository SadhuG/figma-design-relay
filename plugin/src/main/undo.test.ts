import { describe, expect, test } from "bun:test";
import type { EditorType } from "./capabilities";
import { isEditingRequest, withUndoStep } from "./undo";

test("writes are editing requests; reads, and the read actions of two tools, are not", () => {
  const editing: Array<[type: string, action: string | undefined, expected: boolean]> = [
    ["run_script", undefined, true],
    ["create_frame", undefined, true],
    ["get_node", undefined, false],
    ["get_prototype_connections", undefined, false],
    ["script_helpers", "list", false],
    ["script_helpers", "save", true],
    ["script_helpers", undefined, true],
    ["file_notes", "read", false],
    ["file_notes", "append", true],
  ];
  for (const [type, action, expected] of editing) {
    expect([type, action, isEditingRequest(type, action ? { action } : undefined)]).toEqual([
      type,
      action,
      expected,
    ]);
  }
});

describe("withUndoStep", () => {
  /** What happened, in order, for one request. */
  const log = async (
    type: string,
    editor: EditorType,
    action?: string,
    broken?: "run" | "commit"
  ) => {
    const seen: string[] = [];
    const step = (name: string, breaks: string) => {
      seen.push(name);
      if (broken === breaks) throw new Error(name);
      return 42;
    };
    const run = async () => step("run", "run");
    const commit = () => void step("commit", "commit");
    const result = await withUndoStep(type, action ? { action } : {}, editor, run, commit).catch(
      (error: Error) => error.message
    );
    return [...seen, result];
  };

  test("an edit commits before and after, also when it fails or a commit throws", async () => {
    expect(await log("run_script", "figma")).toEqual(["commit", "run", "commit", 42]);
    expect(await log("create_sticky", "figjam")).toEqual(["commit", "run", "commit", 42]);
    expect(await log("run_script", "figma", "", "run")).toEqual(["commit", "run", "commit", "run"]);
    expect(await log("run_script", "figma", "", "commit")).toEqual(["commit", "run", "commit", 42]);
  });

  // A commit from a read or a refused call would split another call's undo step.
  test("a read and a call the editor refuses never commit", async () => {
    expect(await log("get_node", "figma")).toEqual(["run", 42]);
    expect(await log("script_helpers", "figma", "list")).toEqual(["run", 42]);
    expect(await log("create_sticky", "figma")).toEqual(["run", 42]);
    expect(await log("create_frame", "dev")).toEqual(["run", 42]);
  });
});
