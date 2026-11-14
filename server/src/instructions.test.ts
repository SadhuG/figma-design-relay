import { describe, expect, test } from "bun:test";
import { RELAY_INSTRUCTIONS } from "./instructions";
import { RUN_SCRIPT_DESCRIPTION } from "./tools";

/** Length of the run_script description before R-GUIDE-01, measured on main. */
const OLD_LENGTH = 3169;

describe("agent rules on connect", () => {
  test("instructions stay under 2500 characters", () => {
    expect(RELAY_INSTRUCTIONS.length).toBeLessThanOrEqual(2500);
  });

  test("instructions name the core rules", () => {
    for (const phrase of [
      "list_files",
      "check_layout",
      "fonts",
      "create_image",
      "save_screenshots",
      "load fonts once",
      "still running",
      "docs/guides/agent-guide.md",
      "minimised",
    ]) {
      expect(RELAY_INSTRUCTIONS).toContain(phrase);
    }
  });

  test("file_notes is read only when list_files shows notes, not on every session", () => {
    const line = RELAY_INSTRUCTIONS.split("\n").find((l) => l.includes("file_notes"));
    expect(line).toBeDefined();
    expect(line).toContain("hasNotes: true");
    expect(line).not.toMatch(/read the file's notes before you start/);
  });

  test("run_script description carries the four speed rules", () => {
    expect(RUN_SCRIPT_DESCRIPTION).toMatch(/still runs? in Figma/);
    expect(RUN_SCRIPT_DESCRIPTION).toMatch(/load .*fonts? once/i);
    expect(RUN_SCRIPT_DESCRIPTION).toMatch(/do not await .* loop/i);
    expect(RUN_SCRIPT_DESCRIPTION).toMatch(/create_image/);
    expect(RUN_SCRIPT_DESCRIPTION.length).toBeGreaterThanOrEqual(OLD_LENGTH * 0.85);
    expect(RUN_SCRIPT_DESCRIPTION.length).toBeLessThanOrEqual(OLD_LENGTH * 1.15);
  });

  test("run_script description asks for requestKey", () => {
    expect(RUN_SCRIPT_DESCRIPTION).toMatch(/requestKey/);
    expect(RUN_SCRIPT_DESCRIPTION).toMatch(/creates? layers/);
    expect(RUN_SCRIPT_DESCRIPTION).toMatch(/Work incrementally/);
  });
});
