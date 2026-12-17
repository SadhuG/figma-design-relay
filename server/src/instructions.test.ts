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
      "still be running",
      "docs/guides/agent-guide.md",
      "minimised",
    ]) {
      expect(RELAY_INSTRUCTIONS).toContain(phrase);
    }
  });

  test("instructions say a same-name copy can take a key, so ask the user", () => {
    // list_files lists connected plugins, not every open file.
    expect(RELAY_INSTRUCTIONS).toContain("whose relay plugin is connected");
    expect(RELAY_INSTRUCTIONS).toContain("can take that file's key");
    expect(RELAY_INSTRUCTIONS).toContain(
      "ask the user which file is open and that no copy of it is"
    );
  });

  test("run_script description carries the four speed rules", () => {
    expect(RUN_SCRIPT_DESCRIPTION).toMatch(/still runs? in Figma/);
    expect(RUN_SCRIPT_DESCRIPTION).toMatch(/load .*fonts? once/i);
    expect(RUN_SCRIPT_DESCRIPTION).toMatch(/do not await .* loop/i);
    expect(RUN_SCRIPT_DESCRIPTION).toMatch(/create_image/);
    expect(RUN_SCRIPT_DESCRIPTION.length).toBeGreaterThanOrEqual(OLD_LENGTH * 0.85);
    expect(RUN_SCRIPT_DESCRIPTION.length).toBeLessThanOrEqual(OLD_LENGTH * 1.15);
  });

  // Where the relay is narrower, the first sentence says so (server rules), and the
  // description never promises the whole Plugin API.
  test("run_script's first sentence states its restricted scope", () => {
    const [first] = RUN_SCRIPT_DESCRIPTION.split(/(?<=\.)\s/);
    expect(first).toMatch(/restricted/i);
    expect(first).toMatch(/dynamic-page/);
    expect(first).toMatch(/no network/i);
    expect(first).toMatch(/no rollback/i);
    expect(RUN_SCRIPT_DESCRIPTION).not.toMatch(/anything the Plugin API can do/i);
  });
});
