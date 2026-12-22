import { describe, expect, test } from "bun:test";
import { RELAY_INSTRUCTIONS } from "./instructions";
import { RUN_SCRIPT_DESCRIPTION, registerTools } from "./tools";

/** Length of the run_script description before R-GUIDE-01, measured on main. */
const OLD_LENGTH = 3169;

describe("agent rules on connect", () => {
  test("a lost job's script must have ended before it is inspected and re-run", () => {
    expect(RELAY_INSTRUCTIONS).toContain(
      "before a re-run, make sure it ended and the open file is no copy, then inspect"
    );
  });

  test("a timed-out call is looked up before it is re-sent", () => {
    expect(RELAY_INSTRUCTIONS).toContain("before re-sending");
    expect(RELAY_INSTRUCTIONS).not.toContain("or re-send with the same requestKey");
  });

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

  describe("first sentences say where the relay is narrower", () => {
    const descriptions = new Map<string, string>();
    registerTools(
      {
        tool: (name: string, description: string) => descriptions.set(name, description),
      } as never,
      { listConnectedFiles: () => undefined } as never,
      0
    );
    /** Up to the first ". " that ends a sentence (a capital or a backtick follows). */
    const firstSentence = (name: string): string =>
      (descriptions.get(name) ?? "").split(/\.\s+(?=[A-Z`])/)[0];

    test("import_html_layers: design editor and a JSON file in the working directory", () => {
      const first = firstSentence("import_html_layers");
      expect(first).toMatch(/design editor/);
      expect(first).toMatch(/JSON file/);
      expect(first).toMatch(/working directory/);
    });

    test("generate_diagram says its progress may arrive only at the end", () => {
      expect(descriptions.get("generate_diagram")).toMatch(/progress .* only when drawing ends/);
    });

    test("generate_diagram: FigJam only and a Mermaid subset", () => {
      const first = firstSentence("generate_diagram");
      expect(first).toMatch(/FigJam (boards )?only/);
      expect(first).toMatch(/subset of Mermaid|Mermaid subset/);
    });
  });

  test("run_script description asks for requestKey", () => {
    expect(RUN_SCRIPT_DESCRIPTION).toMatch(/requestKey/);
    expect(RUN_SCRIPT_DESCRIPTION).toMatch(/creates? layers/);
    expect(RUN_SCRIPT_DESCRIPTION).toMatch(/Work incrementally/);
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
