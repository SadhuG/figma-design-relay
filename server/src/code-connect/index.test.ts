import { beforeAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import type { SerializedNode } from "../codegen/tokens.js";
import { tempDir } from "../testing/harness.js";
import {
  buildCodeConnectIndex,
  mappingsForTree,
  selectMappings,
  type CodeConnectIndex,
} from "./index.js";

const dir = tempDir();
const [A, Z] = ["AbC", "Zed"];
let index: CodeConnectIndex;

beforeAll(async () => {
  await mkdir(dir.file("ui"));
  const connect = (name: string, key: string, id: string) =>
    `figma.connect(${name}, "https://figma.com/design/${key}/DS?node-id=${id}");\n`;
  await writeFile(dir.file("ui/Button.figma.tsx"), connect("Button", A, "1-2"));
  await writeFile(
    dir.file("ui/Card.figma.tsx"),
    connect("Card", Z, "1-2") + connect("Badge", Z, "5-6")
  );
  await writeFile(dir.file("ui/Broken.figma.ts"), "figma.connect(Broken, notAUrl);");
  index = await buildCodeConnectIndex(dir.path);
});

test("the index holds every mapping it could read and names the file it could not", () => {
  expect(index.mappings.map(({ component }) => component)).toEqual(["Button", "Card", "Badge"]);
  expect(index.filesScanned).toBe(3);
  expect(index.errors).toHaveLength(1);
  expect(index.errors[0]).toContain("ui/Broken.figma.ts");
});

test("lookup is scoped by file key, or needs a unique id without one", () => {
  const cases = [
    ["1:2", A, "Button"],
    ["1:2", Z, "Card"],
    ["5:6", A, undefined],
    ["5:6", undefined, "Badge"],
    ["1:2", undefined, undefined],
    ["9:9", undefined, undefined],
  ] as const;
  for (const [id, key, component] of cases) {
    expect(index.lookup(id, key)?.component).toBe(component as string);
  }
});

describe("mappingsForTree", () => {
  const instance = (id: string, mainComponent: object) => ({
    id,
    name: id,
    type: "INSTANCE",
    design: { mainComponent: { name: "M", ...mainComponent } },
  });
  const tree = {
    id: "10:1",
    name: "Screen",
    type: "FRAME",
    children: [
      instance("10:2", { id: "5:6", setId: "1:2" }),
      instance("10:3", { id: "5:6" }),
      instance("10:4", { id: "7:7" }),
      { id: "1:2", name: "Set", type: "COMPONENT_SET" },
      { id: "5:6", name: "A frame", type: "FRAME" },
    ],
  } as unknown as SerializedNode;
  const names = (key: string) =>
    Object.entries(mappingsForTree(tree, index, key)).map(([id, { component }]) => [id, component]);

  test("maps instances through their set, then their component, and components by id", () => {
    expect(Object.fromEntries(names(A))).toEqual({ "10:2": "Button", "1:2": "Button" });
    expect(Object.fromEntries(names(Z))).toEqual({
      "10:2": "Card",
      "10:3": "Badge",
      "1:2": "Card",
    });
  });
});

test("selectMappings tells unmapped ids from ones mapped in several files", () => {
  const scoped = selectMappings(index, ["1:2", "9:9"], A);
  expect(scoped).toEqual({ mappings: [index.mappings[0]], unmapped: ["9:9"] });
  const open = selectMappings(index, ["1:2", "5:6"]);
  expect(open.mappings).toEqual([index.mappings[2]]);
  expect(open.unmapped).toEqual([]);
  expect(open.ambiguous).toEqual({ "1:2": index.mappings.slice(0, 2) });
});
