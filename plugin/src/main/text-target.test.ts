import { expect, test } from "bun:test";
import { assertTextPropertiesSupported, getTextTarget } from "./text-target";

const label = { characters: "label" };
const nodes: Record<string, object> = {
  text: { id: "text", type: "TEXT" },
  sticky: { id: "sticky", type: "STICKY", text: label },
  shape: { id: "shape", type: "SHAPE_WITH_TEXT", text: label, resize() {} },
  rect: { id: "rect", type: "RECTANGLE" },
};
const target = (id: string) =>
  getTextTarget(id, "set_text_content", {
    getNodeByIdAsync: async (wanted: string) => nodes[wanted] ?? null,
  } as never);

test("a text layer is its own target; a sticky's or shape's is its label", async () => {
  expect(await target("text")).toEqual({ node: nodes.text, text: nodes.text } as never);
  for (const id of ["sticky", "shape"]) {
    expect(await target(id)).toEqual({ node: nodes[id], text: label } as never);
  }
  await expect(target("rect")).rejects.toThrow(
    /^set_text_content supports TEXT, STICKY and SHAPE_WITH_TEXT nodes \(got RECTANGLE: rect\)/
  );
  await expect(target("gone")).rejects.toThrow(/gone not found/);
});

test("a FigJam label takes no alignment or auto-resize, and a sticky no size", async () => {
  const layout = { textAlignHorizontal: "LEFT", textAlignVertical: "TOP", textAutoResize: "NONE" };
  const check = async (id: string, params: object) =>
    assertTextPropertiesSupported(await target(id), { fontSize: 4, ...params });
  await check("text", { ...layout, width: 10 });
  await check("shape", { width: 10 });
  await check("sticky", {});
  await expect(check("shape", layout)).rejects.toThrow(
    /^textAlignHorizontal, textAlignVertical, textAutoResize only apply to TEXT nodes.*Remove them/
  );
  await expect(check("sticky", { textAutoResize: "NONE" })).rejects.toThrow(/Remove it/);
  await expect(check("sticky", { height: 10 })).rejects.toThrow(/STICKY does not support resizing/);
});
