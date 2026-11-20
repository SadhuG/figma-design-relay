import { expect, test } from "bun:test";
import { CAPABILITIES } from "../../plugin/src/main/capabilities";
import { isEditingRequest } from "../../plugin/src/main/undo";
import { EDITING_REQUESTS, isEditingRequestType } from "./editing.js";

// The bridge refuses to send an edit to a file it only assumes is the one the caller meant.
// It must call "editing" exactly what the plugin's capability table does.
test("the server's editing requests match the plugin's capability table", () => {
  const plugin = Object.keys(CAPABILITIES).filter(isEditingRequest).sort();
  expect([...EDITING_REQUESTS].sort()).toEqual(plugin);
});

test("reads are not editing requests", () => {
  expect(isEditingRequestType("get_node")).toBe(false);
  expect(isEditingRequestType("get_screenshot")).toBe(false);
  expect(isEditingRequestType("create_text")).toBe(true);
  expect(isEditingRequestType("run_script")).toBe(true);
});
