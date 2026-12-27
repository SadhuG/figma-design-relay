import { describe, expect, test } from "bun:test";
import { parseCodeConnect, parseFigmaUrl } from "./parse.js";

const url = (id: string) => `"https://figma.com/design/K/D?node-id=${id}"`;
const parse = (source: string, file = "src/ui/Button.figma.tsx") => parseCodeConnect(source, file);

test("parseFigmaUrl reads the file key and node id of a Figma design URL only", () => {
  const cases = [
    ["https://www.figma.com/design/AbC123/DS?node-id=1-2&t=xyz", "1:2"],
    ["https://figma.com/file/AbC123/DS?node-id=10-20", "10:20"],
    ["https://figma.com/design/AbC123/DS?node-id=1:2", "1:2"],
    ["https://www.figma.com/design/AbC123/DS", null],
    ["https://example.com/design/AbC123?node-id=1-2", null],
    ["Button", null],
  ] as const;
  for (const [text, nodeId] of cases) {
    expect(parseFigmaUrl(text)).toEqual(nodeId && { fileKey: "AbC123", nodeId });
  }
});

test("reads every call with its component, target, props and import", () => {
  const { mappings, errors } = parse(`
import { ButtonGroup } from "./group";
import { Button } from "./Button";
import * as Icons from "@acme/icons";

// figma.connect(Ignored, ${url("9-9")})
/* figma.connect(Ignored, ${url("8-8")}) */
figma.connect(Button, ${url("1-2")}, {
  props: {
    label: figma.string("Label"),
    variant: figma.enum("Variant", { Primary: "primary" }),
  },
  example: (props) => <Button {...props} />,
});
figma.connect(Icons.Search, ${url("3-4")});
figma.connect<Props>(Local, ${url("5-6")});`);
  expect(errors).toEqual([]);
  const common = { fileKey: "K", source: "src/ui/Button.figma.tsx" };
  expect(mappings.map(({ component }) => component)).toEqual(["Button", "Icons.Search", "Local"]);
  expect(mappings[0]).toMatchObject({
    ...common,
    nodeId: "1:2",
    props: ["label", "variant"],
    importPath: "src/ui/Button",
  });
  expect(mappings[1]).toMatchObject({ nodeId: "3:4", props: [], importPath: "@acme/icons" });
  expect(mappings[2].importPath).toBeUndefined();
});

describe("a call that can't be read is reported, naming the file", () => {
  const cases = {
    "a url held in a variable": "figma.connect(Button, someUrlVariable);",
    "an unterminated call": `figma.connect(Button, ${url("1-2")}`,
    "a quote inside a regex literal": `const q = /"/;\nfigma.connect(B, ${url("2-2")});\n`,
  };
  for (const [name, source] of Object.entries(cases)) {
    test(name, () => {
      const { mappings, errors } = parse(source);
      expect(mappings).toEqual([]);
      expect(errors[0]).toContain("src/ui/Button.figma.tsx");
    });
  }

  test("apostrophes in JSX text, which can hide the calls after them", () => {
    const dont = (id: string) => `figma.connect(A, ${url(id)}, { example: () => <A>Don't</A> });\n`;
    const rest = `figma.connect(B, ${url("2-2")});\n`;
    expect(parse(dont("1-1") + rest).errors[0]).toMatch(/rest of the file/);
    const paired = parse(dont("1-1") + rest + dont("3-3"));
    expect(paired.mappings.length === 3 || paired.errors.length > 0).toBe(true);
  });
});
