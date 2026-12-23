import { expect, test } from "bun:test";
import { getLayoutTree } from "./layout-tree";

const page = { id: "2:0", type: "PAGE", parent: null };
const box = { x: 10, y: 20, width: 30, height: 40 };
const layer = (id: string, extra: object = {}) => ({
  ...{ id, name: id, type: "RECTANGLE", parent: page, visible: true, width: 30, height: 40 },
  absoluteTransform: "transform",
  absoluteBoundingBox: box,
  ...extra,
});
const capture = (root: unknown, maxNodes = 2000) =>
  getLayoutTree("3:0", maxNodes, {
    getNodeByIdAsync: async () => root,
    root: { name: "Test document" },
  } as never);

test("lists absolute geometry, hidden layers included, with the page they are on", async () => {
  const root = layer("3:0", { clipsContent: true, children: [layer("3:1", { visible: false })] });
  const tree = await capture(root);
  expect(tree).toMatchObject({
    fileKey: null,
    fileName: "Test document",
    pageId: "2:0",
    rootId: "3:0",
    truncated: false,
    atomicWithScreenshot: false,
    capture: { window: box },
  });
  expect(tree.nodes).toHaveLength(2);
  expect(tree.nodes[0]).toMatchObject({ clipsContent: true, localSize: { width: 30, height: 40 } });
  expect(tree.nodes[1]).toMatchObject({ id: "3:1", visible: false, absoluteRenderBounds: null });
});

test("stops at the node budget, never reading past it, and at 100 levels", async () => {
  const unread = {
    get id() {
      throw new Error("over budget");
    },
  };
  let touched = 0;
  const get = (list: any, key: any) => (/^\d/.test(String(key)) && touched++, list[key]);
  const children = new Proxy([layer("3:1"), ...Array(500).fill(unread)], { get });
  const cut = await capture(layer("3:0", { children }), 2);
  expect([cut.nodes.length, cut.truncated, touched]).toEqual([2, true, 2]);
  expect((await capture(layer("3:0"), 1)).truncated).toBe(false);
  let deep = layer("leaf");
  for (let i = 100; i >= 0; i--) deep = layer(`3:${i}`, { children: [deep] });
  const tree = await capture(deep);
  expect([tree.nodes.length, tree.truncated]).toEqual([101, true]);
});

test("needs a scene root", async () => {
  for (const root of [null, page, { type: "DOCUMENT" }]) {
    await expect(capture(root)).rejects.toThrow("Pass a scene node id");
  }
});
