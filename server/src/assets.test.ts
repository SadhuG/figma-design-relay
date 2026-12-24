import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { exportAssets, findExportableNodes } from "./assets.js";
import type { SerializedNode } from "./codegen/tokens.js";
import { fakeNode, tempDir } from "./testing/harness.js";

let nextId = 0;
const node = (type: string, children?: SerializedNode[], id = `0:${nextId++}`) =>
  ({ id, name: "n", type, ...(children && { children }) }) as SerializedNode;
const image = (type: string, children?: SerializedNode[], id?: string) => ({
  ...node(type, children, id),
  styles: { fills: [{ type: "IMAGE" }] },
});

test.each<[string, SerializedNode, string[]]>([
  ["a plain frame", node("FRAME"), []],
  ["a frame of plain shapes", node("FRAME", [node("RECTANGLE"), node("ELLIPSE")]), []],
  ["a vector", node("FRAME", [node("VECTOR", undefined, "v"), node("TEXT")]), ["v"]],
  ["an image leaf", node("FRAME", [image("RECTANGLE", undefined, "photo")]), ["photo"]],
  [
    "an image-filled container is walked into",
    image("FRAME", [node("TEXT"), node("VECTOR", undefined, "play")], "hero"),
    ["play"],
  ],
  ...["GROUP", "FRAME", "INSTANCE", "COMPONENT"].map((type): [string, SerializedNode, string[]] => [
    `a ${type} of vectors and shapes, nested ones too, is one icon`,
    node("INSTANCE", [
      node("TEXT"),
      node(type, [node("ELLIPSE"), node("GROUP", [node("RECTANGLE"), node("VECTOR")])], "icon"),
    ]),
    ["icon"],
  ]),
])("exportable nodes: %s", (_name, tree, ids) => {
  expect(findExportableNodes(tree)).toEqual(ids);
});

describe("exportAssets", () => {
  const dir = tempDir({ chdir: true });
  const outside = tempDir();
  const svg = "<svg/>";
  const base64 = Buffer.from(svg).toString("base64");
  const node = fakeNode(({ nodeIds = [] }) => ({
    data: { exports: nodeIds.map((nodeId) => ({ nodeId, nodeName: "icon/search", base64 })) },
  }));

  test("writes one file per node, named so that ids can't collide", async () => {
    const records = await exportAssets(node, ["1:234", "12:34"], "assets");
    expect(records[0]).toEqual({
      nodeId: "1:234",
      nodeName: "icon/search",
      file: "assets/icon-search-1-234.svg",
      format: "SVG",
      bytes: svg.length,
    });
    expect(records[1].file).toBe("assets/icon-search-12-34.svg");
    for (const { file } of records) expect(await readFile(dir.file(file), "utf8")).toBe(svg);
  });

  test("refuses a folder outside the workspace before creating anything", async () => {
    await symlink(outside.path, dir.file("link"), "junction");
    const beside = `../${path.basename(dir.path)}-leak`;
    for (const folder of [beside, "link/assets"]) {
      await expect(exportAssets(node, ["1:2"], folder)).rejects.toThrow(/outside the MCP server/);
    }
    expect(existsSync(beside)).toBe(false);
    expect(existsSync(outside.file("assets"))).toBe(false);
  });

  test("never writes through a link at the asset's own name, dangling or not", async () => {
    await writeFile(outside.file("kept.svg"), "private");
    await mkdir(dir.file("links"));
    for (const [nodeId, target] of [
      ["1:1", "kept.svg"],
      ["1:2", "gone.svg"],
    ]) {
      const name = `links/icon-search-${nodeId.replace(":", "-")}.svg`;
      await symlink(outside.file(target), dir.file(name), "junction");
      await expect(exportAssets(node, [nodeId], "links")).rejects.toThrow(/outside|link/);
    }
    expect(await readFile(outside.file("kept.svg"), "utf8")).toBe("private");
    expect(existsSync(outside.file("gone.svg"))).toBe(false);
  });
});
