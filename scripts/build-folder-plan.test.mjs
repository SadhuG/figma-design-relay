import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The folder-plan generator lives with the docs but is tested here, where CI runs script tests.
const GENERATOR = join(
  import.meta.dir,
  "..",
  "docs",
  "superpowers",
  "_src",
  "build-folder-plan.mjs"
);

let folder;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "folder-plan-"));
  // Every folder plan has at least one phase file beside its overview.
  writeFileSync(
    join(folder, "01-first.md"),
    "# Phase 1: First\n\n[Overview](00-overview.md)\n\n## Goal\n\nA phase.\n"
  );
});
afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

/** Writes an overview: the given lines, then the Phases table every folder plan has. */
const overview = (lines) =>
  writeFileSync(
    join(folder, "00-overview.md"),
    [
      ...lines,
      "",
      "## Phases",
      "",
      "| #   | Phase                    | Summary  | Release | Status      |",
      "| --- | ------------------------ | -------- | ------- | ----------- |",
      "| 1   | [First](01-first.md)     | A phase. | 1       | not started |",
      "",
    ].join("\n")
  );

/** Runs the generator on the temp folder, stopping it if it has not finished in 10 s. */
const build = () =>
  spawnSync(process.execPath, [GENERATOR, folder], { encoding: "utf8", timeout: 10_000 });

// A heading deeper than "###" matched no branch, and the paragraph reader stopped at "#"
// without consuming the line, so the generator looped forever.
test("headings from #### to ###### render, and the generator finishes", () => {
  overview([
    "# Test plan: overview",
    "",
    "## Notes",
    "",
    "#### Fourth level",
    "",
    "##### Fifth level",
    "",
    "###### Sixth level",
    "",
    "A paragraph after them.",
  ]);
  const run = build();
  expect(run.error).toBeUndefined();
  expect(run.status).toBe(0);
  const html = readFileSync(join(folder, "00-overview.html"), "utf8");
  expect(html).toContain("<h4>Fourth level</h4>");
  expect(html).toContain("<h5>Fifth level</h5>");
  expect(html).toContain("<h6>Sixth level</h6>");
  expect(html).toContain("A paragraph after them.");
}, 20_000);

// Whatever a line starts with, the reader must move past it: a line it cannot place becomes a
// paragraph of its own rather than stalling the loop.
test("a line no block recognises still advances the reader", () => {
  overview(["# Test plan: overview", "", "## Notes", "", "#hashtag-like line", "", "Done."]);
  const run = build();
  expect(run.error).toBeUndefined();
  expect(run.status).toBe(0);
  const html = readFileSync(join(folder, "00-overview.html"), "utf8");
  expect(html).toContain("#hashtag-like line");
  expect(html).toContain("Done.");
}, 20_000);

// The phase table is read from the "## Phases" section only: a later section's table, even one
// with a single column, is ordinary content and never parsed as phase rows.
test("a table after the Phases section is not read as phase rows", () => {
  overview(["# Test plan: overview"]);
  const path = join(folder, "00-overview.md");
  writeFileSync(
    path,
    readFileSync(path, "utf8") +
      ["## Notes", "", "| Note |", "| ---- |", "| later table |", ""].join("\n")
  );
  const run = build();
  expect(run.error).toBeUndefined();
  expect(run.status).toBe(0);
  const html = readFileSync(join(folder, "00-overview.html"), "utf8");
  expect(html).toContain("later table");
}, 20_000);

// A "#" line inside fenced code is not a heading, so it never ends the Phases section early.
test("a fenced # line inside the Phases section keeps the phase rows", () => {
  writeFileSync(
    join(folder, "00-overview.md"),
    [
      "# Test plan: overview",
      "",
      "## Phases",
      "",
      "```sh",
      "# Example comment",
      "```",
      "",
      "| #   | Phase                    | Summary  | Release | Status      |",
      "| --- | ------------------------ | -------- | ------- | ----------- |",
      "| 1   | [First](01-first.md)     | A phase. | 1       | not started |",
      "",
    ].join("\n")
  );
  const run = build();
  expect(run.error).toBeUndefined();
  expect(run.status).toBe(0);
  // The phase row is read: the phase page links back with the phase list's title.
  const html = readFileSync(join(folder, "00-overview.html"), "utf8");
  expect(html).toContain("01-first.html");
}, 20_000);

const PHASE_TABLE = [
  "| #   | Phase                    | Summary  | Release | Status      |",
  "| --- | ------------------------ | -------- | ------- | ----------- |",
  "| 1   | [First](01-first.md)     | A phase. | 1       | not started |",
];

// Fenced examples anywhere in the overview are skipped whole: a "~~~" inside a backtick fence
// does not close it, and "#", "|" and "## Phases" lines inside a fence are never structure.
test.each([
  [
    "a ~~~ line inside a backtick fence",
    ["## Phases", "", "```md", "~~~", "# not a heading", "```", "", ...PHASE_TABLE],
  ],
  [
    "a fenced example with # and | lines after the table",
    ["## Phases", "", ...PHASE_TABLE, "", "```text", "# Example output", "| example |", "```"],
  ],
  [
    "a fenced ## Phases line before the real section",
    ["## Example", "", "```md", "## Phases", "| x |", "```", "", "## Phases", "", ...PHASE_TABLE],
  ],
  [
    "a four-space-indented ``` line (indented code, not a fence) before the section",
    ["## Example", "", "    ```md", "    literal", "", "## Phases", "", ...PHASE_TABLE],
  ],
])(
  "%s keeps the phase rows and the generator finishes",
  (_, body) => {
    writeFileSync(
      join(folder, "00-overview.md"),
      ["# Test plan: overview", "", ...body, ""].join("\n")
    );
    const run = build();
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(0);
    expect(readFileSync(join(folder, "00-overview.html"), "utf8")).toContain("01-first.html");
  },
  20_000
);

// A markdown file the Phases table does not list (notes beside the plan) is no page: listed
// in nav or pagers it crashed the generator on its missing row.
test("a plan file missing from the Phases table is skipped, not paged to", () => {
  overview(["# Test plan: overview", "", "## Notes", "", "Some notes."]);
  writeFileSync(join(folder, "00a-notes.md"), "# Notes\n\nNot a phase.\n");
  writeFileSync(join(folder, "02-later-notes.md"), "# Later notes\n\nNot a phase either.\n");
  const run = build();
  expect(run.error).toBeUndefined();
  expect(run.status).toBe(0);
  expect(run.stdout).toContain("skipped 00a-notes.md (not in the Phases table)");
  expect(run.stdout).toContain("skipped 02-later-notes.md (not in the Phases table)");
  const overviewHtml = readFileSync(join(folder, "00-overview.html"), "utf8");
  const phaseHtml = readFileSync(join(folder, "01-first.html"), "utf8");
  for (const html of [overviewHtml, phaseHtml]) {
    expect(html).not.toContain("00a-notes.html");
    expect(html).not.toContain("02-later-notes.html");
  }
  expect(overviewHtml).toContain('href="01-first.html"');
}, 20_000);

// A file with no number (notes.md) was filtered out before the report, so it vanished silently.
test("an unnumbered markdown file is reported as skipped too", () => {
  overview(["# Test plan: overview", "", "## Notes", "", "Some notes."]);
  writeFileSync(join(folder, "notes.md"), "# Notes\n\nNot a phase.\n");
  const run = build();
  expect(run.error).toBeUndefined();
  expect(run.status).toBe(0);
  expect(run.stdout).toContain("skipped notes.md (not in the Phases table)");
  expect(run.stdout).not.toContain("skipped 00-overview.md");
  expect(run.stdout).not.toContain("skipped 01-first.md");
}, 20_000);

// A link to a record that exists only as Markdown pointed at a page nobody builds.
test("a link follows a file to its page only where there is one", () => {
  for (const name of ["record.md", "02-later.md", "paged.md", "paged.html"])
    writeFileSync(join(folder, name), "x");
  overview([
    "# Test plan: overview",
    "",
    "[a](record.md#top) [b](paged.md) [c](01-first.md) [d](./01-first.md) [e](00-overview.md) [f](./02-later.md)",
  ]);
  expect(build().status).toBe(0);
  const html = readFileSync(join(folder, "00-overview.html"), "utf8");
  for (const [text, href] of [
    ["a", "record.md#top"],
    ["b", "paged.html"],
    ["c", "01-first.html"],
    ["d", "./01-first.html"],
    ["e", "00-overview.html"],
    ["f", "./02-later.md"],
  ]) {
    expect(html).toContain(`<a href="${href}">${text}</a>`);
  }
}, 20_000);
