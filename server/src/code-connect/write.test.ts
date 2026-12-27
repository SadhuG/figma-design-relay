import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tempDir } from "../testing/harness.js";
import { parseCodeConnect } from "./parse.js";
import { renderMappingFile, writeMapping } from "./write.js";

const url = (id: string) => `https://www.figma.com/design/AbC/DS?node-id=${id}`;
const mapping = (component: string, id: string, props: string[] = []) => ({
  component,
  importPath: `./${component.split(".")[0]}`,
  url: url(id),
  props,
});

describe("renderMappingFile", () => {
  test("imports the component's root, stubs each prop and can be read back", () => {
    const props = ["label", "aria-label", "Show icon"];
    const file = renderMappingFile(mapping("Icons.Search", "1-2", props));
    expect(file).toBe(`import figma from "@figma/code-connect";
import { Icons } from "./Icons";

figma.connect(Icons.Search, "${url("1-2")}", {
  props: {
    label: figma.string("label"),
    "aria-label": figma.string("aria-label"),
    "Show icon": figma.string("Show icon"),
  },
  example: (props) => <Icons.Search {...props} />,
});
`);
    const read = parseCodeConnect(file, "Icons.figma.tsx").mappings[0];
    expect(read).toMatchObject({ component: "Icons.Search", nodeId: "1:2", props });
  });

  test("leaves out an empty props block, and escapes the import path", () => {
    const file = renderMappingFile({ ...mapping("Divider", "3-4"), importPath: './we"ird' });
    expect(file).not.toContain("props:");
    expect(file).toContain('from "./we\\"ird";');
  });
});

describe("writeMapping", () => {
  const dir = tempDir();
  const outside = tempDir();
  const write = (file: string, ...args: Parameters<typeof mapping>) =>
    writeMapping(dir.path, { ...mapping(...args), file });
  const read = (file: string) => readFile(dir.file(file), "utf8");

  test("creates a file, then extends it, importing each component once", async () => {
    const file = "ui/Button.figma.tsx";
    expect(await write(file, "Button", "1-2")).toEqual({ file, created: true });
    expect(await write(file, "IconButton.Small", "5-6")).toEqual({ file, created: false });
    await write(file, "IconButton.Large", "7-8");
    const source = await read(file);
    expect(source.match(/^import .*/gm)).toEqual([
      'import figma from "@figma/code-connect";',
      'import { Button } from "./Button";',
      'import { IconButton } from "./IconButton";',
    ]);
    const { mappings, errors } = parseCodeConnect(source, file);
    expect(errors).toEqual([]);
    expect(mappings.map(({ component, importPath }) => [component, importPath])).toEqual([
      ["Button", "ui/Button"],
      ["IconButton.Small", "ui/IconButton"],
      ["IconButton.Large", "ui/IconButton"],
    ]);
  });

  test("adds the import after a multi-line one, or at the top when there is none", async () => {
    await writeFile(
      dir.file("Multi.figma.tsx"),
      `import {\n  Card,\n  CardProps,\n} from "./Card";\n\nfigma.connect(Card, "${url("10-1")}");\n`
    );
    await write("Multi.figma.tsx", "Chip", "10-2");
    const source = await read("Multi.figma.tsx");
    expect(source).toContain('} from "./Card";\nimport { Chip } from "./Chip";\n\nfigma');
    await writeFile(dir.file("Bare.figma.tsx"), `figma.connect(A, "${url("11-1")}");\n`);
    await write("Bare.figma.tsx", "Chip", "11-2");
    expect(await read("Bare.figma.tsx")).toStartWith('import { Chip } from "./Chip";\nfigma');
  });

  test("refuses a node mapped anywhere in the workspace", async () => {
    await write("Once.figma.tsx", "Once", "20-1");
    await expect(write("else/Dup.figma.tsx", "Dup", "20:1")).rejects.toThrow(
      /already mapped to Once in Once\.figma\.tsx/
    );
    expect(existsSync(dir.file("else"))).toBe(false);
  });

  test("refuses a path outside, a non-JSX file, or one with calls it can't read", async () => {
    await expect(write("../x.figma.tsx", "A", "30-1")).rejects.toThrow(/outside the MCP server/);
    await expect(write("A.figma.ts", "A", "30-1")).rejects.toThrow(/\.figma\.tsx/);
    await writeFile(dir.file("Bad.figma.tsx"), "figma.connect(X, notAUrl);");
    await expect(write("Bad.figma.tsx", "A", "30-1")).rejects.toThrow(/could not read/);
    expect(await read("Bad.figma.tsx")).toBe("figma.connect(X, notAUrl);");
  });

  // Reading a dangling link fails, so it looks new, and a plain write would follow it out.
  test("refuses a link as the target", async () => {
    await mkdir(dir.file("target"));
    await symlink(dir.file("target"), dir.file("Link.figma.tsx"), "junction");
    await expect(write("Link.figma.tsx", "A", "40-1")).rejects.toThrow(/is a link/);
    // Outside, it doesn't say whether the path is one.
    await symlink(dir.file("target"), outside.file("Link.figma.tsx"), "junction");
    const beyond = write(outside.file("Link.figma.tsx"), "A", "40-1");
    await expect(beyond).rejects.toThrow(/outside the MCP server/);
    await symlink(outside.path, dir.file("way-out"), "junction");
    const through = write("way-out/Link.figma.tsx", "A", "40-1");
    await expect(through).rejects.toThrow(/outside the MCP server/);
  });
});
